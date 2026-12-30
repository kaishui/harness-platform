# AI RSI · T1–T7 迭代计划（按论文建议排序）

> 配套文档：[P0 任务拆解](ai-rsi-p0-task-breakdown.md) · [P0 三项补充落地记录](ai-rsi-p0-3items-implementation.md) · [DeepSeek Harness × RSI 实现方案](ai-rsi-deepseek-harness-implementation.md) · [竞品分析](ai-rsi-competitive-analysis.md)
> 排期基准：`agent-platfrom` 当前代码（2026-12-31，commit `2a46107`，`fin-reports` 分支）
> 估时口径：净开发人日，不含评审与缓冲；硬约束：**不改 `src/kernel/*`**、能力以插件装配、新增路由必须纳入 `.http` 契约

---

## 0. 排期前口径：T1–T7 实际还剩什么

P0 的三项补充（header 指纹 / sandboxPolicy / 单调 ToolGuard + approval）已经交付，原任务卡里 **T8、T9 完成，T10、T11 主体完成，T3、T6 完成一半**。本计划只排 T1–T7 的剩余范围：

| 任务 | 原估 | 已完成（commit `2a46107`） | 本次剩余 | 剩余人日 |
| --- | --- | --- | --- | --- |
| T1 SessionEvent 与 `fold()` | 1.5 | — | 全部（含失败尝试事件、header 事件、审计桥接） | 1.5 |
| T2 JSONL 落盘与重启回放 | 1.0 | — | 全部（严格重放，损坏行报错） | 1.0 |
| T3 `llm_call` usage 透传 | 0.5 | `requestHeader` + `headerFingerprint` + `llm/request` 审计已做 | `usage` 透传与 mock 确定性 usage | 0.5 |
| T4 `usageMeter` 与 RSI Tax 记账 | 1.0 | 审计事件流可作为落点参考 | 全部 | 1.0 |
| T5 `llm-replay` 回放提供方 | 0.5 | — | 全部，含修正 `executor-llm` 的 `inject` 热替换缺口 | 0.5 |
| T6 冻结锚集与只读保护 | 1.0 | `frozenPaths` 已含 `tests/anchors`、`backend/http`、`src/kernel`（写入拦截） | manifest、`rsiAnchorSet` 服务、`verify()`、生成脚本 | 1.0 |
| T7 基线评测脚本 | 0.5 | — | 全部 | 0.5 |
| **合计** | | | | **6.0 人日** |

**随迭代出口收尾（T11 剩余，不单独占人日）**：`GET /v1/rsi/usage`（I1）、`GET /v1/rsi/sessions/:id`（I2），各约 0.25 人日，计入迭代缓冲。

**不在本计划内**：T8/T9（已完成）、T10/T11 主体（已完成）、P1 有界笔记（G4 通过后另开）、`safetyMeter`（STOP 指标聚合，列为 T4 扩展点，P2 前补）。

---

## 1. 排序依据：论文先说什么，再排什么

| 论文 | 关键结论 | 对迭代顺序的约束 | 落到哪里 |
| --- | --- | --- | --- |
| **RSI Tax**（arXiv:2611.13524） | 定义 `ρ_RSI = N_RSI / N_task`；验证开销占 RSI 成本 **74.8%–93.6%**；有界笔记基线省 **65.6%–71.0%** token；被拒尝试必须计入 | **没有 ρ_RSI 就不允许开始任何自改进实验** → 记账最先做，且要能读出可信的 ρ | T3 → T1 → T4；G1 |
| **DSH / Cordis**（arXiv:2608.25512） | `model-visible means logged`；失败尝试记为 `assistant/attempt`；usage 随消息持久化（含失败）；`request/header` 规范形式；持久化读取处拒绝非规范 header | 事件模型先于持久化；持久化必须**严格**（损坏行显式报错） | T1 事件含 `assistant/attempt` + `request/header`；T2；G2 |
| **Meta-Harness**（arXiv:2603.28052） | 压缩反馈会压坏诊断信号，需保留完整历史做配对比较 | 没有确定性回放与完整事件流，候选验证无法归因 | T5 + T2；G2 |
| **RSI Tax / 配对实验口径** | 同输入可复现才能区分「真实改进」与「提示词扰动」 | header 指纹（已有）+ 录制回放（T5）组合成 CI 回归 | T3 已有 + T5 |
| **Misevolution**（arXiv:2509.26354，ICLR 2026） | 模型/记忆/工具/工作流四条路径都会非预期偏离 | 需要外部锚集 + SHA-256 校验 + 回归 = 0 的门禁 | T6 + T7；G3 |
| **STOP**（arXiv:2310.02304） | 用「沙箱绕过频率」作安全指标 | 审计事件已是数据源；本计划不排聚合，留扩展点 | 记为 T4 扩展点（P2 前） |
| **DGM**（arXiv:2505.22954）/ **Liu & Duan v4**（arXiv:2609.11873v4） | 验证器与改进器分离、锚集由系统外维护；L4 有界自改 | 锚集只读、无写接口，变更须人工确认；`fork()` 为 P2 回滚快照预留 | T6；G3/G4 |

