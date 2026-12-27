# 金融固定报表：在「一切皆插件」Harness 上的落地设计

> 适用仓库：`src/kernel`（一切皆插件内核）、`src/workflow`（DAG 引擎）、`src/executor`（执行器注册表）。
> 本文回答「数据正确」这件事在插件架构下**具体怎么落地**：五个节点、一个管线内核、四层防线、一套调度。
> 代码位于 `src/finance/` 与 `src/pipeline/`，可用 `pnpm demo:fin` 一键复现。

---

## 0. 一句话结论

**数据准确性不靠某个"总控插件"，而是靠三件事同时成立：**

1. **流程固定**：管线是配置数据（6 个节点、固定顺序），每次运行走同一条路径，`definitionHash` 记录"这次跑的是哪一版管线"；
2. **每环确定**：计算是纯函数（十进制字符串 + BigInt），渲染字节不变，哈希链把每个中间产物串起来；
3. **失败即阻断**：校验/勾稽任一不通过，节点抛错、下游节点被自动 `skipped`，报表**根本不会被生成**。

对应的代码结构是「**一个内核 + 五个能力插件 + 一个证据插件 + 一个调度插件**」，没有中心化的编排器。

---

## 1. 五类节点 → 六个执行器插件

| 设计中的节点 | 执行器类型 | 插件名 | failureContract | 职责（只做一件事） |
| --- | --- | --- | --- | --- |
| 数据接入 | `fin_ingest` | `executor-fin-ingest` | retryable, 2 次, 30s | 从 source provider 取数，**锁定快照**：`batchId`、`capturedAt`、`payloadSha256` |
| 清洗与校验 | `fin_validate` | `executor-fin-validate` | 不重试, 10s | 逐条规则校验 + 重复检测；**error 即抛错阻断**，warning 记录计数 |
| 核心计算 | `fin_calculate` | `executor-fin-calculate` | 不重试, 10s | 纯确定性**勾稽**：15 项跨表关系，逐项输出 `expected/actual/difference/tolerance` |
| 报表渲染 | `fin_render` | `executor-fin-render` | 不重试, 10s | Markdown 报表；**输入不变则输出字节不变**（不带 runId/时间） |
| 工作底稿 | `fin_workpaper` | `executor-fin-workpaper` | 不重试, 10s | 审计底稿：批次、规则、15 项勾稽逐项结果、报表哈希、运行环境 |
| 证据汇总 | `fin_result` | `executor-fin-result` | 不重试, 10s | 把 snapshot→validation→reconciliation→report→workpaper 串成 **SHA-256 链** |

**为什么是 6 个而不是 5 个**：设计里的"工作底稿留痕"和"哈希链"是两个独立的可验证产物——底稿回答"这一步怎么算的"，证据清单回答"这几个字节是不是那一份"。拆成两个节点后，任何一个都能单独回滚/替换，证据链的输入也就只有纯数据。

每个插件都是同一个形状（`ctx.effect(() => registry.register(...))`），卸载即精确回滚：

```ts
export function createFinanceCalculateExecutorPlugin(): Plugin {
  return {
    name: 'executor-fin-calculate',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx) {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createFinanceCalculateExecutor();
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}
```

**插件替换实验（已进测试）**：`h.unload('executor-fin-render')` 后，`/v1/executors` 里只剩其它 10 个执行器；再跑管线，`render` 节点报 `no executor registered for type "fin_render"` 并阻断下游；把插件重新 `load` 回去，同一个 `definitionHash` 的管线又完整跑通——**下游清洗、计算、底稿一行没改**。

---

## 2. pipeline-kernel：管线是配置数据，内核不碰业务

`src/pipeline/kernel.ts` 只做四件事，**完全不知道"资产负债表"是什么**：

```ts
define({ id, description, nodes })   // 校验（id 格式 / 重复 / 未知依赖 / 环）→ 存定义 + 算 definitionHash
remove(pipelineId)                   // 只删配置，不动历史运行记录
definitionHash(pipelineId)           // sha256(规范化(nodes))，同一份定义永远同一个哈希
run(pipelineId, { trigger })         // 生成 runId / batchId → 调 workflow 引擎 → 写运行台账
```

