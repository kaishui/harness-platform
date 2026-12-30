# AI RSI · P0 三项补充能力落地记录（规范 header 指纹 / sandboxPolicy / 单调 ToolGuard）

> 配套文档：[AI RSI 竞品分析](ai-rsi-competitive-analysis.md) · [P0 任务拆解](ai-rsi-p0-task-breakdown.md) · [DeepSeek Harness × RSI 实现方案](ai-rsi-deepseek-harness-implementation.md) §4
> 日期：2026-12-31 · 范围：DeepSeek Harness 对照后补入 P0 的 **3 项**（① `request/header` 规范指纹 ② `sandboxPolicy` 与写路径白名单 ③ 单调 `ToolGuard` 与 `allow/deny/ask/cancel` 语义）
> 硬约束：`src/kernel/*` 零改动；能力以插件装配；新增 3 条 HTTP 路由全部纳入 `.http` 契约双向校验

---

## 0. 交付状态一览

| 项 | 状态 | 证据 |
| --- | --- | --- |
| ① `request/header` 规范形式 + sha256 指纹 | ✅ 已实现 | `src/rsi/request-header.ts`、`src/executors/llm.ts`、`tests/rsi-request-header.test.ts`（32 用例） |
| ② `sandboxPolicy` + 写路径白名单（shell 与文件写入共用边界） | ✅ 已实现 | `src/rsi/sandbox-policy.ts`、`src/executors/shell.ts`、`src/executors/write-file.ts`、`tests/rsi-sandbox.test.ts`（24 用例） |
| ③ 单调 `ToolGuard` + `approval` seam（`allow/deny/ask/cancel`） | ✅ 已实现 | `src/rsi/tool-guard.ts`、`src/rsi/approval.ts`、`tests/rsi-guard.test.ts`（38 用例） |
| 统一拦截入口 + 审计事件流 | ✅ 已实现 | `src/rsi/enforce.ts`、`src/rsi/audit-log.ts`、`src/rsi/rsi-plugin.ts`、`src/rsi/drill.ts` |
| 审计接口 + `.http` 契约 | ✅ 已实现（13 路由 / 13 契约） | `GET /v1/rsi/audit`、`GET /v1/rsi/policy`、`POST /v1/rsi/drill`、`backend/http/rsi/*.http` |
| 端到端集成测试 | ✅ 15 用例 | `tests/rsi-p0.test.ts` |
| 全量验证 | ✅ `pnpm test` 188/188、`pnpm typecheck`、`pnpm check:http`、`pnpm build`、`pnpm build:web` 全绿 | — |
| WorkBuddy 托管发布 | ✅ 已上线 | `https://rsi-audit-console.app.workbuddy.host/?sharecode=A5VAWNGUF6`（`verified: true`） |
| WorkBuddy 云数据库 | ✅ 已开通并接入 | `wbapp_2yEToPqCnHoGkcmmU1ra6a` 环境 `normal / assigned`；表 `rsi_audit_events` + RLS + 受控追加函数 `rsi_append_audit_event`；前端 SDK 镜像与云端读取已验证（见 §4） |

**执行方式**：3 个并行子 Agent 分别实现 ①②③（文件互不重叠，仅依赖先写好的公共契约 `src/rsi/types.ts` / `errors.ts` / `enforce.ts`），集成方完成装配、路由、契约、测试、前端审计台与发布。

---

## 1. 三项能力的实现细节

### 1.1 ① `request/header` 规范指纹（配对比较与复现的前提）

**规则**（对齐 DSH `request/header` 规范形式）：

- 顶层只允许 `model`、`temperature`、`tools`、`adapterDefaults`；出现 `system` 或未知键直接抛 `NonCanonicalHeaderError`（system prompt 属于消息内容，不属于 header 配置）；
- `tools: []`、`adapterDefaults: {}` 视为空并**省略**；`tools` 每项规范为 `{ name, description?, parameters? }`（空 description 丢弃）；
- `assertCanonicalRequestHeader()` 额外拒绝「带空 tools / 空 adapterDefaults / 多余键」的非规范输入（对应 DSH 在 seed / append / 持久化读取处拒绝非规范 header）；
- 指纹 = `sha256(canonicalize(canonicalHeader))`，复用 `src/kernel/canonical.ts` 的键排序序列化；同一 header 不同键顺序 → 同一指纹。