**由此确定的优先级**：`可计量（T3→T1→T4）` → `可复现（T2+T5）` → `可回归（T6→T7）` → `合流门禁（I4）`。与原任务卡的依赖关系一致，只把「先算成本」提到最前，且 T6 与 T1 并行不占关键路径。

---

## 2. 迭代总览

| 迭代 | 目标 | 任务 | 人日 | 出口门禁 | 主依据 |
| --- | --- | --- | --- | --- | --- |
| **I1 · 可计量** | 能读出可信的 `ρ_RSI` | T3（0.5）→ T1（1.5）→ T4（1.0）；出口路由 `GET /v1/rsi/usage` | 3.25 | **G1** | RSI Tax；DSH 日志约束 |
| **I2 · 可复现** | 重启可精确恢复、回放确定 | T2（1.0）+ T5（0.5）；出口路由 `GET /v1/rsi/sessions/:id` | 1.75 | **G2** | DSH 持久化；Meta-Harness 配对 |
| **I3 · 可回归** | 篡改可检出、基线可复现 | T6（1.0）→ T7（0.5） | 1.5 | **G3** | Misevolution；DGM 验证器外置 |
| **I4 · 合流门禁** | 装配、契约、演练、发布 | 装配 + 前端 + 端到端演练 + 文档 + 托管重发 | 0.75–1.0 | **G4**（P1 准入） | T12 DoD |
| **合计** | | | **7.25–7.5 人日** | | |

**排期结论**：

- **2 人并行 ≈ 5 个工作日**（含 1 天缓冲）：A 线走关键路径 `T1 → T4 → I4`；B 线并行做 `T3 → T6 → T2 → T5 → T7`。
- **1 人串行 ≈ 8–9 个工作日**：`T3 → T1 → T4 → T2 → T5 → T6 → T7 → I4`（6.0 + 0.5 路由 + 0.75 合流 ≈ 7.25 人日 + 缓冲）。
- 关键路径：`T1(1.5) → T4(1.0) → T2(1.0)` ≈ 3.5 天；B 线 2.5 天有余量吸收 T3/T6 波动。

---

## 3. 日程图（2 人并行）

```
        D1          D2          D3          D4          D5
A 线    T1 ─────────┤ T4 ───────┤ usage 路由  │ I4 装配·前端·端到端演练·文档·发布
        (1.5d)      (1.0d)      + 测试      │
B 线    T3 ┤ T6 ────┤ T2 ───────┤ T5 ┤ T7   │ I4 契约·联调·托管重发
        (0.5) (1.0)  (1.0)       (0.5)(0.5) │ + sessions 路由
        └─ D4 上午完成 T7 与 sessions 路由，D4 下午进入合流；D5 为缓冲与发布
```

| 日 | A 线（事件 / 记账） | B 线（回放 / 锚集） |
| --- | --- | --- |
| D1 | T1（1.5d，跨 D1–D2 上午） | T3（0.5d）→ T6（1.0d，D1 下午–D2 上午） |
| D2 | T1 收尾 → T4（1.0d，D2 下午–D3 下午） | T6 收尾 → T2（1.0d，D2 下午–D3 下午） |
| D3 | T4 收尾 → `GET /v1/rsi/usage` + `.http` | T2 收尾 → T5（0.5d） |
| D4 | I4：装配、`RsiConsole` 指标卡、端到端演练 | T7（0.5d）+ `GET /v1/rsi/sessions/:id` → I4 契约与联调 |
| D5 | I4 收尾：全量验证、文档、托管重发（缓冲） | 同左 |

