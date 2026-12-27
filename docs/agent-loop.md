# Agent Loop 实现指南

> 参考：[DeepSeek Harness · 能力 Seams 与核心服务](https://deepseek-harness.github.io/deepseek-harness/reference/capability-seams)、[能力的三种角色设计](https://deepseek-harness.github.io/deepseek-harness/develop/practice/)、[服务与依赖](https://deepseek-harness.github.io/deepseek-harness/develop/framework/service)
>
> 适用范围：本仓库的「一切皆插件」Harness（`src/kernel`）。文中区分两类内容：**事实**（来自参考文档的服务名、角色、职责）与**设计建议**（推断/落地做法）。

## 0. 一句话结论

Agent Loop **不是一个什么都干的超级插件**，而是「唯一的具体循环插件」：

- 它**只做调度**：读会话日志 → 收集提示词 → 调 LLM 流 → 有工具调用就批量执行 → 把结果追加回日志 → 决定继续或收尾。
- 它**只依赖定义，不依赖实现**：`llm`、`sessions`、`sessionData`、`sessionPersistence`、`systemPrompt`、`tools`、`agents` 全部通过 `inject` 注入；换 LLM 提供方、换存储后端、换压缩策略都不改循环代码。
- 它**把事件日志当唯一事实来源**：循环的每一步都可以从日志折叠重建，因此天然可恢复、可回放、可 fork、可压缩；压缩与裁剪是日志的消费者，不改历史。
- **扩展方不依赖循环包**：扩展只依赖 `dsh-agent` 的事件与服务，而不是依赖 `agent-loop` 这个包（事实）。

## 1. 先理解「能力 Seam」

参考文档把服务按角色分成四类（事实）：

| 角色 | 含义 | 例子 |
| --- | --- | --- |
| `core` | 核心主干服务，单一实现，定义稳定的主干语义 | `sessions`、`sessionData`、`tools`、`systemPrompt`、`agents` |
| `seam` | **可替换的能力缝**：一套接口 + 至少两个可换的提供方 | `llm`、`approval`、`subagents`、`workflowEngine`、`sessionPersistence` |
| `service` | 独立的单点服务，无提供方注册表 | `deviceHub`、`connection`、`actionCards` |
| `bundle` | 组合包／组合点，只做装配，不定义新能力 | `agentLoop`（唯一的具体循环插件） |

并且 seam 内部再拆**三种角色**（事实）：

```
Service Definition  ──inject──▶  Service Provider
        ▲                             （可替换实现）
        └────────inject────────── Service Consumer
```

- **任何一个角色都不是 seam，三者合起来才是。**
- Provider 与 Consumer **互不依赖**，都只依赖 Definition；因此换提供方时，工具/消费方一行不改。
- 只有当角色需要独立演进时才拆包；简单的工具插件不要预防性拆分。

**对 Agent Loop 的直接推论**：Loop 是 `ctx.llm`、`ctx.tools`、`ctx.sessions` 等服务的 **Consumer**，不是这些能力的拥有者。它永远不应该 `import` 某个具体 LLM SDK 或某个存储实现。

## 2. Agent Loop 在能力地图上的位置

```mermaid
flowchart TB
  subgraph BUNDLE["bundle：装配"]
    LOOP["agent-loop<br/>唯一的具体循环插件"]
  end

  subgraph CORE["core：主干服务"]
    AG["agents<br/>实时句柄 · 创建/恢复工厂 · 发起方传播"]
    SS["sessions<br/>仅追加 Session · 持久事件流"]
    SD["sessionData (seam)<br/>open/fork · State Map · checkpoint"]
    SP["systemPrompt<br/>每步收集提示词段 + 工具 schema"]
    TL["tools<br/>作用域注册表 · tools.execute 批次管线"]
    SC["sessionController<br/>命令 · 冷读 · 跟随 · 激活策略"]
    TM["tokenMeter / toolResultPruner"]
  end

  subgraph SEAM["seam：可替换"]
    LLM["llm<br/>提供方无关的流式服务"]
    APR["approval<br/>approval/request waterfall"]
    SUB["subagents<br/>spawn/fork/acp/codex/..."]
    SPS["sessionPersistence<br/>SessionEvent 落盘"]
    WF["workflowEngine"]
  end

  LOOP -->|inject| AG
  LOOP -->|inject| SS
  LOOP -->|inject| SD
  LOOP -->|inject| SP
  LOOP -->|inject| TL
  LOOP -->|inject| LLM
  LOOP -->|inject| SPS
  TL -->|策略与分发时触发| APR
  WF -->|agent() 扇出| SUB
  SPS --> SS
  SD --> SS
  SC --> LOOP
  TM -->|压力信号| LOOP
```

Loop 直接消费的核心服务及其职责（事实）：

| 服务 | 角色 | 文档里的职责 | Loop 怎么用 |
| --- | --- | --- | --- |
| `ctx.llm` | `seam` | 适配器注册提供方；agent loop 与压缩调用提供方无关的流服务 | 发流式请求，消费增量与结束原因 |
| `ctx.sessions` | `core` | 拥有仅追加的 Session 实例，并发出持久的会话事件流 | 追加事件、读取事件流 |
| `ctx.sessionData` | `seam` | 创建、以读/写模式打开并 fork 事件数据；持有 State Map，按 key 折叠状态，可从 checkpoint 恢复 | 每步折叠状态；fork 子会话 |
| `ctx.sessionPersistence` | `seam` | JSONL backend 把 `SessionEvent` 词汇持久化到每 Session 一份产物 | 断点恢复、冷读、回放 |
| `ctx.systemPrompt` | `core` | 为每个步骤收集提示词各部分和面向模型的工具 schema | 每步拼装请求 |
| `ctx.tools` | `core` | 按作用域维护注册表，交给该作用域选中的根注册表；`ctx.tools.execute()` 通过处理工具策略和分发的共享流水线运行原始调用批次 | 执行模型返回的 tool_calls 批次 |
| `ctx.approval` | `seam` | 一次性权限决策通过 `approval/request` waterfall 分派；无回答方时以 `unavailable` 关闭失败 | 高风险工具调用前置审批 |
| `ctx.agents` | `core` | 拥有实时 Agent 句柄、创建/恢复工厂 seam、进程本地的发起方传播 | 句柄注册、恢复、发起方归属 |
| `ctx.subagents` | `seam` | 进程内 spawn/fork、ACP、Codex、Claude Code 等子代理后端 | 需要子任务时委派 |
| `ctx.agentTeams` | `core` | 子代理树共享的任务 DAG | 多代理协作 |
| `ctx.workflowEngine` | `seam` | 每上下文一个引擎；`agent()` 调用通过 `ctx.subagents` 扇出 | 用工作流编排多步 agent |
| `compaction-basic` + `tokenMeter` / `toolResultPruner` | `core`/包 | 压力测量与可回放裁剪、摘要压缩；它消费 `llm` | 上下文将溢出时触发压缩 |

> 注意：`ctx.agentLoop` 是 `bundle`，被 `base`、`sdk-minimal` 装配，而**扩展包依赖 `dsh-agent` 的事件和服务，不依赖此包**（事实）。这是「可替换循环本身」与「循环对外契约稳定」的分界线。

## 3. 循环本体：turn / step 状态机

### 3.1 术语

- **turn（轮次）**：一次用户输入到最终答复之间的全过程，可包含多个 step。
- **step（步）**：一次「组装提示词 → LLM 流 → 取回结束原因 → 执行工具 → 追加工结果」的往返。
- **SessionEvent 词汇**：只追加的事件记录，`sessionData` 的 State Map 通过**在每条日志上折叠**得到状态。

### 3.2 最小状态机

```mermaid
stateDiagram-v2
  [*] --> 组装提示词
  组装提示词 --> LLM流: systemPrompt.collect() → llm.stream()
  LLM流 --> 追加增量: delta 事件
  追加增量 --> LLM流
  LLM流 --> 收尾: finish=stop / 无工具调用
  LLM流 --> 审批: finish=tool_calls
  审批 --> 拒绝: approval/request 返回拒绝或 unavailable
  审批 --> 执行工具: 允许
  执行工具 --> 追加结果: tool_result 事件
  追加结果 --> 组装提示词: 下一 step
  拒绝 --> 追加结果: 以错误结果回填，模型可改道
  收尾 --> [*]
```

### 3.3 伪代码（可运行的骨架）

```ts
async function runTurn(ctx: Context, session: Session, input: UserInput): Promise<TurnResult> {
  const abort = new AbortController();
  await ctx.sessions.append(session.id, { type: 'turn/start', input });

  for (let step = 0; step < ctx.agentConfig.maxSteps; step += 1) {
    // 1) 每步从日志折叠重建状态，而不是在闭包里攒可变对象
    const state = await ctx.sessionData.fold(session.id);
    if (state.pendingCompaction) {
      // 压缩是日志消费者：产出一条可回放的压缩记录，不改写历史
      await ctx.compaction.compact(session.id);
    }

    // 2) 组装请求：提示词分组 + 面向模型的工具 schema 都来自 core 服务
    const prompt = await ctx.systemPrompt.collect(session.id, { step });
    const request = {
      model: state.modelSelection,
      messages: state.modelVisibleMessages,
      tools: prompt.toolSchemas,
      signal: abort.signal,
    };

    // 3) 流式调用 LLM；增量立即落成事件，前端/持久化/投影各自订阅
    await ctx.sessions.append(session.id, { type: 'step/start', step });
    let finishReason: FinishReason = 'stop';
    for await (const chunk of ctx.llm.stream(request)) {
      if (chunk.type === 'delta') {
        await ctx.sessions.append(session.id, { type: 'message/delta', step, text: chunk.text });
      } else if (chunk.type === 'end') {
        finishReason = chunk.reason;
      }
    }

    // 4) 没有工具调用 → 本 turn 收尾
    if (finishReason !== 'tool_calls' || state.pendingToolCalls.length === 0) {
      await ctx.sessions.append(session.id, { type: 'turn/end', reason: 'completed' });
      return { status: 'completed' };
    }

    // 5) 工具批次：统一走 tools.execute()，权限策略在管线里触发审批
    const results = await ctx.tools.execute(state.pendingToolCalls, {
      sessionId: session.id,
      signal: abort.signal,
      // approval 是 seam：没有回答方时返回 unavailable，循环按错误结果回填
    });
    await ctx.sessions.append(session.id, { type: 'tool/result', step, results });
  }

  await ctx.sessions.append(session.id, { type: 'turn/end', reason: 'max_steps' });
  return { status: 'max_steps' };
}
```

### 3.4 不变量（比代码更重要）

| 不变量 | 原因 |
| --- | --- |
| **日志只追加** | 持久化、冷读、查询、投影、fork 都从同一条事件流派生；任何「就地改历史」都会让回放与 UI 分叉 |
| **每步从日志折叠状态** | 进程被杀后可恢复；`sessionData` 的 checkpoint 让恢复不必从头折叠 |
| **流式增量也入日志** | 断线重连可补齐已生成内容；「已经生成但未落盘」的窗口最小化 |
| **工具调用成批执行，单次失败不阻断整批** | 一个工具失败要作为 `tool_result` 回填给模型，由模型改道，而不是抛异常终止循环 |
| **审批无回答方 = 失败且可观测** | `approval/request` 无监听者时以 `unavailable` 关闭；绝不能默认放行 |
| **取消贯穿全程** | `AbortSignal` 必须传进 LLM 流和每个工具执行；取消也要落 `turn/end` 事件 |
| **压缩/裁剪不改写历史** | `toolResultPruner` 做的是「可回放的表层替换」；压缩结果也是日志里的新事件 |

## 4. 需要先定义的服务接口（Service Definition 草稿）

以下是落地的**接口建议**（非文档原文）。类型全部先落在 Definition 包里，Provider 和 Consumer 只依赖它。

```ts
// packages/llm/llm/src/index.ts —— seam 定义
export interface LlmRequest {
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly ToolSchema[];
  readonly signal?: AbortSignal;
}

export type LlmChunk =
  | { readonly type: 'delta'; readonly text: string }
  | { readonly type: 'tool_call'; readonly call: ToolCall }
  | { readonly type: 'end'; readonly reason: 'stop' | 'tool_calls' | 'length' | 'aborted' };

export abstract class LlmService {
  abstract stream(request: LlmRequest): AsyncIterable<LlmChunk>;
}
```

```ts
// packages/core/session/src/index.ts —— core 事件日志
export type SessionEvent =
  | { readonly seq: number; readonly type: 'turn/start'; readonly input: UserInput }
  | { readonly seq: number; readonly type: 'step/start'; readonly step: number }
  | { readonly seq: number; readonly type: 'message/delta'; readonly step: number; readonly text: string }
  | { readonly seq: number; readonly type: 'tool/result'; readonly step: number; readonly results: readonly ToolResult[] }
  | { readonly seq: number; readonly type: 'turn/end'; readonly reason: string };

export abstract class SessionsService {
  abstract append(sessionId: string, event: Omit<SessionEvent, 'seq'>): Promise<SessionEvent>;
  abstract follow(sessionId: string, fromSeq: number): AsyncIterable<SessionEvent>;
}
```

```ts
// packages/core/tools/src/index.ts —— 共享执行管线
export abstract class ToolsService {
  /** 统一处理策略、审批、分发；返回与入参等长的结果数组。 */
  abstract execute(calls: readonly ToolCall[], context: ToolExecContext): Promise<readonly ToolResult[]>;
}
```

```ts
// packages/core/system-prompt/src/index.ts
export abstract class SystemPromptService {
  /** 为某个 step 收集提示词各部分与面向模型的工具 schema。 */
  abstract collect(sessionId: string, options: { readonly step: number }): Promise<{
    readonly sections: readonly PromptSection[];
    readonly toolSchemas: readonly ToolSchema[];
  }>;
}
```

```ts
// packages/core/agent-loop/src/index.ts —— 唯一的 bundle 装配
export const name = 'agent-loop';
export const inject = ['llm', 'sessions', 'sessionData', 'sessionPersistence', 'systemPrompt', 'tools', 'agents'];

export function apply(ctx: Context): void {
  ctx.agents.registerLoop(async (agent, input) => {
    await runTurn(ctx, agent.session, input);
  });
}
```

## 5. 包结构建议

按「角色独立演进才拆包」的原则（事实），推荐：

```
packages/
  core/agent-loop/            bundle：循环装配与 turn/step 调度
  core/agent/                 core：agents 服务、句柄、事件契约（扩展方的稳定依赖）
  core/session/               core：sessions 服务（仅追加、事件流）
  core/session-data/          seam 定义：SessionDataService（open/fork/fold）
  session/session-persistence-jsonl/   seam 提供方：JSONL 落盘
  core/system-prompt/         core：提示词段与工具 schema 收集
  core/tools/                 core：工具注册表 + execute 批次管线
  llm/llm/                    seam 定义：LlmService.stream
  llm/llm-deepseek/           seam 提供方：DeepSeek
  llm/llm-replay/             seam 提供方：录制回放（测试用，关键！）
  interaction/user-approval/  seam 定义：approval/request waterfall
  compaction/compaction-basic/包：tokenMeter + toolResultPruner + 摘要压缩
```

要点：

1. **Definition 包拥有 Request/Result 类型**；Provider 与 Consumer 只依赖它。
2. **`llm-replay` 是必备提供方**：没有录制回放，agent loop 的测试只能靠真实网络，既慢又不稳定。
3. **`agent`（core）是扩展的稳定面**：工具、子代理、钩子等扩展依赖 `dsh-agent` 的事件与服务，不依赖 `agent-loop`。
4. Loop 启动时必须 `inject` 全部必需服务；服务消失（提供方卸载）时框架会自动 dispose 依赖方，重新出现会自动重载——循环不需要自己写重连逻辑（事实）。

## 6. 在本仓库 Harness 上的最小落地路径

### 6.1 现状对照

| 参考架构 | 本仓库现状 | 差距 |
| --- | --- | --- |
| `ctx.llm` seam | `src/llm/deepseek.ts` 提供 `deepseek` 服务；`llm_call` 执行器 | 只有一次性的 `complete()`，**无流式**；没有 `llm` 定义包的抽象层 |
| `ctx.tools` core | `src/executor/registry.ts` 的 `executorRegistry` | Executor 是「工作流节点类型」，不是「给模型看的工具」；缺 schema、缺批次执行管线 |
| `ctx.approval` seam | 无 | 完全没有审批 |
| `ctx.sessions` / `sessionData` / `sessionPersistence` | 无 | 没有会话与事件日志；只有 workflow 运行结果 |
| `ctx.systemPrompt` | 无 | 每节点 prompt 直接写在 workflow 定义里 |
| `ctx.agents` / `ctx.subagents` | `src/agent/deepagents.ts`（进程内编排） | 不是可恢复句柄，没有会话归属 |
| `agentLoop` bundle | `src/workflow/engine.ts` 是 DAG 调度 | 循环本体还没实现 |
| 内核语义 | `effect` / `provide` / `get` / `inject` / `isolate` | 已具备，可直接承载上述服务 |

### 6.2 落地顺序（建议）

1. **`sessions` + `sessionData`**：先做事件日志和 `fold()`，用内存实现 + JSONL 落盘各一份，验证「重启后从日志恢复 turn 状态」。
2. **`llm` 抽象层**：给 `deepseek` 加 `stream()`（`@langchain/openai` 支持流式），并补一个 `llm-replay` 供测试。
3. **`tools` 注册表**：复用 `executorRegistry` 的注册/注销语义，但加上「面向模型的 schema」和 `execute(calls)` 批次管线。
4. **`systemPrompt` 收集器**：把当前 workflow 节点里的 `system`/`prompt` 拆成可注册的提示词段。
5. **`approval` seam**：先做「无回答方 → unavailable」的最小语义，工具管线里挂上钩子。
6. **`agent-loop` 插件**：按 §3 的状态机实现；先跑通「纯文本」和「单工具调用」两条路径。
7. **压缩与裁剪**：`tokenMeter` 先做计数，`compaction` 暂缓；等日志与回放稳定后再上。

### 6.3 测试矩阵

| 用例 | 断言 |
| --- | --- |
| 纯文本 turn | 事件序列为 `turn/start → step/start → delta* → turn/end` |
| 单次工具调用 | 产出 `tool/result` 且下一步请求里包含工具结果 |
| 工具失败回填 | 循环不中断，错误作为 `tool_result` 进入下一 step |
| 审批被拒 | 模型收到拒绝结果，可改道；不出现未审批的执行 |
| 审批无回答方 | `approval/request` 返回 `unavailable`，调用不执行 |
| 取消 | `AbortSignal` 触发后立刻 `turn/end`，无悬挂流 |
| 恢复 | 杀掉进程后从 JSONL 重放，与未中断运行结果一致 |
| Provider 热替换 | 卸载 `llm-deepseek` → loop 自动 dispose；装载 `llm-replay` → 自动重载并继续 |
| 回放 | 同一事件日志重放，`fold()` 状态逐字节一致 |

## 7. 反模式清单

| 不要 | 要 |
| --- | --- |
| 在 loop 里 `import` 具体 LLM SDK | 只注入 `llm` 服务 |
| 用可变内存对象累积对话 | 每步从事件日志 `fold()`，必要时走 checkpoint |
| 把工具调用写成 try/catch 里直接执行 | 走 `tools.execute()` 管线（策略、审批、分发） |
| 审批默认放行 | 无回答方返回 `unavailable` 并失败 |
| 压缩时删改历史消息 | 追加一条可回放替换/摘要记录 |
| 把扩展 hooks 挂到 `agent-loop` 包上 | 扩展依赖 `dsh-agent` 的事件与服务 |
| 为每个小工具都拆 Definition/Provider/Consumer 三包 | 只在角色独立演进时拆 |
| 用真实 LLM 做循环单测 | 用 `llm-replay` 回放提供方 |

## 8. 参考

- [能力 Seams 与核心服务](https://deepseek-harness.github.io/deepseek-harness/reference/capability-seams) —— 全部服务名、角色与职责的事实来源
- [能力的三种角色设计](https://deepseek-harness.github.io/deepseek-harness/develop/practice/) —— seam 三角色与设计要点
- [服务与依赖](https://deepseek-harness.github.io/deepseek-harness/develop/framework/service) —— 服务声明、必需/可选依赖、依赖消失时自动 dispose 与重载
- [第一个插件](https://deepseek-harness.github.io/deepseek-harness/develop/basic/) —— 插件形态与自动清理
- 本仓库：[architecture.md](architecture.md)（内核语义）· [usage.md](usage.md)（使用说明）
