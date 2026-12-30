# DeepSeek Harness × RSI 论文：agent-platfrom 的实现方案

> 配套文档：[AI RSI 竞品分析](ai-rsi-competitive-analysis.md) · [P0 地基任务拆解](ai-rsi-p0-task-breakdown.md)
> 日期：2026-12-30 · 证据分级：`[一手]` 已核对 arXiv/官方原文；`[二手]` 综述或技术解读，引用前需核实原文；`[社区]` 第三方插件/分析，非官方结论

---

## 0. 一句话答案

**RSI 实现 = DeepSeek Harness 论文提供的「可安全热替换的运行时」+ RSI 论文提供的「可靠学习闭环」**。前者回答「怎么改自己而不把自己搞崩」（可逆副作用 + 反应式依赖），后者回答「改什么、怎么判断改好了、值不值这个成本」（有界笔记基线 + 档案树 + 独立 Eval + RSI Tax）。

DeepSeek Harness 官方定位是**为 Harness-level RSI 铺底座，不是已完成自我进化** `[社区]`；`arXiv:2608.25512` 本身甚至是编程语言理论论文，不谈 RSI 算法，但摘要第一句就把「self-evolving agent harnesses」列为动机 `[一手]`。所以在 `agent-platfrom` 上落地时，**不能照搬 DSH 的插件机制就宣布完成 RSI，必须另建 Learning Loop 与 Eval**——这正是 DGM / RSI Tax / Meta-Harness 一系列论文补上的那一半。

---

## 1. 两条论文线各自解决了什么

### 1.1 DeepSeek Harness 线：时空可组合性（运行时基础）

**《A Programming Paradigm for Spatiotemporal Composability》** · Yifan Shi（北大 & DeepSeek-AI）、Wei Zhang（北大）、Tianyi Cui（DeepSeek-AI）· arXiv:2608.25512 [cs.PL] · 2026-08-26 · 92 页 `[一手]`

| 论文概念 | 形式化定义 | 运行时对应关系 | 本仓库现状 |
| --- | --- | --- | --- |
| **时间可组合性** | *revertible effects*：每次 context 变换都携带一个逆，由运行时持有 | `ctx.effect(fn)` 返回 disposer，`reset()` 逆序执行 | **已实现**（`src/kernel/context.ts`） |
| **空间可组合性** | *reactive coeffects*：每次 context 变化按组件 coeffect 规格分类，驱动激活/停用 | `inject(names, cb)`：依赖就绪 apply、消失回滚、恢复重跑 | **已实现**（`src/kernel/context.ts`、`plugin-host.ts`） |
| **context paradigm** | effect context 与 coeffect context 统一为单一 context type，诱导观察等价 | `Context` 作为唯一注册与解析面；Fiber 隔离作用域 | **已实现**（`isolate()` + detached Fiber） |
| **动态组合演算** | 从单组件的可组合性推广到交错组件构成的整系统 | `PluginHost/Fiber` 多轮 `evaluate()` 至不动点 | **已实现**（`evaluate()` 多轮扫描） |

> 论文实证以 Koishi（4000+ 社区插件）为系统级验证、VSCode 作对照（top 100 扩展中 87 个含可执行代码，卸载需重启 Host），自承仅单一生态/单一语言、缺乏受控对比 `[二手, 需核实原文]`。

**DSH 工程架构**（`[一手]` 官方文档 + `[社区]` 社区镜像整理）在此基础上补了四层东西：