---

## 4. 迭代详情（任务卡）

### I1 · 可计量（D1–D3，3.25 人日）★ 关键路径

#### T3 · `llm_call` usage 透传（0.5 人日）

- **现状**：`requestHeader` / `headerFingerprint` 已交付；`LlmService.complete()` 仍只返回 `{ text, model }`。
- **改动**：`src/rsi/types.ts` 增加 `TokenUsage`；`src/executors/llm.ts` 扩展 `LlmService.complete()` 返回 `usage?` 与 `LlmCallOutput.usage?`；`createMockLlm()` 返回确定性 usage；`llm/request` 审计 `details` 增加 `usage` 或 `usageStatus: 'unknown'`。
- **接口**：
  ```ts
  export interface TokenUsage {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  }
  export interface LlmService {
    complete(input: { prompt: string; model?: string; system?: string; temperature?: number }):
      Promise<{ text: string; model: string; usage?: TokenUsage }>;
  }
  ```
- **规则**：`usage` 三字段必须是非负整数，否则视为**未上报**（不抛错、不补 0）；mock 用确定性估算（`ceil(chars / 4)`，仅 mock 使用，不代表真实 tokenizer）。
- **验收**：
  1. mock 同输入两次 usage 完全一致且 > 0；不同 prompt → `promptTokens` 不同；
  2. 自定义 provider 返回 usage → 原样透传（含 `totalTokens` 不等于两项之和也原样保留）；
  3. provider 不返回 usage → 输出无 `usage` 字段，审计 `usageStatus: 'unknown'`；
  4. 现有 188 用例零回归。
- **论文**：RSI Tax 的 token 计量来源；DSH「usage 随消息持久化（含失败）」。

#### T1 · SessionEvent 核心与 `fold()`（1.5 人日）★

- **改动**：`src/rsi/types.ts`（`SessionEvent`、`SessionState`、`RSI_SESSIONS_SERVICE = 'rsiSessions'`、`RSI_SESSION_DATA_SERVICE = 'rsiSessionData'`）；新增 `src/rsi/session-events.ts`；新增 `tests/rsi-session-events.test.ts`。
- **事件类型（11 种）**：`turn/start`、`step/start`、`message/delta`、`assistant/attempt`、`request/header`、`tool/result`、`tool/end`、`approval/request`、`approval/decision`、`usage/record`、`turn/end`。其中 `assistant/attempt`（失败尝试）与 `request/header` 是 DSH 明确要求、原卡未列的两类。
- **接口**：
  ```ts
  interface SessionsService {
    create(sessionId: string, meta?: Readonly<Record<string, unknown>>): void;
    append(sessionId: string, event: SessionEventInput): SessionEvent; // 未知 session 自动创建；seq 从 1 连续
    follow(sessionId: string, fromSeq: number, listener: (e: SessionEvent) => void): Disposer;
    fork(sessionId: string, fromSeq: number, newSessionId?: string): string;
    events(sessionId: string): readonly SessionEvent[];
    list(): ReadonlyArray<{ sessionId: string; lastSeq: number; eventCount: number }>;
  }
  interface SessionDataService { fold(sessionId: string): SessionState; has(sessionId: string): boolean }
  ```
- **语义**：只追加、事件对象冻结、历史数组只读快照；`fold()` 纯函数且幂等，结果与逐条重放 deep-equal，包含 turns / messages（含失败尝试）/ toolResults / approvals / usage 汇总 / header 指纹；`fork()` 复制 `1..fromSeq` 并重新编号，不改原会话，`fromSeq` 越界抛 `SessionRangeError`；`follow()` 先回放 `fromSeq` 起历史再推实时事件。
- **审计桥接（含在 1.5 人日内）**：新增 `createRsiSessionBridgePlugin()`，订阅 `rsiAuditLog.onChange` 单向投影到默认会话：`llm/request → request/header`、`approval/request → approval/request`、`approval/decision → approval/decision`、`action/outcome → tool/result`；`sandbox/decision`、`guard/decision` 仍只留在审计流（按 `action` 关联），不强行塞进会话事件，避免两套事实源双写。
- **验收**：
  1. `seq` 连续（1..N），重复 append 不跳号；事件冻结不可改写；
  2. `fold()` 与逐条重放 deep-equal；`fold()` 两次结果相同；未知 session 明确报错；
  3. `fork()` 新会话 seq 从 1 连续、原会话长度不变；`fromSeq` 越界报错；
  4. `follow()` 收到历史 + 实时事件，disposer 后不再收到；
  5. 卸载 `rsi-sessions` 后 `inject` 它的消费者自动停用、重载后恢复（复用内核既有语义）；
  6. 挂 `rsiAuditLog` + bridge 后，一次 `llm_call` 的 `request/header` 出现在默认会话，`fold()` 可还原 `headerFingerprint`。