**接入点**：`llm_call` 输出新增可选字段 `requestHeader` 与 `headerFingerprint`（向后兼容 `{ text, model }`），并在 `rsiAuditLog` 存在时追加 `llm/request` 事件。

```ts
// 一次 llm_call 的输出（示例）
{
  "text": "...", "model": "mock-llm-1",
  "requestHeader": { "model": "mock-llm-1", "temperature": 0.2 },
  "headerFingerprint": "fcbbb85d20ee7ecf…" // 64 hex
}
```

**为什么重要**：同一任务「改前 vs 改后」的配对比较，必须先能程序判定两次请求的 header 是否等价；没有它，A/B 差异无法归因到提示词扰动还是真实改进（见 RSI Tax / Meta-Harness 的配对实验口径）。

### 1.2 ② `sandboxPolicy` 与写路径白名单（shell 与文件写入共享同一边界）

**默认策略**（`createSandboxPolicy`，全部路径 `resolve` 后判定，防 `../` 穿越）：

| 项 | 默认值 | 说明 |
| --- | --- | --- |
| `root` | `process.cwd()` | 工作区根，shell `cwd` 必须落在其内（否则 `CWD_OUTSIDE_ROOT`） |
| `writableRoots` | `doc`、`docs`、`artifacts`、`tmp` | 写文件白名单；根外写入 → `OUTSIDE_WRITABLE_ROOT` |
| `frozenPaths` | `src/kernel`、`tests/anchors`、`backend/http`、`src/rsi/{sandbox-policy,approval,tool-guard,anchor-set,usage-meter}.ts`、`.git` | 冻结路径任何调用方不可写 → `FROZEN_PATH`；支持 `dir/**` 与 `*` / `**` 通配，段边界匹配不误伤 `src/kernel-extra` |
| `allowedCommands` | `null` | 为 `null` 时不限制命令（仍受 guard/approval 约束）；设数组后按 `basename` 或完整路径精确白名单，其余 `DENIED_COMMAND` |

**执行器接入**（fail-closed）：

```
shell.execute / write_file.execute
  └─ 取 rsiSandboxPolicy（缺失 → SandboxViolationError，直接失败）
  └─ policy.checkShell / checkWrite（不通过即抛，无任何副作用）
  └─ enforceToolAction(context, guardContext, { sandbox })
  └─ 仅当通过后才 execFile / mkdir+writeFile
  └─ 追加 action/outcome 审计事件（失败不影响主流程）
```

`write_file` 写冻结路径、写根外路径、未挂策略服务三种情况均在**落盘前**被拒绝（测试验证文件未创建）；`shell` 在 `enforceToolAction` 通过前不会 `execFile`。

### 1.3 ③ 单调 `ToolGuard` 与 `approval` seam

**决策语义**：`allow` / `deny` / `ask` / `cancel`。

| 组件 | 行为 |
| --- | --- |
| `ToolGuard` | 规则返回 `null` 表示弃权；合并优先级 **`deny` > `cancel` > `ask` > `allow`**，与注册顺序无关——后加载插件只能提高或维持严格度，**无法给既有拒绝开后门**；规则抛错或返回非法值按 `deny` 处理（fail-closed）；重名规则拒绝注册 |
| `approval` | 并发询问所有 responder；**无 responder → `unavailable`**（fail-closed）；合并优先级 `deny` > `cancel` > `ask`(→ `unavailable`) > `allow`；responder 抛错视为 `deny`；仅当至少一个 `allow` 且无人 `deny/cancel/ask` 才 `allowed` |
| `dev-approver` | `createDevApproverPlugin()` 显式全量放行，**仅开发态挂载**；生产装配（`RSI_APPROVER` 非 `dev`）不加载 |
| 内置守卫规则 | `builtin:frozen-write-deny`（冻结路径硬拒）、`builtin:sandbox-boundary-deny`（沙箱边界二次兜底）、`builtin:shell-ask`（shell 一律转审批）、`builtin:rsi-patch-ask`（自改补丁转审批） |