1. **组合层**：`profile` / `bundle` / `patch`（`cordis.patch.yml`）——「这次启动装哪些插件」是配置数据，不是代码；
2. **核心主干**：`sessions`、`systemPrompt`、`tools`、`agents`、`agentLoop`、`llm` 六个服务包 + scope 库；**扩展依赖 `agent` 契约，从不依赖 `agent-loop` 实现**（`agentLoop` 通过 `ctx.agents.setFactory()` 注册为工厂）；
3. **能力 seam 三角色**：Service Definition（Cordis `Service` 抽象类或注册表，**不是 TS interface**）→ Provider → Consumer；如 `ctx.llm` 有 `llm-deepseek` / `llm-pi-ai` / `llm-replay`；
4. **三个事件域**：会话事件（持久事实）、Agent 事件（实时拦截）、能力事件（seam 策略），以及两条不变式：**model-visible means logged**、**Session 是唯一真源**。

### 1.2 RSI 论文线：学习闭环与经济性

| 论文 | 对实现的硬约束 | 一手结论 |
| --- | --- | --- |
| Liu, Duan 等 36 人《Recursive Self-Improvement in AI》v4（arXiv:2609.11873, 2026-12-29） | 界定 L1–L5 与「改进机制本身是否被改写」的判据 | 匹配预算下改进能持续多久、是否抵得过开发与验证成本，仍开放 `[一手]` |
| DGM（arXiv:2505.22954, ICLR 2026） | 用**实证筛选**替代不可行的「先证明有益」；保留档案树与非贪心父代 | SWE-bench 20.0%→50.0%，Polyglot 14.2%→30.7% `[一手]` |
| RSI Tax（arXiv:2611.13524, 2026-11） | 先算净值再决定搜索强度；验证占 RSI Tax 74.8%–93.6% | ≤2048 token 有界笔记基线匹配或超过搜索密集型方法，总 token 省 65.6%–71.0% `[一手]` |
| Meta-Harness（arXiv:2603.28052, COLM 2026） | 反馈**不要过度压缩**，把历史源码+轨迹+分数暴露给 proposer | 文本分类 +7.7 点且上下文 token 少 4×；IMO 级 200 题跨 5 个 held-out 模型 +4.7 点 `[一手]` |
| Misevolution（arXiv:2509.26354, ICLR 2026） | 模型/记忆/工具/工作流四条路径都要回归检查 | 自演化偏离普遍存在，顶级模型亦中招 `[一手]` |
| STOP（arXiv:2310.02304, COLM 2024） | 把「生成代码绕过沙箱频率」作为安全指标 | 改进器可自改并迁移；量化沙箱绕过 `[一手]` |

### 1.3 两线的交汇点

```
                     DSH / Cordis 论文（arXiv:2608.25512）
               ┌──────────────────────────────────────────────┐
               │  revertible effects  →  候选改动可完全回滚     │
               │  reactive coeffects  →  依赖变化自动激活/停用   │
               │  seam + Session 日志 →  改动面清晰、过程可回放  │
               └──────────────────────┬───────────────────────┘
                                      │ 只解决「能安全地改」
                                      ▼
               ┌──────────────────────────────────────────────┐
               │  RSI 论文组（DGM / RSI Tax / Meta-Harness）    │
               │  Learning Loop：从轨迹提出修改                  │
               │  Eval：配对比较 + held-out + 统计门控           │
               │  Economics：ρ_RSI 与净值收益决定保留或回滚       │
               └──────────────────────────────────────────────┘
                                      │ 补上「改得对不对、值不值」
                                      ▼
                           可验证的 Harness-level RSI
```

**核心判断**：`agent-platfrom` 的 `Context` 已经把论文里最难的「时空可组合性」用 ~200 行 TypeScript 实现了，这是它做 RSI 的最大资产；**真正的缺口全在右半边**（日志、记账、Eval、Learning Loop）。

---

## 2. 本仓库 ↔ DeepSeek Harness 能力对照