- **论文**：DSH `model-visible means logged`、失败尝试 `assistant/attempt`、`request/header` 入事件流；`fork()` 为 P2 候选回滚预留快照。

#### T4 · `usageMeter` 与 RSI Tax 记账（1.0 人日）★

- **改动**：新增 `src/rsi/usage-meter.ts`、`tests/rsi-usage-meter.test.ts`；`src/rsi/types.ts` 增加 `RSI_USAGE_METER_SERVICE = 'rsiUsageMeter'`、`UsagePhase`、`AttemptOutcome`、`UsageRecord`、`UsageSummary`。
- **接口**：
  ```ts
  type UsagePhase = 'task' | 'verify' | 'explore' | 'write';
  type AttemptOutcome = 'accepted' | 'rejected' | 'rolledBack';
  interface UsageMeterService {
    record(input: { sessionId: string; phase: UsagePhase; usage?: TokenUsage | null;
                    outcome?: AttemptOutcome; meta?: Readonly<Record<string, unknown>> }): UsageRecord;
    summary(filter?: { sessionId?: string }): UsageSummary;
    records(filter?: { sessionId?: string; phase?: UsagePhase }): readonly UsageRecord[];
  }
  ```
- **记账口径（不可协商）**：
  - `N_task = Σ phase=task`；`N_RSI = Σ phase∈{verify, explore, write}`；`ρ_RSI = N_RSI / N_task`；
  - `outcome` 不影响计入：**rejected / rolledBack 的 token 全部计入 N_RSI**，另暴露 `rejectedRsiTokens`；
  - `usage` 缺失或非法 → 记 `unknown`，`unknownCount++`，**绝不记 0**；
  - `usageStatus`：无 unknown → `complete`；全 unknown 或无记录 → `unknown`；其余 → `partial`；
  - `rhoRsiReliable = usageStatus === 'complete' && nTask > 0`；`nTask === 0` 时 `rhoRsi = null`（附 `rhoRsiReason: 'no-task-usage'`）；
  - `verifyShareOfRsi = verifyTokens / N_RSI`（`N_RSI = 0` 时为 `null`）。
- **装配**：`createUsageMeterPlugin()` 声明 `inject: [RSI_SESSIONS_SERVICE]`，每条 `record()` 追加 `usage/record` 会话事件；服务缺失时插件保持 pending（fail-closed），不静默降级为纯内存。
- **验收**：
  1. 纯 task/verify 样例的 `ρ_RSI` 等于精确比值；`nTask = 0` → `null` 且 `rhoRsiReliable = false`；
  2. 一条缺 usage 的记录 → `unknownCount = 1`、`usageStatus = 'partial'`（全缺为 `unknown`），`rhoRsiReliable = false`（不得把缺失当 0 压低 ρ）；
  3. rejected / rolledBack 计入 `N_RSI` 且 `rejectedRsiTokens` 正确；
  4. 挂 `rsiSessions` 时每条记录生成 `usage/record` 事件，`fold()` 的 usage 汇总与 `summary()` 一致；
  5. 多 session 过滤与 totals 汇总正确。
- **论文**：RSI Tax 的 `ρ_RSI` 定义、「被拒尝试计入」、「缺 usage 标 unknown」；STOP 的安全计数可复用同一记录管线（扩展点）。

#### I1 出口路由：`GET /v1/rsi/usage?sessionId=`（0.25 人日，T11 收尾）