**统一拦截入口 `enforceToolAction(services, guardContext, { sandbox })`** 的顺序不可交换：

```
1. sandbox policy  —— 硬边界，审批也不能覆盖（写 FROZEN_PATH 连审批机会都没有）
2. monotonic guard —— deny/cancel 短路；allow 放行；ask 升级
3. approval seam   —— 无回答方 = unavailable；非 allowed 即抛 ApprovalRequiredError
（每一步都先写审计事件，被拒尝试同样留痕）
```

**错误类型**（`src/rsi/errors.ts`）：`SandboxViolationError`（`code` 为沙箱拒绝码）、`ToolGuardError`（`GUARD_DENIED` / `GUARD_CANCELLED`）、`ApprovalRequiredError`（`APPROVAL_UNAVAILABLE` / `APPROVAL_DENIED` / `APPROVAL_CANCELLED`）。

### 1.4 审计事件流（`rsiAuditLog`）

- 仅追加、`seq` 单调；默认内存保留 2000 条；可配置 `persistPath` 落 JSONL（启动时重放，损坏行跳过但不影响运行）；`list({ kind, action, limit })` 取最近 N 条；`onChange` 订阅。
- 事件类型：`llm/request`、`sandbox/decision`、`guard/decision`、`approval/request`、`approval/decision`、`action/outcome`。
- 它同时是 `POST /v1/rsi/drill`、前端审计台与未来云数据库镜像的唯一数据源。

---

## 2. 装配与运行方式

| 场景 | 入口 | 审批回答方 | shell 行为 | 写文件行为 |
| --- | --- | --- | --- | --- |
| 单测 / 演示 / 本地 `pnpm dev` | `createDefaultHost()`（默认 `approver: 'dev'`） | dev-approver | `ask` → 放行 | 白名单内放行；冻结/越界拒绝 |
| 本地 `pnpm start` | `RSI_APPROVER=dev node dist/src/backend/server.js` | dev-approver | 放行 | 同上 |
| 生产 / 托管（`pnpm start:prod`、沙箱） | `node dist/src/backend/server.js`（`RSI_APPROVER` 未设 → `none`） | 无 | `ask` → `unavailable` 阻断 | 同上 |

**新增 HTTP 路由**（均已在 `scripts/check-http-contracts.mjs` 与 `tests/http-contract.test.ts` 双向登记）：

| 路由 | 说明 | 错误用例 |
| --- | --- | --- |
| `GET /v1/rsi/audit?kind=&action=&limit=` | 审计事件流（`limit` 1–500，默认 100，按 seq 升序取最近 N 条） | 非法 `kind` / `limit` → 400 |
| `GET /v1/rsi/policy` | 沙箱根目录、可写根、冻结路径、命令策略、守卫规则名、审批回答方数量 | 服务缺失 → 503 |
| `POST /v1/rsi/drill` | 实时演练：`frozen-write` / `outside-write` / `allowed-write` / `shell-unapproved` / `header-fingerprint` | 未知 scenario → 400 |

`rsi-core` 插件卸载后，RSI 路由返回 `503 SERVICE_UNAVAILABLE`，既有 10 条路由不受影响（已测）。

---

## 3. 文件地图

**新增**