- **`definitionHash` 是"固定"的可审计载体**：节点顺序、依赖、输入、规则都在里面；改一个容差、换一个数据源，哈希立刻变，台账里一眼能看出"今天跑的是哪一版"。
- **`runId` / `batchId` 每次运行独立**：`fin-<hash前8位>-<序号>`、`batch-<hash前8位>-<序号>`，经 `ExecutionContext.getBatchContext()` 贯穿 6 个节点，底稿里同时记录两者。
- **台账只存哈希不存正文**：`PipelineRunRecord.nodes[id].outputSha256` 记录每个节点输出的规范字节摘要（`src/kernel/canonical.ts` 的 `canonicalize`），运行记录可直接进日志/审计系统而不膨胀。
- 内核通过 `inject: [workflow]` 依赖工作流服务；工作流服务消失，管线插件自动 `pending`，回来自动重载。

### 固定节点序列

```
ingest ──► validate ──► calculate ──► render ──┐
   │            │            │                  ├──► workpaper ──► result
   └────────────┴────────────┴──────────────────┘  (result 直接聚合四者)
```

`nodes.<id>.output` 是整值引用（`^nodes\.X\.output$`），每个节点只读上游的**锚定引用**，不读"当前磁盘上的东西"。`workpaper` 与 `result` 的 `depends_on` 把四条分支收口，因此**任何一环失败，下游 100% 被 `skipped`**——这是"不静默"的机制保证，不靠人工约束。

---

## 3. 四层防线落在哪里

### ① 确定性计算：不让模型碰数字

- 金额一律是**十进制字符串**，用 `src/finance/decimal.ts` 的 BigInt 定点运算（`SCALE=4`）求和/比较，**不出现浮点**：`0.1 + 0.2 === "0.3"`。
- 勾稽规则是**公式字符串**，不是代码：`balance_sheet.total_assets - balance_sheet.current_assets_total - balance_sheet.fixed_assets`，语义是"整式残差 = 0"，`expected` 取首项、`actual` 为其余带符号项之和、`difference = expected - actual`。
- 15 项覆盖三张表（各 5 项）：资产负债表 5 项（流动资产合计、资产总计、流动负债合计、负债合计、负债和权益）、利润表 5 项（毛利、营业利润、税前利润、净利润、成本+费用=收入-营业利润）、现金流量表 5 项（净变动、期末现金、**期末现金=货币资金**跨表、所有者权益合计、**资产=负债+权益**跨表）。
- 全链路没有任何 LLM 调用；`fin_calculate` 的 `inject` 里也没有 `llm`——它**想调也调不到**。

### ② SHA-256 哈希链：构造即溯源

`src/finance/hash-chain.ts` + `src/finance/report-bundle.ts`：

```
snapshot(sha256) ─► validation(sha256) ─► reconciliation(sha256) ─► report(sha256) ─► workpaper(sha256)
        │                 │                      │                       │                  │
        └────────── chainSha256 = sha256(prevChain | thisSha256) ───────────────────────────┘
                                                 rootHash
```

- 每一环的 `previousSha256` 必须等于上一环的 `chainSha256`；`FinanceHashChain.verify()` 能从存储的 payload 重新计算并指出**断在第几环**（测试：篡改第 2 环 → `{ ok:false, brokenAt:2 }`）。
- 第一环锚定 ingest 发布的 `payloadSha256`（原始记录规范化后的摘要），**报表数字与原始数据对不上时，断点在哪一环一目了然**。
- 证据清单单独落盘 `doc/fin-evidence.json`，报告与底稿各自带 `sha256`，命令行 demo 会用**写出的字节**重新核对两者一致。

### ③ 校验前移，失败即阻断

`src/finance/validate.ts` 的检查顺序是"结构 → 规则 → 重复 → 上限"：

| 检查 | 级别 | 行为 |
| --- | --- | --- |
| `statement` 枚举 / `period` 格式 `^\d{4}-\d{2}$` / `lineItem` 非空 / `value` 十进制 | error | 抛错，管线在 validate 处停下 |
| `value` 非十进制（如 `"not-a-number"`） | error | 同上 |
| `(statement, period, lineItem)` **重复** | error | 同上，错误信息带 `duplicate_record` 与重复的下标 |
| `currency` / `unit` 缺失 | warning | **不阻断**，记入 `validation.findings` 并计数，底稿里逐条列出 |
| 记录数超过 `maxRecords` | error | 抛错 |

失败时的运行台账长这样（测试断言）：`status=partial`、`nodes.validate.error` 含 `fin_validate blocked the run`，`calculate/render/workpaper/result` 全是 `skipped`，**没有任何报表产物**。

### ④ 工作底稿留痕

`src/finance/workpaper.ts` 产出 `doc/fin-workpaper.md`，五段：