- 响应：`{ "totals": UsageSummary, "sessions": Array<UsageSummary & { sessionId: string }> }`（lowerCamelCase；`sessionId` 非法 → 400；服务缺失 → 503）。
- 新建 `backend/http/rsi/get-rsi-usage.http`，登记 `scripts/check-http-contracts.mjs` 与 `tests/http-contract.test.ts`（14 路由 / 14 契约）。

#### G1 门禁（可计量）

- `GET /v1/rsi/usage` 能读出 `rhoRsi`、`rhoRsiReliable`、`usageStatus`、`unknownCount`、`rejectedRsiTokens`；
- 被拒尝试计入、缺 usage 不记 0、`fold() == replay`、`fork()` 隔离 全部有测试；
- `pnpm test`（≥ 188 + 新增 ≥ 28）、`pnpm typecheck`、`pnpm check:http`、`pnpm build` 全绿。

---

### I2 · 可复现（D3–D4，1.75 人日）

#### T2 · JSONL 落盘与重启回放（1.0 人日）★

- **改动**：新增 `src/rsi/session-persistence-jsonl.ts`、`tests/rsi-session-persistence.test.ts`；`types.ts` 增加 `RSI_SESSION_PERSISTENCE_SERVICE = 'rsiSessionPersistence'`。
- **文件布局**：`<dir>/<sessionId>.jsonl`；`dir` 默认 `tmp/rsi-sessions`，可注入（测试用临时目录）；`sessionId` 仅允许 `[A-Za-z0-9._-]+`，含 `../` → `INVALID_SESSION_ID`。
- **行格式**：`{"seq":1,"at":"...","kind":"turn/start","payload":{...},"checksum":"<sha256(canonicalize({seq,at,kind,payload}))>"}`。
- **写入**：单写者同步追加（`appendFileSync`），顺序与内存 `seq` 一致；写入失败抛 `SessionPersistenceError` 并把该会话标为 `degraded`（后续 append 继续抛），禁止静默丢事件。
- **重放**：启动时读取目录内全部 `.jsonl`，逐行解析 + 校验 checksum + 校验 `seq` 从 1 连续 + 对 `request/header` 事件执行 `assertCanonicalRequestHeader`（DSH：持久化读取处拒绝非规范 header）；任何损坏（JSON 失败、checksum 不符、半行、跳号、重复 seq）→ 抛 `SessionReplayError({ sessionId, line, reason })`，**禁止静默跳过**（与 `rsiAuditLog` 的 best-effort 跳过明确区分并在文档标注）。
- **验收**：
  1. 写入 3 个会话 → 卸载插件 → 新 host 指向同目录重放 → `fold()` 的 canonical JSON `sha256` 与写前一致；
  2. 截断最后一行 / 改一个字节 / 删中间一行 → 重放抛 `SessionReplayError` 且带行号；
  3. `sessionId` 含 `../` 被拒；
  4. 临时目录可注入，测试后清理，不污染仓库；
  5. 追加顺序与内存 seq 一致。
- **论文**：DSH 持久化与严格重放；RSI Tax 跨重启成本可审计。

#### T5 · `llm-replay` 回放提供方（0.5 人日）

- **改动**：新增 `src/rsi/llm-replay.ts`、`tests/rsi-llm-replay.test.ts`；修改 `src/executors/llm.ts`（`createLlmExecutorPlugin` 的 `inject` 与解析时机）。
- **录制格式（JSONL）**：`{"key":"<sha256>","request":{"prompt":"...","system":null,"model":null,"temperature":null},"response":{"text":"...","model":"mock-llm-1","usage":{...}}}`。
- **命中键**：`sha256(canonicalize({ prompt: norm(prompt), system: norm(system) ?? null, model: model ?? null, temperature: temperature ?? null }))`，`norm` 仅把 `\r\n` 统一为 `\n`。
- **规则**：未命中抛 `ReplayMissError`（含 key 与 prompt 前 80 字符），**绝不回退到 mock 或网络**；重复 key 且响应一致 → 去重，响应不一致 → 加载时报错。
- **已定位的集成缺口（必须在 T5 修正）**：`createLlmExecutorPlugin` 目前 `inject` 只有 `[EXECUTOR_REGISTRY_SERVICE]`，且在 `apply` 时一次性解析 `llm`，所以卸载 `llm-mock` 后 `executor-llm` 不会重绑。修正：`inject = llmService ? [EXECUTOR_REGISTRY_SERVICE] : [EXECUTOR_REGISTRY_SERVICE, LLM_SERVICE]`，`execute` 时 `context.tryGet<LlmService>(LLM_SERVICE) ?? llmService ?? createMockLlm()`。所有现有装配点（`src/demo.ts`、`src/article/demo.ts`、`src/backend/server.ts`、4 个测试文件）均已先加载 `createMockLlmPlugin()`，零回归。
- **验收**：
  1. 同输入两次 → `text` / `model` / `usage` 逐字一致；
  2. prompt / system / model / temperature 任一不同 → key 不同；仅换行差异 → key 相同；
  3. 未命中 → `ReplayMissError`；
  4. 录制冲突 → 加载报错；
  5. 真实 host：load mock + executor → unload mock（`llm_call` 不可用）→ load `llm-replay` → `llm_call` 自动恢复并返回录制文本（验证 `inject` 热替换）；
  6. 现有用例零回归。
