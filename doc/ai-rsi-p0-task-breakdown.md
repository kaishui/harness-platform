# AI RSI · P0 地基任务拆解与排期清单

> 配套文档：[AI RSI 竞品分析与落地方案](ai-rsi-competitive-analysis.md) §5.2 P0
> 拆解基准：`agent-platfrom` 当前代码（2026-12-30）· 估时为单人净开发人日，不含评审与缓冲
> 硬约束：**不修改 `src/kernel/*`**；所有能力以插件形式装配；契约先行（`scripts/check-http-contracts.mjs` 双向校验）

---

## 0. 口径校正（排期前必读）

竞品分析报告 §5.1 的现状表依据 `README.md` / `docs/architecture.md`，**落后于当前代码**。实际已实现：

| 已有能力 | 实际位置 |
| --- | --- |
| PluginHost / Fiber / `effect` / `inject` / `isolate` | `src/kernel/*` |
| `ExecutorRegistry` + `WorkflowEngine`（DAG wave、超时重试） | `src/executor/registry.ts`、`src/workflow/engine.ts` |
| `pipelineKernel` + 金融五节点 + provenance + cron 调度 | `src/pipeline/*`、`src/finance/*` |
| `http_request` / `llm_call` / `shell` / `compose_article` / `write_file` | `src/executors/*` |
| HTTP 路由 **10 个**（含 pipelines、schedules） | `src/backend/app.ts` + `backend/http/**`（10 份 `.http`） |
| `ExecutionContext` 已提供 `get` / `tryGet` / `getBatchContext()` | `src/executor/types.ts` |

P0 真正要补的缺口不变：**事件日志、成本记账、冻结锚集、审批门控、LLM 回放**。另外 `LlmService.complete()` 目前只返回 `{ text, model }`，无 usage 字段，需向后兼容扩展。

**服务命名约定**：为避免与 `docs/agent-loop.md` 中规划中的 `sessions` / `approval` 撞名，P0 服务统一加 `rsi` 前缀（`rsiSessions`、`rsiSessionData`、`rsiSessionPersistence`、`rsiUsageMeter`、`rsiApproval`、`rsiAnchorSet`），未来若上完整 agent-loop 可平滑迁移或桥接。

---

## 1. 任务总览

| ID | 任务 | 依赖 | 人日 | 关键路径 | 产出 |
| --- | --- | --- | --- | --- | --- |
| T0 | 契约先行与现状对齐 | — | 0.5 | ★ | `src/rsi/types.ts` |
| T1 | SessionEvent 核心与 `fold()` | T0 | 1.5 | ★ | `src/rsi/session-events.ts` |
| T2 | JSONL 落盘与重启回放 | T1 | 1.0 | ★ | `src/rsi/session-persistence-jsonl.ts` |
| T3 | `llm_call` usage 透传 | T0 | 0.5 | | `src/executors/llm.ts`（改） |
| T4 | `usageMeter` 与 RSI Tax 记账 | T1, T3 | 1.0 | ★ | `src/rsi/usage-meter.ts` |
| T5 | `llm-replay` 回放提供方 | T0, T3 | 0.5 | | `src/rsi/llm-replay.ts` |
| T6 | 冻结锚集与只读保护 | T0 | 1.0 | ★ | `tests/anchors/*`、`src/rsi/anchor-set.ts` |
| T7 | 基线评测脚本 | T6 | 0.5 | | `scripts/rsi-baseline.mjs`、`doc/rsi-baseline.json` |
| T8 | `approval` seam（无回答方=失败） | T0, T1 | 1.0 | ★ | `src/rsi/approval.ts` |
| T9 | 高风险动作接入审批 | T8 | 0.5 | | `src/executors/shell.ts` 等（改） |
| T10 | 默认插件装配 | T1–T9 | 0.5 | ★ | `src/backend/server.ts`（改） |
| T11 | HTTP 审计接口 + `.http` 契约 | T10 | 1.0 | ★ | `src/backend/app.ts`、`backend/http/rsi/*` |
| T12 | 集成验收与回滚演练 | T11 | 1.0 | ★ | `tests/rsi-p0.test.ts` |
| | **合计** | | **10.5 人日** | 关键路径 ≈ 7.5 人日 | |