| 文件 | 职责 |
| --- | --- |
| `src/rsi/types.ts` | 公共契约：服务名、header / sandbox / guard / approval / audit 类型 |
| `src/rsi/errors.ts` | `SandboxViolationError`、`ToolGuardError`、`ApprovalRequiredError`、`NonCanonicalHeaderError` |
| `src/rsi/enforce.ts` | 统一拦截入口 `enforceToolAction`（策略 → 守卫 → 审批 + 审计） |
| `src/rsi/request-header.ts` | 规范 header 与指纹 |
| `src/rsi/sandbox-policy.ts` | 沙箱策略服务、默认冻结/可写集、插件 |
| `src/rsi/tool-guard.ts` | 单调守卫与 `combineGuardActions` |
| `src/rsi/approval.ts` | 审批 seam、`createApprovalPlugin`、`createDevApproverPlugin` |
| `src/rsi/audit-log.ts` | 审计日志服务（内存 + 可选 JSONL） |
| `src/rsi/rsi-plugin.ts` | `createRsiCorePlugin`：一次装配 4 个服务 + 4 条内置守卫规则 |
| `src/rsi/drill.ts` | 5 个演练场景实现 |
| `backend/http/rsi/*.http` | 3 份接口契约 |
| `web/src/RsiConsole.tsx`、`web/src/rsi-cloud.ts` | 前端 RSI 审计台（策略概览 / 演练 / 审计表）与云同步抽象层（当前未启用） |
| `tests/rsi-request-header.test.ts`、`tests/rsi-sandbox.test.ts`、`tests/rsi-guard.test.ts`、`tests/rsi-p0.test.ts` | 32 + 24 + 38 + 15 用例 |
| `tsconfig.build.json` | 仅编译 `src` 的精简构建配置（托管启动提速） |

**修改**

| 文件 | 变更 |
| --- | --- |
| `src/executors/llm.ts` | `llm_call` 输出 `requestHeader` / `headerFingerprint`，写 `llm/request` 审计 |
| `src/executors/shell.ts`、`src/executors/write-file.ts` | 接入沙箱策略 + `enforceToolAction`，通过后才产生副作用 |
| `src/backend/server.ts` | `createDefaultHost({ approver, rsi })`；`rsi-core` 装配；启动诊断到 stderr；`PORT` 解析加固；默认绑定 `0.0.0.0` |
| `src/backend/app.ts` | 新增 3 条 RSI 路由 |
| `src/demo.ts`、`src/article/demo.ts` | 演示宿主挂载 `rsi-core` + dev-approver |
| `scripts/dev.mjs`、`package.json` | `pnpm dev` 默认 `RSI_APPROVER=dev`；新增 `start:prod`、`build:src` |
| `scripts/check-http-contracts.mjs`、`tests/http-contract.test.ts` | 登记 3 条新路由契约 |
| `tests/executor.test.ts`、`tests/article-workflow.test.ts` | 适配 fail-closed 拦截（挂载沙箱策略与 allow 守卫） |
| `.gitignore` | 忽略 `tmp/`、`artifacts/` |

---

## 4. WorkBuddy 托管部署记录

- **分享链接**：`https://rsi-audit-console.app.workbuddy.host/?sharecode=A5VAWNGUF6`（`deployedAs: http-service`，`verified: true`）
- **启动命令**：`npm run build:src && npm run build:web && PORT=${PORT:-3000} node dist/src/backend/server.js`（端口 3000）
- **线上验证**：`GET /v1/rsi/policy` 返回 4 条内置守卫规则、`approvers: 0`；`POST /v1/rsi/drill {"scenario":"frozen-write"}` 返回 `blocked / FROZEN_PATH` 并生成审计事件 `evt-1`、`evt-2`；首页 200。
- **踩坑记录**：前两次发布 `SITES_START_FAILED`——进程已起但 3000 端口无监听。原因是启动环境未拿到 `PORT`，服务回退到 8080。修复：启动命令显式 `PORT=${PORT:-3000}`、`PORT` 解析容忍空串/非法值、启动诊断写 stderr；第三次发布成功。
- **线上安全姿态**：托管环境不设 `RSI_APPROVER` → `approvers: 0` → `shell` 与自改补丁默认 `unavailable`（fail-closed）；`write_file` 仅可写 `doc/docs/artifacts/tmp`；冻结路径硬拒。前端审计台可一键演练并观察阻断结果。
- **持久化**：本地审计事件落沙箱内 `tmp/rsi-audit.jsonl`（`RSI_AUDIT_LOG` 可覆盖）；**云数据库已于 2026-12-31 开通并接入**（见下方「云数据库接入记录」）。