- **论文**：Meta-Harness / RSI Tax 配对实验的可复现前提；与 header 指纹组合成「同输入 → 同输出」CI 回归。

#### I2 出口路由：`GET /v1/rsi/sessions/:id`（0.25 人日，T11 收尾）

- 响应：`{ "sessionId": "s1", "state": SessionState, "events": SessionEvent[] }`；未知 session → 404；非法 id → 400；服务缺失 → 503。
- 新建 `backend/http/rsi/get-rsi-session.http`，登记契约（15 路由 / 15 契约）。

#### G2 门禁（可复现）

- 新 host 重放后 `fold()` digest 与写前一致；损坏行/半行/跳号显式报错并带行号；
- `llm-replay` 两次逐字一致、未命中显式报错、热替换恢复；
- `pnpm test`（≥ G1 + 新增 ≥ 16）、`typecheck`、`check:http`（15/15）、`build` 全绿。

---

### I3 · 可回归（D4，1.5 人日）

#### T6 · 冻结锚集与只读保护（1.0 人日）★

- **改动**：新增 `tests/anchors/manifest.json`、`src/rsi/anchor-set.ts`、`scripts/rsi-anchor.mjs`、`tests/rsi-anchor.test.ts`；`types.ts` 增加 `RSI_ANCHOR_SET_SERVICE = 'rsiAnchorSet'` 与相关类型。
- **锚集 v1 范围**（在 T6 落地时点生成，预计 **36 个文件**）：`tests/*.test.ts`（12 现有 + I1/I2 新增 ≈ 4）、`backend/http/**/*.http`（15）、`src/kernel/*.ts`（4）、`scripts/check-http-contracts.mjs`（1）；`tests/anchors/**` 自身不入清单；不冻结 `doc/`、`package.json`、`src/rsi/*` 新文件，避免误报。
- **manifest 格式**：`{ "schemaVersion": 1, "files": [{ "path": "tests/executor.test.ts", "sha256": "...", "bytes": 1234 }] }`；仓库相对路径、正斜杠、按字典序排序（确定性）；不含时间戳，保证重复生成逐字节一致。
- **服务**：`rsiAnchorSet` 只提供 `list()`、`hash()`（manifest 文件 sha256）、`verify()` → `{ ok, checked, mismatches: [{ path, expected, actual }], missing: [{ path }] }`；**无任何写接口**（类型层 `keyof` 断言）。
- **只读保护**：`DEFAULT_FROZEN_PATHS` 已含 `tests/anchors`、`backend/http`、`src/kernel` 与 `src/rsi/anchor-set.ts`（写入拦截已生效，复用/补测试即可）；manifest 只能通过 `node scripts/rsi-anchor.mjs generate` 人工生成并提交，CI 与评审提示 manifest diff。
- **验收**：
  1. 生成后 `verify().ok === true` 且 `checked` 等于文件数；
  2. 改任一锚集文件一个字节 → `ok === false` 且 `mismatches` 精确给出 path 与 expected/actual；
  3. 删除锚集文件 → `missing` 列出；
  4. `write_file` 写 `tests/anchors/manifest.json`、`backend/http/**`、`src/kernel/**` → `FROZEN_PATH`；
  5. 重复 `generate` 在无变更时产出逐字节相同的 manifest；
  6. `rsiAnchorSet` 无写方法（编译期断言）。