| 维度 | DSH 机制 | `agent-platfrom` 现状 | 实现 RSI 需要补 |
| --- | --- | --- | --- |
| 内核 | Cordis `effect` / `inject` / `isolate` / Fiber | `src/kernel/*` 已实现语义等价，零第三方依赖 | 无需改内核 |
| 组合层 | profile / bundle / `cordis.patch.yml` | `createDefaultHost()` 硬编码装配 | **可版本化的组合描述**（`rsiComposition` 服务），让 RSI 输出「组合补丁」 |
| 会话真源 | `ctx.sessions` + `sessionData` State Map + `sessionPersistence` JSONL | 仅 workflow 内存 Map | T1/T2 事件日志、`fold()`、JSONL、fork/replay |
| 模型 seam | `ctx.llm` + `llm-deepseek` / `llm-replay` + `request/header` 规范指纹 | `src/executors/llm.ts` 的 `LlmService.complete()`，无 usage、无 replay、无 header | T3 usage、T5 `llm-replay`、**新增规范 header 指纹** |
| 记账 | `ctx.tokenMeter`（按会话隔离回放折叠区，不可变带修订版本） | 无 | T4 `usageMeter`，按 `task/verify/explore/write` 拆分 |
| 审批 | `ctx.approval` 的 `approval/request` waterfall，无回答方 → `unavailable` | 无 | T8/T9，且加**单调 ToolGuard**（只能收紧，不能放行） |
| 沙箱一致性 | `ctx.sandboxPolicy` 统一 bash 与 fs 根目录；`permissionPresets` 绑定沙箱模式与审批策略 | `shell` 执行器 `execFile` 无沙箱，无 fs seam | T9 补 `sandboxPolicy` 与写路径白名单 |
| 工具管线 | `ctx.tools.execute()` + `tools/pre-execute` 的 allow/deny/ask/cancel | `executorRegistry` 是工作流节点，不是模型工具管线 | P0 先靠审批+路径白名单兜底；P2 再建模型工具管线 |
| Eval 基础 | Creator mode 产出 Patch + 修改理由 + 人工反馈（**创作轨迹还不是 Eval**） | 无 | 冻结锚集 T6 + 统计门控（P2） |

> 关键差异：本仓库的 `Executor` 是 DAG 节点类型，DSH 的 `ctx.tools` 是面向模型的工具注册表 + 批次执行管线。P0 阶段不要混淆两者，用 `executorRegistry` + `approval` 即可跑通有界 RSI；到 P2 需要模型自主调用工具时再引入 `tools` seam。

---

## 3. 具体实现设计

### 3.1 分层与可编辑边界（最重要的一张图）

```
┌─ 组合层 Composition（RSI 的主要输出面）────────────────────────┐
│  rsiComposition: 插件清单 + Executor 实现选择 + 提示词段 + DAG  │
│  ↓ 每次自改产出一份「组合补丁」，不是直接改运行中的内核对象       │
├─ 可编辑层 Editable（白名单）────────────────────────────────────┤
│  · src/rsi/notes.ts（≤2048 token 有界笔记）                     │
│  · src/executors/*（Executor 实现）                             │
│  · 提示词段 / Workflow DAG 定义 / 策略参数                       │
├─ 冻结层 Frozen（硬边界，写操作一律 unavailable）──────────────────┤
│  · src/kernel/*      · src/rsi/anchor-set.ts · tests/anchors/*  │
│  · src/rsi/usage-meter.ts · src/rsi/approval.ts                 │
│  · backend/http/**/*.http 契约 · 验证器与统计门控本身             │
├─ 地基 Bedrock（P0）────────────────────────────────────────────┤
│  SessionEvent 日志 · fold/JSONL · usageMeter · llm-replay        │
│  approval waterfall · sandboxPolicy · 规范 header 指纹           │
└────────────────────────────────────────────────────────────────┘
```

**为什么 RSI 输出「组合补丁」而不是直接改代码**：DSH 的 profile/bundle/patch 把「装什么」变成数据；对应到本仓库，就是让改进器产出一份可 diff、可版本化、可在 `ctx.isolate()` 中试装载的组合描述。`revertible effects` 保证补丁卸载后系统逐字节回到原状态，`reactive coeffects` 保证依赖该服务的插件自动停用并在新实现就绪后重跑——这正是 `arXiv:2608.25512` 的「事务式 Harness Mutation」。