1. 输入与批次：`runId`、`batchId`、`sourceId`、`capturedAt`、原始载荷 SHA-256、记录数；
2. 清洗与校验：校验记录数、错误/警告计数、每条 finding；
3. 勾稽检查逐项结果：`expected / actual / difference / tolerance -> PASS|FAIL`（正常 15 行）；
4. 报表产物：报表 SHA-256、字节数；
5. 运行环境：node 版本、平台、workflowId、nodeId。

**底稿本身也有 SHA-256**，并进入证据链最后一环。被质疑某个数字时，不需要重跑——底稿 + 证据清单就是证据。

---

## 4. 调度：触发与执行解耦

`src/finance/schedule.ts` 提供一个**与业务无关的 5 字段 cron 解析器**（无第三方依赖）：

- `parseCron('0 8 * * 1-5')` → 分钟/小时/日/月/星期集合；`nextCronFire()` 按分钟推进，返回**严格晚于** `after` 的下一次触发时刻（按 `timezone` 偏移折算，`Asia/Shanghai` = UTC+8）；
- cron 语义按标准：**日字段通配时只看星期**（`* * * * 1-5` 就是工作日），两个日字段都有限制才取 AND；
- `ScheduleRegistry.tick(at)` 只负责"到点调 `kernel.run(pipelineId, { trigger:'cron', schedule })`"，同一分钟用 `fired` 集合去重，**绝不在同一分钟触发两次**；
- 调度条目是配置数据：默认 host 注册了 `daily-monthly-fin-report: 0 8 * * 1-5 Asia/Shanghai → monthly-fin-report`，`GET /v1/schedules` 可查；
- 调度插件 `inject: [pipelineKernel]`，卸载即消失（测试：`h.unload('finance-schedule')` 后服务与条目都没了）。

运行台账里 `trigger: { kind: 'cron', at, schedule: '0 8 * * 1-5' }` 与 `kind: 'manual' | 'http'` 并列——**事后能区分"到点自动跑"和"人手点"**。

---

## 5. HTTP API 与 `.http` 契约

新增 7 个接口，每个都有独立 `.http` 契约（规范见 `backend/http/README.md`）：

| 接口 | 作用 | 契约文件 |
| --- | --- | --- |
| `POST /v1/pipelines/define` | 定义/覆盖一条管线（数据即配置） | `pipelines/define-pipeline.http` |
| `GET /v1/pipelines` | 分页列出管线 | `pipelines/list-pipelines.http` |
| `GET /v1/pipelines/:id` | 管线定义 + `definitionHash` | `pipelines/get-pipeline.http` |
| `POST /v1/pipelines/:id/run` | 运行（`trigger: manual/cron/http`） | `pipelines/run-pipeline.http` |
| `GET /v1/pipelines/runs` | 运行台账，可按 `pipelineId` 过滤 | `pipelines/list-pipeline-runs.http` |
| `GET /v1/pipelines/runs/:id` | 单次运行（含每节点 `outputSha256`） | `pipelines/get-pipeline-run.http` |
| `GET /v1/schedules` | 已注册的调度条目 | `schedules/list-schedules.http` |

错误体统一 `{"error":{"code","message"}}`；`pnpm check:http` 断言"10 条路由 ↔ 10 个 `.http` 文件"一一对应，全部通过。

---

## 6. 验证结果（可复现）

```bash
pnpm test        # 8 个文件 79 个用例全绿（其中 finance 24 个、backend 12 个）
pnpm check:http  # 10 route(s), 10 .http file(s)
pnpm demo:fin    # 生成 doc/fin-report.md / fin-workpaper.md / fin-evidence.json
```

`pnpm demo:fin` 的输出（节选）：

```
Pipeline: monthly-fin-report (definitionHash=beb54772b2c45d48…)
Run pipe-run-1 -> status=succeeded runId=fin-beb54772-1 batchId=batch-beb54772-1
  ingest     fin_ingest     succeeded (attempts=1)
  validate   fin_validate   succeeded (attempts=1)
  calculate  fin_calculate  succeeded (attempts=1)
  render     fin_render     succeeded (attempts=1)
  workpaper  fin_workpaper  succeeded (attempts=1)
  result     fin_result     succeeded (attempts=1)
Report SHA-256:   6773f410…
Checks: 15/15 passed
Evidence chain: snapshot -> validation -> reconciliation -> report -> workpaper
```

`doc/fin-workpaper.md` 的勾稽段落（节选）：

```
- bs-01 流动资产合计 = 货币资金 + 应收款 + 存货：expected=2500 actual=2500 difference=0 tolerance=0 -> PASS
- bs-02 资产总计 = 流动资产合计 + 非流动资产：expected=4000 actual=4000 difference=0 tolerance=0 -> PASS
...
- cf-03 期末现金 = 资产负债表货币资金（跨表勾稽）：expected=1200 actual=1200 difference=0 tolerance=0 -> PASS
```