- **论文**：Misevolution 四路径回归的基线；DGM / Liu & Duan v4 的「验证器外置」；STOP 安全指标的审计数据源已就绪。

#### T7 · 基线评测脚本（0.5 人日）

- **改动**：新增 `scripts/rsi-baseline.mjs`、`doc/rsi-baseline.json`；`package.json` 增加 `"rsi:baseline": "npm run build:src && node scripts/rsi-baseline.mjs"`、`"rsi:anchor:verify": "node scripts/rsi-anchor.mjs verify"`。
- **流程**：① `rsiAnchorSet.verify()` 不通过即退出码 1 且不写 baseline；② `vitest run` 统计 passed/failed/total；③ `tsc -p tsconfig.json --noEmit` 与 `tsc -p web/tsconfig.json --noEmit`；④ `node scripts/check-http-contracts.mjs`；⑤ 汇总并写 `doc/rsi-baseline.json`。
- **输出**（不含时间戳，重复运行逐字节一致）：
  ```json
  {
    "schemaVersion": 1,
    "anchorManifestSha256": "…",
    "anchorFileCount": 36,
    "checks": {
      "test": { "passed": 0, "failed": 0, "total": 0 },
      "typecheck": { "ok": true },
      "httpContracts": { "routes": 15, "files": 15, "ok": true }
    },
    "passRate": 1,
    "totalTokens": 0,
    "rhoRsi": 0,
    "summaryHash": "sha256(canonicalize({anchorManifestSha256, anchorFileCount, checks, passRate, totalTokens, rhoRsi}))"
  }
  ```
- **验收**：
  1. 连跑两次 `pnpm rsi:baseline`，`doc/rsi-baseline.json` 逐字节一致且 `summaryHash` 为 64 位 hex；
  2. 人为改一个锚集文件 → 退出码非 0，不覆盖 baseline；
  3. 全程零真实 LLM 调用；
  4. 字段全部 lowerCamelCase；单次耗时 ≤ 60s。
- **论文**：RSI Tax「先建立 `ρ_RSI = 0` 基线，再谈自改进收益」；Misevolution 回归门槛起点。

#### G3 门禁（可回归）

- 篡改检测、缺失检测、`FROZEN_PATH` 拦截、manifest 可复现全部通过；
- `pnpm rsi:baseline` 产出稳定 `summaryHash`，锚集不通过即失败；
- `pnpm test`（≥ G2 + 新增 ≥ 10）、`typecheck`、`check:http`、`build` 全绿。

---

### I4 · 合流门禁（D4 下午–D5，0.75–1.0 人日）

1. **装配**：新增 `createRsiSessionsPlugin()`、`createRsiUsageMeterPlugin()`、`createRsiAnchorSetPlugin()`（或并入 `rsi-core`），`createDefaultHost()` 顺序：`rsi-core → sessions → persistence → usage-meter → bridge → anchor-set`；路由通过 `host.context.tryGet` 动态解析，插件卸载返回 503 而非 500。
2. **契约**：15 路由 / 15 契约双向校验；`tests/http-contract.test.ts` 同步登记。
3. **前端（0.25 人日，可裁剪）**：`RsiConsole.tsx` 增加 ρ_RSI 卡片（`usageStatus` 为 `partial` / `unknown` 时不得显示绿色通过）、锚集状态（`ok` / `mismatches`）、会话事件流；`rsi-cloud.ts` 保持未启用。
4. **端到端演练**（`tests/rsi-e2e.test.ts`，T12 剩余 DoD 五条）：
   - 越界写 `tests/anchors/**` → `FROZEN_PATH`，目标文件哈希不变；
   - 全程事件日志完整，`fold()` 可还原提案 / 审批 / 拒绝 / 记账；
   - 被拒尝试计入 `rejectedRsiTokens`，`GET /v1/rsi/usage` 可查 `ρ_RSI`；
   - 新 host 重启 → JSONL 重放 → `fold()` digest 一致；
   - `rsiAnchorSet.verify().ok === true`。
5. **文档与发布**：新增 `doc/ai-rsi-p0-completion.md`（或更新三项补充记录）；全量验证后以同一 `directory` 重新发布托管（保留分享链接）。

#### G4 门禁（= P1 准入）