**云数据库接入记录（2026-12-31 已开通并验证）**：

- **环境**：应用「RSI 审计台」`wbapp_2yEToPqCnHoGkcmmU1ra6a`，`activated: true`、`billingStatus: normal`、`provisionStatus: assigned`；`publicConfig.endpoint = https://rsi-audit-console.app.workbuddy.host`、`oauthRelayBaseUrl = https://www.workbuddy.cn/v2/as/genie-baas/oauth`、`publishableKey` 为应用公开键（前端代码内使用，不含任何私钥）。
- **数据表 `rsi_audit_events`**（append-only、公开只读）：
  ```sql
  CREATE TABLE public.rsi_audit_events (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_key   TEXT NOT NULL UNIQUE,   -- 幂等键：`${at}|${id}`，跨重启 evt-N 重号也不撞键
    event_id    TEXT NOT NULL,
    seq         BIGINT NOT NULL,
    kind        TEXT NOT NULL,
    action      TEXT NOT NULL,
    status      TEXT NOT NULL,
    summary     TEXT NOT NULL,
    details     JSONB,
    occurred_at TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )
  ```
  RLS 已开启；仅一条 `SELECT` 策略 `rsi_audit_events_read_all`（`TO anon, authenticated USING (true)`）+ `GRANT SELECT`；**不向 `anon` 授予表写权限**，无 UPDATE / DELETE 策略。
- **受控写入函数 `rsi_append_audit_event(...)`**：`SECURITY DEFINER`（`SET search_path = public`），校验 `event_key`/`event_id`/`action`/`status`/`summary` 长度、`seq > 0`、`kind` 六类白名单、`details` ≤ 16KB，`INSERT ... ON CONFLICT (event_key) DO NOTHING` 返回是否新插入（幂等）；`REVOKE ALL FROM PUBLIC` 后仅 `GRANT EXECUTE TO anon, authenticated`。
- **前端接入**（`web/src/rsi-cloud.ts`、`web/src/RsiConsole.tsx`）：
  - SDK 以官方 IIFE 构建（`@tencent-ai/workbuddy-cloud-sdk@dev` 包内 `lib/index.global.js`，含 LICENSE）随应用静态托管在 `web/public/vendor/workbuddy-cloud-sdk.global.js`——本机 `npm`/`pnpm install` 不可达、`cdn.jsdelivr.net` 被网络拦截，故不依赖构建期安装与运行时 CDN；`index.html` 通过 `<script src="/vendor/...">` 加载，全局 `WorkBuddyCloud.createWorkBuddyCloud({ endpoint, oauthRelayBaseUrl, publishableKey })` 初始化一次。
  - `mirrorAuditEvents(events)`：逐条调用 `rsi_append_audit_event`，本页已镜像事件跳过；`loadCloudAuditWithStatus(limit)`：按 `occurred_at` 倒序取最近 N 条再升序返回。
  - 控制台：云状态徽标显示「已启用」；演练后自动镜像并提示「已镜像 N 条审计事件到云端」或失败原因；新增「加载云端」按钮与「云端审计事件」表格（`rsi_audit_events · N 条`）。
- **验证结果**：用官方 SDK 做真实往返——`rpc` 追加返回 `true`、重复追加返回 `false`（幂等）、`select` 读回整行、非法 `kind` 返回 `DATABASE_22023 / invalid kind`、直接 `insert` 表被拒 `DATABASE_42501 / permission denied`；线上页面加载 SDK 后「加载云端」按钮可用并成功展示云端事件；验证用测试行已按 `event_key` 精确删除。
- **已知限制**：无登录体系，表为「公开只读 + 受控追加」；如需按用户隔离或限制读取范围，后续接入 `cloud.auth` 并补 `owner_id` 策略。

---

## 5. 论文对照与下一步建议

### 5.1 三项能力对应的论文机制