### 3.2 一次自改进循环的完整时序

```
1. OBSERVE  从 SessionEvent 日志 fold 出失败轨迹 + usage（含被拒尝试）
                 ↓  Meta-Harness：不压缩反馈，proposer 可读源码/轨迹/分数
2. PROPOSE  proposer 产出「组合补丁」+ 修改理由 + 预期影响半径
                 ↓  RSI Tax：先判断这一轮该用「有界笔记」还是「候选搜索」
3. APPROVE  rsiApproval.request()：越界写入 / 无回答方 → unavailable，直接结束
                 ↓  单调守卫：只能收紧权限，任何监听器不能放行
4. ISOLATE  const scope = ctx.isolate(`candidate-${id}`)
            scope.effect(() => 装载补丁提供的服务/Executor/提示词段)
            → 依赖就绪自动激活，异常则 effect 栈逆序回滚
                 ↓
5. VERIFY   三级漏斗：冒烟(pnpm build/test/check:http) → 锚集子集 → 全量锚集 + held-out
            统计门控：task 级配对比较 + McNemar / bootstrap，噪声底由历史 baseline 标定 [社区, dsh-selfharness]
                 ↓
6. DECIDE   通过后写入档案树 + 灰度生效；未通过则 scope.dispose()，代价计入 N_RSI
                 ↓
7. RECORD   append('rsi/decision', { patchHash, headerFingerprint, nTask, nRsi, verdict })
            全部落到仅追加日志，供下一轮 fold 与事后审计
```

### 3.3 核心代码骨架（贴合本仓库 API）

```ts
// src/rsi/loop.ts —— RSI 闭环的最小骨架，不改 src/kernel/*
export interface CompositionPatch {
  readonly id: string;
  readonly target: 'notes' | 'executor' | 'promptSection' | 'workflowDag';
  readonly diff: string;            // 可序列化、可审计的组合补丁
  readonly reason: string;
  readonly budget: { readonly maxFiles: number; readonly maxDiffTokens: number };
}

export async function applyCandidate(
  host: PluginHostImpl,
  patch: CompositionPatch,
  deps: { approval: RsiApproval; usage: RsiUsageMeter; verify: RsiVerifier },
): Promise<'adopted' | 'rejected'> {
  // ① 冻结层与预算门控（单调守卫：只能拒绝，不能放行）
  const decision = await deps.approval.request({ action: 'rsi/applyPatch', patch });
  if (decision.status !== 'allowed') return 'rejected';

  // ② 事务式 Harness Mutation：隔离作用域 + 可逆副作用
  const scope = host.context.isolate(`candidate-${patch.id}`);
  const started = Date.now();
  try {
    const dispose = mountPatch(scope, patch);   // 内部全走 ctx.effect / ctx.provide
    const verdict = await deps.verify.run(scope, { anchorSet: 'frozen', heldOut: 'strict' });
    if (!verdict.passed) {
      dispose();                                 // 逆序回滚，宿主零残留
      return 'rejected';
    }
    return 'adopted';                            // 灰度生效，档案树记录 patchHash
  } finally {
    deps.usage.record('verify', Date.now() - started, { patchId: patch.id });
    scope.dispose();                             // 无论采纳与否，候选作用域都不残留
  }
}
```

**两个易错点**：
- `ctx.effect(fn)` 是**先执行 `fn` 再入栈**（`docs/architecture.md §3.2`），所以补丁内部注册的服务会先于外层 disposer 回滚，顺序天然正确；不要自己另写一套手动回滚。
- `scope.dispose()` 只能回收**注册类副作用**（服务、监听器、定时器）；补丁若改了磁盘上的笔记文件，必须保存旧内容并在 `finally` 中恢复——**可逆副作用 ≠ 可逆文件写入**，这是从 Cordis 论文落到工程时最容易混淆的地方。