- G1–G3 全绿 + 端到端五条通过 + `pnpm test` / `typecheck` / `check:http`（15/15）/ `build` / `build:web` 全绿；
- 判定 P1 的 `ρ_RSI < 0.1` 时，**只接受 `usageStatus === 'complete'` 且 `rhoRsiReliable === true` 的汇总**；
- 托管环境保持 `approvers: 0` 的 fail-closed 姿态，演练只在本地 dev-approver 下进行。

---

## 5. 门禁指标定义与阈值

| 指标 | 定义 | G1 | G2 | G3 | G4 |
| --- | --- | --- | --- | --- | --- |
| `ρ_RSI` | `N_RSI / N_task`（被拒/回滚计入） | 可读出，除零为 `null` | 跨重启一致 | 基线为 0 | P1 判定门槛 `< 0.1` |
| `rhoRsiReliable` | `usageStatus === 'complete' && N_task > 0` | 必须暴露 | 同左 | 同左 | 只认可信值 |
| `unknownCount` | 缺/非法 usage 记录数 | 不记 0 | 重放后一致 | 同左 | 必须为 0 才判定收益 |
| 重放 digest | 重放后 `fold()` 的 canonical JSON sha256 | — | 与写前一致 | 基线脚本记录 | 端到端一致 |
| 损坏行处理 | 半行/改字节/跳号 | — | 显式 `SessionReplayError` + 行号 | 同左 | 同左 |
| 锚集 `mismatches` | `verify()` 差异文件数 | — | — | 篡改后 > 0，正常为 0 | 必须为 0 |
| `summaryHash` | 基线摘要（不含时间戳） | — | — | 重复运行一致 | 记录入档 |
| 回归用例数 | `failed` | 0 | 0 | 0 | 0 |
| 契约覆盖 | 路由数 = 契约文件数 | 14/14 | 15/15 | 15/15 | 15/15 |

---

## 6. 风险与缓冲

| 风险 | 触发点 | 应对 | 缓冲 |
| --- | --- | --- | --- |
| usage 缺失导致 ρ 被低估 | T3 / T4 | `unknownCount` + `rhoRsiReliable`，门禁只认 `complete` | 含在 T4 |
| 两套事件流（`rsiAuditLog` 与 sessions）漂移 | T1 桥接 | 单向投影、不双写；审计流保留安全决策，sessions 存会话事实；测试断言幂等 | 含在 T1 |
| JSONL 半行 / 并发写乱序 | T2 | 单写者同步追加 + 行尾 checksum + 严格重放报错 | T2 预留 0.5d |
| `executor-llm` 热替换不生效 | T5 | 已定位：补 `LLM_SERVICE` 依赖 + 执行时解析 | 含在 T5 |
| 锚集范围过大导致误报 | T6 | 只冻结测试 / 契约 / 内核 / 校验器；不冻结 `doc`、`package.json`、`src/rsi` 新文件 | 含在 T6 |
| manifest 被绕过更新 | T6 | `FROZEN_PATH` 写拦截 + CI 校验 manifest diff + 人工确认 | 含在 T6 |
| 托管环境无审批回答方 | I4 | 保持 fail-closed；演练只在本地 dev-approver；托管不开写权限 | I4 |
| 范围蔓延（提前做 P1/P2） | I4 | G4 前不新增自改进逻辑；T1–T7 之外只允许 2 条验收路由 | 门禁 |

---

## 7. 与 P1 的衔接

- **P1 准入**：G1–G4 全部通过，且 `GET /v1/rsi/usage` 在演练会话上返回 `usageStatus: 'complete'`、`rhoRsiReliable: true`。
- **P1 范围（另开迭代）**：新增 `src/rsi/notes.ts` + 1 个插件（≤2048 token 有界笔记，挂到提示词，每 N=4 个失败任务触发一次改写），**不改地基**；验收：锚集 passRate 不降、回归 = 0、`ρ_RSI < 0.1`。
- **P2 才用到的预留**：T1 的 `fork()` 作为候选回滚快照；T4 的 `rejectedRsiTokens` 作为搜索强度的成本依据；T6 锚集与单调守卫继续复用。
- **暂缓**：P3 元层（L4）、`safetyMeter`（STOP 指标聚合，P2 前补）、云数据库镜像（待 WorkBuddy 云服务确认开通后按三项补充文档 §4 清单执行）。