**排期建议**：

- **2 人并行 ≈ 5–6 个工作日**（含 1 天缓冲）：A 线走关键路径 `T0 → T1 → T2 → T4 → T8 → T10 → T11 → T12`；B 线并行做 `T3 → T5`、`T6 → T7`、`T9`。
- **1 人串行 ≈ 9–11 个工作日**（含缓冲）。
- 依赖图：`T0 → {T1,T3,T6}`；`T1 → {T2,T4,T8}`；`T3 → {T4,T5}`；`T6 → T7`；`T8 → T9`；`{T2,T4,T5,T7,T9} → T10 → T11 → T12`。

---

## 2. 详细任务卡

### 阶段 A · 事件日志底座（关键路径）

#### T0 · 契约先行与现状对齐（0.5 人日）
- **目标**：把 P0 的公共类型与服务名收敛到一处，避免后续并行开发互相等接口。
- **改动**：新增 `src/rsi/types.ts`，定义 `SessionEvent`（`turn/start`、`step/start`、`message/delta`、`tool/result`、`tool/end`、`approval/request`、`approval/decision`、`usage/record`、`turn/end`）、`UsageRecord`、`ApprovalRequest` / `ApprovalDecision`、`AnchorManifest`，以及服务常量 `RSI_SESSIONS_SERVICE` 等。
- **验收**：`pnpm typecheck` 通过；`src/kernel/*` 零改动；同步修正竞品报告 §5.1 现状表。

#### T1 · SessionEvent 核心与 `fold()`（1.5 人日，依赖 T0）★
- **目标**：提供只追加事件流与「从日志折叠状态」能力，作为回放、fork、审计的唯一事实来源。
- **改动**：新增 `src/rsi/session-events.ts`，以插件形式 `ctx.provide('rsiSessions', ...)` 与 `ctx.provide('rsiSessionData', ...)`；实现 `append(sessionId, event)`（seq 单调连续）、`follow(sessionId, fromSeq)`、`fold(sessionId)`、`fork(sessionId, fromSeq)`。
- **验收**：单元测试覆盖 ① seq 连续且不可就地改写历史；② `fold()` 结果与逐条重放一致；③ `fork()` 不影响原会话；④ 服务卸载后依赖它的 `inject` 消费者自动停用、恢复后重新激活（复用内核既有语义）。

#### T2 · JSONL 落盘与重启回放（1.0 人日，依赖 T1）★
- **目标**：让事件日志跨进程存活，支持杀进程后精确恢复。
- **改动**：新增 `src/rsi/session-persistence-jsonl.ts`，提供 `rsiSessionPersistence` 服务；每 session 一份 JSONL 文件，按行追加；启动时重放校验。
- **验收**：写入 → 销毁进程 → 新进程重放，`fold()` 状态逐字节一致；**损坏行必须显式报错，禁止静默跳过**；临时目录来自可注入配置，测试不污染仓库。

---

### 阶段 B · 成本记账与可回放 LLM

#### T3 · `llm_call` usage 透传（0.5 人日，依赖 T0）
- **目标**：让 token 计数有真实来源，而不是估算。
- **改动**：`src/executors/llm.ts` 扩展 `LlmService.complete()` 与 `LlmCallOutput`，增加可选 `usage?: { promptTokens, completionTokens, totalTokens }`；`createMockLlm()` 返回确定性 usage；`createLlmExecutor()` 透传。
- **验收**：可选字段保证向后兼容，现有测试零回归；`llm_call` 输出含 usage。