| 论文 / 机制 | 要求 | 本次落地 | 仍缺 |
| --- | --- | --- | --- |
| DSH / Cordis（arXiv:2608.25512）· `request/header` 规范形式 | 规范 header = 可比较指纹 | ✅ 规范校验 + sha256 + `llm_call` 透传 + 审计 | 持久化读取处的全量校验（等 SessionEvent 落盘） |
| DSH · `sandboxPolicy` 共享根目录 | bash 与 fs 边界一致 | ✅ 同一 policy 服务同时约束 `shell` 与 `write_file`，缺失即 fail-closed | 真实 OS 级沙箱（当前为进程内策略，不等同遏制） |
| DSH · `approval/request` waterfall + 无回答方 = `unavailable` | 无人值守绝不放行 | ✅ 审批 seam + 生产默认无回答方 | 人工异步审批队列 / 审批接口（P1 以后） |
| DSH · `ToolGuard` 单调 | 后加载插件不能撤销拒绝 | ✅ 严格度排序合并，顺序无关，规则异常即 `deny` | 模型工具管线（`ctx.tools`）接入（P2） |
| STOP（arXiv:2310.02304） | 用「沙箱绕过频率」做安全指标 | ◐ 越界写入/沙箱拒绝已全部落审计事件，具备计数数据源 | `safetyMeter` 聚合指标与报表 |
| RSI Tax（arXiv:2611.13524） | 先算 `ρ_RSI` 与净值再决定搜索强度 | ✗ | T3 usage 透传、T4 `usageMeter`（被拒尝试也计入） |
| Misevolution（arXiv:2509.26354） | 模型/记忆/工具/工作流四条路径回归检查 | ◐ 工具/工作流路径已有硬边界与留痕 | T6 冻结锚集 SHA-256 校验 + 回归门槛 |

### 5.2 下一步建议（按优先级）

1. **T3 + T4：usage 透传与 `usageMeter`（最高优先）**——本次已有 `llm/request` 审计事件，但还没有 token 记账，`ρ_RSI = N_RSI / N_task` 算不出来；RSI Tax 的核心结论是「先算净值再决定搜索强度」，没有它 P1 的「`ρ_RSI < 0.1`」验收无从判定。被拒/回滚尝试必须计入，缺 usage 标 `unknown` 不记 0。
2. **T1 + T2：SessionEvent 流 + JSONL + `fold()`/`fork()`**——把当前 `rsiAuditLog` 升级为正式会话事件流（`model-visible means logged`、失败尝试记为 `assistant/attempt`），并把 `approval` 的异步人工决策挂到同一事件流；审计接口顺延到 `/v1/rsi/sessions/:id`。
3. **T5：`llm-replay` 确定性回放**——配合本次的 header 指纹，才能做「同输入 → 同改动」的 CI 回归与配对比较；没有回放，P2 的候选验证成本无法收敛。
4. **T6 + T7：冻结锚集（SHA-256 manifest）与基线脚本**——当前 `frozenPaths` 只是写入拦截，缺少「被篡改后可检测」的完整性校验；锚集应覆盖既有 12 个测试文件 + 13 份 `.http` 契约，并由 `rsiAnchorSet.verify()` 校验。
5. **云数据库接入**——确认开通后按 §4 清单执行，把审计事件镜像到 `rsi_audit_events`，控制台从「本地会话」升级为「跨重启可查」。
6. **P1 有界笔记基线（RSI Tax 路线）**——只改一条 ≤2048 token 的有界笔记，无候选搜索，每 N=4 个失败任务改写一次；验收：锚集提升、回归=0、`ρ_RSI < 0.1`。本次的 `sandboxPolicy` + `approval` + 审计已覆盖它的安全与留痕需求。
7. **P2 有界组合搜索（DGM / Meta-Harness 路线）**——档案树 + 非贪心父代 + 三级漏斗 + 统计门控（task 级配对、McNemar/bootstrap、历史 baseline 噪声底）；只改 Executor、提示词段、DAG，继续复用本次的冻结层与单调守卫。
8. **P3 元层（L4）暂缓**——仅当 P2 稳定且成本可控后再做有条件试点；L5 不作为工程目标。