### 3.4 把 DSH 的关键约束翻译成 RSI 防线

| DSH 机制 | 在 RSI 中防住什么 |
| --- | --- |
| `request/header` 规范形式（禁 `system` 字段、省略空 `tools`/`adapterDefaults`） | 规范形式 = 可比较指纹，使「同一任务、改前 vs 改后」的配对比较可程序判定；否则无法区分改进与提示词扰动 |
| `model-visible means logged` + 失败尝试记为 `assistant/attempt` | 防止失败自改伪造「看起来成功」的历史；日志是 Eval 的唯一输入 |
| `tokenMeter` 不可变带修订版本 + `usage` 随消息持久化（失败也留） | `ρ_RSI` 与净值收益可复算，避免「只统计成功轮次」的自欺 |
| `approval` waterfall 无回答方 → `unavailable`；`ToolGuard` 单调 | 无人值守时不放行任何自改；后加载的插件不能撤销既有拒绝 |
| `sandboxPolicy` 让 bash 与 fs 共享根目录；`permissionPresets` 绑定两者 | 防止「shell 被限制、写文件没被限制」的边界错位 |
| session 只追加、压缩用 surface replace 且带 `sourceEventSeqs` | 上下文裁剪可回放，不破坏 RSI 轨迹的审计链 |
| `llm-replay` 提供方 | 同一输入 → 同一改动的确定性回归测试，P1/P2 的 CI 基石 |

> 官方明确提示「不要把沙箱提示当作遏制保证」，社区 RSI 插件也直言「隔离防的是写错，防不了恶意代码」`[社区]`。因此**隔离 + 回滚是正确性机制，不是安全机制**；安全必须靠冻结层、单调守卫、审批与人工授权。

---

## 4. 与 P0 任务清单的对齐与补充

[P0 任务拆解](ai-rsi-p0-task-breakdown.md) 的 13 个任务覆盖了 DSH 地基的大部分，但对照 DSH 论文与官方文档，**建议补 3 项到 P0**（否则 P1/P2 无法做严格配对验证）：

| 补充项 | 归属任务 | 理由 | 状态 |
| --- | --- | --- | --- |
| **`request/header` 规范指纹**（禁冗余字段、规范化序列化、sha256） | 并入 T1 / T3 | 配对比较与复现的前提；没有它，A/B 改动的差异无法归因 | ✅ 2026-12-31 已实现，见 [三项落地记录](ai-rsi-p0-3items-implementation.md) |
| **`sandboxPolicy` 与写路径白名单**（统一 shell 与文件写入边界） | 并入 T9 | DSH 用共享根目录避免 bash/fs 边界错位；本仓库 `shell` 当前裸跑 `execFile` | ✅ 2026-12-31 已实现，见 [三项落地记录](ai-rsi-p0-3items-implementation.md) |
| **单调 `ToolGuard`（只拒不放）与 `allow/deny/ask/cancel` 决策语义** | 并入 T8 | 保证后加载插件无法开后门，审批语义与 DSH 对齐 | ✅ 2026-12-31 已实现，见 [三项落地记录](ai-rsi-p0-3items-implementation.md) |

另外，RSI 论文要求的**统计门控**（task 级配对 + McNemar/bootstrap + 历史 baseline 噪声底）在 P0 不做，建议放在 P2 的验证器里；P1 只需「锚集 + held-out 双通过、回归数=0」的确定性门槛。

---

## 5. 分阶段实现路线（两条论文线的合成）