---

## 7. 最小可行落地顺序（对照设计）

| 设计步骤 | 本仓库对应 | 状态 |
| --- | --- | --- |
| 1. 先写核心计算与勾稽插件 | `src/finance/calculate.ts` + `pipeline.ts` 的 15 条规则 | ✅ 15 项全绿 |
| 2. 再写清洗校验插件 | `src/finance/validate.ts` + `validation.ts` 默认规则表 | ✅ 缺失/格式/重复 error 阻断，币种/单位 warning 留痕 |
| 3. pipeline-kernel 串起来跑一次 | `src/pipeline/kernel.ts` + `src/finance/assemble.ts` | ✅ 手动触发，每步 `outputSha256` 完整，底稿可复现 |
| 4. 挂调度 | `src/finance/schedule.ts`（cron + `tick` + `daily-monthly-fin-report`） | ✅ 相邻周 08:00 触发、同分钟去重、`trigger=cron` 入台账 |
| 5. 挂 API / UI | 7 条路由 + `web/` 的「金融固定报表」按钮与结果表 | ✅ 契约校验通过，构建通过 |

**为什么"不需要一次做对"在这个结构里成立**：规则是 `validation.ts` / `pipeline.ts` 里的**数据**，新校验规则 = 在 `DEFAULT_VALIDATION_RULES` 加一行（改 `definitionHash` 即可审计）；换数据源 = 注册一个新 `FinanceSourceProvider` 并把 ingest 的 `source` 改掉，下游一行不动（测试里 `broken` / `duplicated` / `tampered` 三个源都是这么挂上去的）。

---

## 8. 关键文件索引

```
src/kernel/canonical.ts          规范化 JSON 序列化 + SHA-256（确定性哈希基础）
src/finance/types.ts             数据模型：SourceSnapshot / StatementRecord / ReconciliationRule / FinReportOutput…
src/finance/decimal.ts           十进制字符串 ↔ BigInt 定点运算
src/finance/fixture.ts           健康样例数据（30 条记录，三表齐全）
src/finance/ingest.ts            fin_ingest + FinanceSourceProvider seam + fixture provider
src/finance/validate.ts          fin_validate（规则引擎，失败即阻断）
src/finance/logic.ts             纯函数：公式求值、报表文本、底稿文本
src/finance/calculate.ts         fin_calculate（15 项勾稽）
src/finance/render.ts            fin_render（字节确定的 Markdown）
src/finance/workpaper.ts         fin_workpaper（工作底稿）
src/finance/report-bundle.ts     fin_result + buildEvidenceChain（SHA-256 链）
src/finance/hash-chain.ts        FinanceHashChain（append / verify / brokenAt）
src/finance/schedule.ts          5 字段 cron 解析 + ScheduleRegistry + tick + 每日 08:00 示例
src/finance/pipeline.ts          固定管线定义 + 15 条勾稽规则 + 校验规则
src/finance/assemble.ts          createFinanceReportHost / installFinanceReportPlugins
src/finance/demo.ts              pnpm demo:fin 入口（落盘 report/workpaper/evidence 并复核哈希）
src/pipeline/types.ts            PipelineDefinition / PipelineRunRecord / PipelineKernelService…
src/pipeline/kernel.ts           PipelineKernel（define / definitionHash / run / runWithOutputs / 台账）
tests/finance.test.ts            24 个用例：勾稽、哈希链、阻断、字节确定、runId/batchId、调度、插件替换
```

## 9. 边界与后续

- **已知取舍**：`schedule` 只支持整小时偏移的时区与标准 5 字段 cron（无 `L`/`W`/`?`）；生产可换 `croner` 等库，接口 `ScheduleEntry` 不变。
- **可扩展点**：换数据库数据源只需实现 `FinanceSourceProvider`；接真实 LLM 写"分析摘要"应作为独立节点挂在 `result` 之后，**不进入** `calculate`/`render` 的数字链路。
- **样本数据口径**：fixture 是简化口径（如 `cf-04/cf-05` 的容差/简化关系已从最终 15 项中剔除，现 15 项全部零容差严格成立）；换真实报表时只改 `pipeline.ts` 的公式数据。
- **运行台账目前只存哈希**：需要留存报表正文时，可在 `fin_result` 之后加一个 `write_file` 类节点，或把 `output` 存进对象存储并在台账里追加一个 URI 字段——不影响现有链路。