#### T4 · `usageMeter` 与 RSI Tax 记账（1.0 人日，依赖 T1, T3）★
- **目标**：按 RSI Tax 论文口径记账，能算出 `ρ_RSI = N_RSI / N_task`，让 P1/P2 的收益可判定。
- **改动**：新增 `src/rsi/usage-meter.ts`，提供 `rsiUsageMeter` 服务：`record(phase: 'task'|'verify'|'explore'|'write', usage, meta)`，按 session / run 聚合 `N_task` 与 `N_RSI`，每条记录落成 `usage/record` 事件。
- **验收**：① `ρ_RSI` 计算单测通过（含除零与无 usage 场景）；② **被拒绝/回滚的尝试也计入**；③ 缺少 usage 上报时标记 `unknown`，不得当作 0 掩盖成本。

#### T5 · `llm-replay` 回放提供方（0.5 人日，依赖 T0, T3）
- **目标**：提供确定性 `llm` 提供方，替代真实网络做自改进回归测试。
- **改动**：新增 `src/rsi/llm-replay.ts`，实现 `LlmService`；按录制序号或 prompt 归一化 hash 命中返回。
- **验收**：同一输入两次结果逐字一致；未命中录制抛明确错误；卸载 `llm-mock` 并加载 `llm-replay` 后 `llm_call` 自动恢复执行（验证 `inject` 热替换）。

---

### 阶段 C · 冻结锚集与验收基线

#### T6 · 冻结锚集与只读保护（1.0 人日，依赖 T0）★
- **目标**：建立「自改进进程不可写」的评测基线，防 reward hacking 与评估器漂移。
- **改动**：新增 `tests/anchors/`（纳入现有 `pnpm test`、`pnpm typecheck`、`pnpm check:http` 与全部 10 份 `.http` 契约作为 v1 冻结集）、`tests/anchors/manifest.json`（逐文件 SHA-256）、`src/rsi/anchor-set.ts`（`rsiAnchorSet` 服务，仅提供 `list()` / `verify()` / `hash()`，不提供写接口）。
- **验收**：① 篡改任一锚集文件后 `verify()` 返回失败；② 路径白名单阻止自改进侧写入 `tests/anchors/**`、`backend/http/**`、`src/kernel/**`；③ manifest 变更须人工确认（CI 提示）。

#### T7 · 基线评测脚本（0.5 人日，依赖 T6）
- **目标**：给 P1 有界笔记基线一个可对照的起点。
- **改动**：新增 `scripts/rsi-baseline.mjs`，跑一遍冻结锚集并输出通过率、总 token、`ρ_RSI=0`；结果写 `doc/rsi-baseline.json`（沿用 `doc/fin-evidence.json` 风格）。
- **验收**：重复运行摘要一致；输出 JSON 字段 lowerCamelCase；不触发任何真实 LLM 调用。

---

### 阶段 D · 审批门控

#### T8 · `approval` seam（1.0 人日，依赖 T0, T1）★
- **目标**：自改属于高风险动作，必须「无回答方 = 失败」，绝不默认放行。
- **改动**：新增 `src/rsi/approval.ts`，提供 `rsiApproval` 服务与 `approval/request` waterfall；策略表定义高风险动作（写内核、写锚集、写验证器、改 `.http` 契约、执行 shell、超出改动半径预算）；审批请求与决策落事件日志。
- **验收**：① 无监听者时返回 `unavailable`，目标动作**完全不执行**；② 拒绝时调用方收到拒绝结果且可改道；③ 仅审批通过才放行；④ 事件日志可还原每次审批的请求人、动作、决策与时间。

#### T9 · 高风险动作接入审批（0.5 人日，依赖 T8）
- **目标**：把审批真正挂到现有执行路径上，避免「有 seam 没拦截」。
- **改动**：在 `src/executors/shell.ts` 与后续自改写文件入口前置 `rsiApproval.request()`；利用 `ExecutionContext.get/tryGet` 获取服务，不改内核。开发态可提供显式 `dev-approver` 插件（全量自动放行），**生产默认装配不含该插件**。
- **验收**：未审批时 `shell` 执行器与锚集写入均被阻断并返回可观测错误；开发态挂载 `dev-approver` 后既有 `pnpm test` 与 `pnpm demo` 不回归。

---

### 阶段 E · 装配、契约与验收