| 阶段 | DSH 论文提供 | RSI 论文要求 | 本仓库具体产出 | 验收 |
| --- | --- | --- | --- | --- |
| **P0 地基** | revertible effects / reactive coeffects（已有）+ 会话日志 / approval / tokenMeter / llm-replay / 规范 header / sandboxPolicy | 先有记账与冻结评测，才能谈净收益 | T0–T12 + §4 三项补充 | 一次被拒自改全链路演练通过 |
| **P1 有界笔记基线** | `ctx.provide('rsiNotes')` 注入提示词段，作用域 reset 自动撤销 | RSI Tax：≤2048 token、无候选搜索、失败驱动 | `src/rsi/notes.ts` + 1 个插件；每 N=4 失败任务改写一次 | 锚集提升、回归=0、`ρ_RSI < 0.1` |
| **P2 有界组合搜索（L3）** | 组合补丁 + `ctx.isolate()` 事务式装载 + seam 三角色 | DGM 档案树/非贪心父代 + Meta-Harness 完整反馈 + RSI Tax 三级漏斗 + 统计门控 | `proposer` / `archive` / `verifier`；只改 Executor、提示词段、DAG | 净值收益为正、双集统计显著、越界写入=0 |
| **P3 元层（L4，暂缓）** | Creator mode 式 runtime 检查与 preset 试验 | 改进机制本身进入搜索空间，须独立 Eval 与人工授权 | 父代选择/预算策略可编辑 + 外部审计 | 仅编码类可判分域试点 |

---

## 6. 安全与银行场景边界

1. **三层防线不能互相替代**：隔离回滚（正确性）→ 冻结层+单调守卫（完整性）→ 人工审批+全链路审计（合规）。DSHRSI 的「只收紧不放行」原则可直接照搬 `[社区]`。
2. **元层禁止触碰业务口径**：若接本仓库已有的金融固定报表链路（`docs/fin-reports.md`），报表口径、数据源、计算公式与 `.http` 契约永久冻结；`docs/agent-loop-cordis-finance.md §B` 的结论仍然成立——**Harness 保证「过程可核对、可回放、可控」，不保证「数字是对的」**。
3. **安全度量内置**：参照 STOP，把「越界写入尝试、沙箱绕过尝试、契约违规」做成 `safetyMeter`，与 `usageMeter` 并列落事件 `[一手, arXiv:2310.02304]`。

---

## 7. 参考来源

### 一手核对
- **arXiv:2608.25512** · Yifan Shi, Wei Zhang, Tianyi Cui (2026-08-26) · *A Programming Paradigm for Spatiotemporal Composability* · 92 页 · `github.com/cordiverse/paper`
- DeepSeek Harness 官方能力 Seams 文档 `https://deepseek-harness.github.io/deepseek-harness/reference/capability-seams`；`@deepseek-ai/dsh-agent-loop` README（中文版）
- arXiv:2609.11873v4（Liu, Duan 等 36 人，2026-12-29）；arXiv:2505.22954（DGM）；arXiv:2611.13524（RSI Tax）；arXiv:2603.28052（Meta-Harness）；arXiv:2509.26354（Misevolution）；arXiv:2310.02304（STOP）；arXiv:2408.08435（ADAS）；arXiv:2603.19461（Hyperagents）；arXiv:2506.13131（AlphaEvolve）
- 本仓库 `docs/architecture.md`、`docs/agent-loop.md`、`docs/agent-loop-cordis-finance.md`、`src/kernel/*`、`src/backend/*`

### 社区 / 二手（需核实原文）
- DeepSeek Harness 架构总览与术语表社区镜像（`github.com/Maidang1/dsh` 等）；量子位、机器之心、腾讯技术工程对 Cordis 论文的解读
- 第三方 RSI 插件实践：`dsh-rsi / DSHRSI`（`github.com/qybaihe/dshrsi`）、`dsh-selfharness`（Harness Pack + McNemar/bootstrap 门控）、`deepseek-desk-rsi`；以及「DSH 是自进化 Agent 的基石」等分析文
- 注：DSH 官方未宣称已实现可验证的 RSI 闭环插件；上述插件与实测均为社区/第三方成果，不代表官方能力或基准结论。