#### T10 · 默认插件装配（0.5 人日，依赖 T1–T9）★
- **目标**：让 P0 能力在服务启动时可用，且保持「扩展不改内核」。
- **改动**：`src/backend/server.ts` 的 `createDefaultHost()` 加载 P0 插件；注意 `BackendServer` 构造时通过 `createRoutes(host)` 一次性编译路由，插件加载顺序须保证服务就绪。
- **验收**：`pnpm build && pnpm start` 正常启动；卸载任一 P0 插件后既有 10 个路由仍可用，依赖服务缺失时按既有语义返回 `503 SERVICE_UNAVAILABLE`。

#### T11 · HTTP 审计接口与 `.http` 契约（1.0 人日，依赖 T10）★
- **目标**：把事件流、记账与锚集状态暴露给排障和后续前端，且纳入契约校验。
- **改动**：`src/backend/app.ts` 新增只读路由 `GET /v1/rsi/sessions/:id`（事件流与折叠状态）、`GET /v1/rsi/usage`（token 与 `ρ_RSI` 汇总）；同步在 `scripts/check-http-contracts.mjs` 的 `ROUTE_FILES` 登记，并新建 `backend/http/rsi/get-rsi-session.http`、`backend/http/rsi/get-rsi-usage.http`（含 `normal` / `400` / `404` 用例、`@token = {{$dotenv API_TOKEN}}`、lowerCamelCase）。
- **验收**：`pnpm check:http` 通过（12 路由 / 12 契约）；`:id` 接口有 404 用例；服务卸载时返回 503 而非 500。

#### T12 · 集成验收与回滚演练（1.0 人日，依赖 T11）★
- **目标**：用一次真实的「被拒自改」跑通全链路，证明 P0 可以作为 P1 的地基。
- **改动**：新增 `tests/rsi-p0.test.ts` 覆盖端到端演练。
- **验收清单**（全部通过才算 P0 完成）：
  1. 发起一次越界写入尝试（如改 `tests/anchors/**`）→ 审批无回答方 → `unavailable` → 目标文件哈希不变；
  2. 全程事件日志完整，`fold()` 可还原提案、审批、拒绝、记账；
  3. `usageMeter` 正确计入被拒尝试，`ρ_RSI` 可按 session 查询；
  4. 杀进程重启后 JSONL 重放，状态逐字节一致；
  5. 冻结锚集 `verify()` 通过，`pnpm test && pnpm typecheck && pnpm check:http && pnpm build` 全绿。

---

## 3. 风险与缓冲

| 风险 | 应对 | 缓冲 |
| --- | --- | --- |
| 审批无监听方导致开发期频繁失败 | 开发态显式挂载 `dev-approver` 插件；生产默认不挂载 | 含在 T9 |
| JSONL 并发追加写乱序 / 半行 | 单写者串行 + 行尾校验和；损坏行显式报错 | T2 预留 0.5 天 |
| `llm_call` 真实提供方不返回 usage | `usageMeter` 标 `unknown`，不静默记 0；T3 优先在 DeepSeek 通道补齐 | T4 预留 0.5 天 |
| 路由表编译时机与插件热替换冲突 | T10 先验证加载顺序，再在 T11 加路由 | T10 前置 |
| 锚集范围过大导致 P1 验证成本高 | v1 只冻结「既有测试 + 契约」这类零额外 token 的确定性基线，不引入 LLM 判题 | T6 |

---

## 4. P0 完成定义（DoD）与 P1 衔接

**DoD**：T0–T12 全部完成；`src/kernel/*` 与既有 10 份 `.http` 契约未改动；T12 的 5 条验收全绿；`doc/rsi-baseline.json` 已生成。

**与 P1 的衔接**：P0 交付后，P1「有界笔记基线」只需新增 `src/rsi/notes.ts` 与 1 个插件（`ctx.provide('rsiNotes', ...)` 挂到提示词、每 N=4 个失败任务触发一次改写），**无需再改地基**；验收直接复用 `usageMeter` 的 `ρ_RSI < 0.1` 与 `rsiAnchorSet` 的冻结锚集。
