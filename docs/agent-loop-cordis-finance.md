# Agent Loop 实现：通用模型层、Cordis 落地与金融数据正确性

> 上一篇 [agent-loop.md](agent-loop.md) 回答的是「Agent Loop 应该消费哪些服务、守哪些不变量」。
> 这一篇回答两个更具体的问题：
> 1. **通用模型层怎么做**，以及**在 Cordis 上真正写一个 agent loop 要写哪些代码**；
> 2. **金融数据场景**，DeepSeek Harness 到底保证了什么、没保证什么、还要补什么。
>
> 引用来源：[能力 Seams](https://deepseek-harness.github.io/deepseek-harness/reference/capability-seams)、[事件系统](https://deepseek-harness.github.io/deepseek-harness/develop/framework/events)、[子系统·core](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/core)、[子系统·tools](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/tools)、[子系统·session](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/session)。

---

# Part A · 通用模型层：只统一边界，不统一实现

## A1 通用模型到底在统一什么

「通用模型」不是「支持所有厂商」，而是**把模型调用收敛成六个稳定的契约**，适配器负责把它们翻译成具体厂商协议。参考文档里的 `packages/llm` 正好声明了这六类词汇：

| 契约 | 内容 | 为什么要统一 |
| --- | --- | --- |
| **消息模型** | `Message`、`ContentBlock` | 文本、图片、工具调用、工具结果、思考内容都用同一种块表达；上层只认这一套 |
| **流式协议** | `StreamChunk`（判别联合） | 循环只消费「增量 / 工具调用 / 结束原因」，不碰 SSE、不碰厂商字段 |
| **结束原因** | `FinishReason` | `stop` / `tool_calls` / `length` / 失败……循环靠它决定下一步 |
| **用量** | `usage`（随 `assistant/message` 持久化） | 计费与上下文压力都从这里算，失败尝试也要留用量 |
| **请求信封** | `EpochHeader`（config + tools + adapterDefaults） | 让「这一次请求到底用了什么模型、什么参数、什么工具」成为可持久化的证据 |
| **模型选择** | `ModelSelection { provider, model, reasoningEffort? }` | 把「换模型」变成一次数据变更，而不是改代码 |

关键设计点：

1. **适配器私有状态不进入通用模型。** `assistant/message` 可以携带「提供方/模型 + 可选的适配器私有回放状态；嵌入式 stream 是证据而非第二条消息」。通用层只管存放，不理解。
2. **`request/header` 必须是规范形式**：禁止 `system` 字段，必须省略空的 `tools: []` 与 `adapterDefaults: {}`；非规范 header 在 seed、append、持久化读取处都会被拒绝。**规范形式 = 可比较的指纹**，这是「两次请求是否等价」能被程序判断的前提。
3. **工具 schema 对模型只做白名单投影。** `projectToolSchema()` 只保留 `name` / `description` / `parameters`，`execute`、`render`、`timeoutMs` 等字段绝不泄漏到模型请求。
4. **参数校验与输出校验是运行时强约束。** 参数不匹配 → `ToolArgsError (INVALID_ARGS)`；函数体或后置策略产出非法值 → `ToolOutputError (INVALID_TOOL_OUTPUT)`。`output.schema` 是必填的，`render(args, value)` 由**校验后的值**产出内容。
5. **路由与能力校验归上层。** `model.select()` 的模型可用性与能力校验由调用方负责；`reasoningEffort` 由确切模型解析校验，`maxTokens` 必须是正安全整数。
6. **失败不是异常，是一种事件。** 失败尝试记录为 `assistant/attempt`（保留嵌入式 stream），**不虚构可见历史**；重试决策走 `agent/request-error` waterfall。

一个最小心智模型：

```
循环看到的：   ModelSelection + Message[] + ToolSchema[]  →  StreamChunk*  →  FinishReason
适配器负责：   把上面翻译成某厂商的 HTTP / SSE / 工具调用格式，并把私有回放态塞回 assistant/message
```

## A2 写 Loop 之前，先把 Cordis 的 8 件事记住

来自 Cordis 文档（[第一个插件](https://deepseek-harness.github.io/deepseek-harness/develop/basic/)、[服务与依赖](https://deepseek-harness.github.io/deepseek-harness/develop/framework/service)、[事件系统](https://deepseek-harness.github.io/deepseek-harness/develop/framework/events)）：

| 机制 | 写法 | 对 Loop 的意义 |
| --- | --- | --- |
| 插件 | `export function apply(ctx)`；或对象；或 `class X extends Service` | Loop 是一个插件；服务型插件用 `Service` 类 |
| 提供服务 | `class MySvc extends Service { constructor(ctx) { super(ctx, 'mySvc') } }`，再 `ctx.plugin(MySvc)` | 对外暴露 `agentLoop` 等服务 |
| 必需依赖 | `export const inject = ['llm', 'sessions', ...]` | 依赖没就绪就不执行 `apply`；**服务消失自动 dispose，重新出现自动重载**，不用自己写重连 |
| 可选依赖 | 不写 `inject`，用 `ctx.get('metrics')` 在使用点查询 | 没有审批/埋点也要能跑 |
| 清理 | `ctx.effect(() => { ...; return () => cleanup })`；`ctx.on` 注册的监听器卸载时自动移除 | 定时器、订阅、进程内注册都走 effect |
| 事件四模式 | `ctx.emit`（广播）/ `ctx.bail`（短路）/ `ctx.serial`（顺序 await）/ `ctx.waterfall`（流水线，**必须 `next()`**） | 钩子点几乎全是 waterfall：`agent/pre-step`、`agent/request-error`、`tools/pre-execute` 等 |
| 类型合并 | `declare module '@deepseek-ai/cordis' { interface Context { ... } interface Events { ... } }` | 让 `ctx.agentLoop`、`ctx.on('agent/pre-step', ...)` 有类型 |
| 服务隔离 | `cordis.yml` 的分组 `isolate: { ... }` | 同一服务多实例：比如不同 Agent 组用不同 `llm` 提供方/不同超时 |

**一个容易踩的坑**：`turn/*`、`step/*`、`tool/call`、`tool/result`、`compaction/*` **是持久化的会话事件类型，不是同名的 Cordis 事件**。要观察它们，监听 `session/event` 并检查 `event.type`；Cordis 事件是 `agent/pre-step`、`tools/result` 这种 `namespace/action` 形态。

## A3 在 Cordis 上实现一个 agent loop：包怎么摆、类怎么写

### 包边界

```
packages/
  llm/llm/                     定义：Message / ContentBlock / StreamChunk / FinishReason / LlmService
  llm/llm-<vendor>/            提供方：把上面翻译成厂商协议
  llm/llm-replay/              提供方：录制回放（测试与审计的关键）
  core/session/                定义：SessionEvent、Session、sessions 服务
  core/agent/                 定义：Agent、AgentOptions、agent 事件契约（扩展只依赖这里）
  core/system-prompt/         定义：提示词段收集
  core/tools/                 定义：ToolDefinition、tools 注册表与批次管线
  interaction/user-approval/  定义：approval/request waterfall
  core/agent-loop/            唯一的具体实现：只做调度
  bundle/base/                装配
```

判断要不要拆包的规则（原文）：**只有当角色需要独立演进时才拆三包；简单的工具插件不要预防性拆分。**

### 服务骨架

```ts
// packages/core/agent-loop/src/index.ts
import { Service, type Context } from '@deepseek-ai/cordis';

export const name = 'agent-loop';
export const inject = [
  'llm',
  'sessions',
  'sessionData',
  'sessionPersistence',
  'systemPrompt',
  'tools',
  'agents',
] as const;

class AgentLoop extends Service {
  constructor(ctx: Context) {
    super(ctx, 'agentLoop');
  }

  /** 文档中唯一的公开创建方法：在调用方提供的 id 下同时建 agent 与 session，并由调用方 fiber 拥有。 */
  async create(
    id: SessionId,
    options: AgentOptions = {},
    meta: Pick<SessionHeader, 'cwd'> = {},
  ): Promise<Agent> {
    return this.ctx.agents.create({ id, meta, agentOptions: options, factory: 'agent-loop' });
  }
}

export function apply(ctx: Context): void {
  ctx.plugin(AgentLoop);
  // 向 ctx.agents 注册创建工厂；扩展依赖的是 agent 的契约，不是这个包。
  const loop = ctx.get('agentLoop');
  ctx.effect(() => ctx.agents.setFactory(createLoopFactory(loop)));
}
```

> 说明：`ctx.agents.setFactory`、`ctx.agents.create` 等签名取自 core 子系统文档；`createLoopFactory` 这里只是示意，核心是「工厂通过 effect 注册，卸载时自动撤销」。

### driver 主循环（按文档语义重画）

```ts
async function drive(ctx: Context, agent: Agent): Promise<void> {
  // 1) 认领一条排队的提示词；running 从可取消的 pre-step 开始
  const claimed = await claimInbox(agent);
  if (!claimed) return;

  // 2) 在会话日志上开启轮次
  await agent.session.append('turn/start', { turn: claimed.turn });

  // 3) 请求推导前唯一的 waterfall 钩子链：可以 reject，或替换进入步骤的消息
  const decided = await ctx.waterfall('agent/pre-step', {
    messages: claimed.messages,
    turn: claimed.turn,
    step: claimed.step,
    signal: claimed.signal,
    modelSelection: claimed.modelSelection,
  }, async () => ({ kind: 'enter', messages: claimed.messages }));
  if (decided.kind === 'reject') {
    await agent.session.append('turn/end', { turn: claimed.turn, reason: { kind: 'completed' } });
    return;
  }

  try {
    // 4) 每步：从日志派生历史，收集提示词，捕获本步的工具集合
    const toolStep = ctx.tools.getAll(agent);            // 步骤内工具集合固定，注销变更以 UNKNOWN_TOOL 失败
    const request = await ctx.systemPrompt.build(agent, toolStep);

    // 5) 流式请求；增量是瞬时的，提交前先写 assistant/message，再发 end 帧
    await agent.session.append('step/start', { turn: claimed.turn, step: claimed.step });
    for await (const chunk of ctx.llm.stream(agent, request)) { /* 帧发布走 agent/assistant-stream */ }
    await agent.session.append('step/end', { turn: claimed.turn, step: claimed.step });

    // 6) 工具调用：整批交给 tools.execute，策略/审批/超时都在管线里
    if (pendingToolCalls.length > 0) {
      const batch = await ctx.tools.execute({
        calls: pendingToolCalls,
        signal: claimed.signal,
        maxParallelToolCalls: undefined,
        agent,
        toolStep,
        log: { turn: claimed.turn, step: claimed.step },
      });
      if (batch.concluded) { /* 工具通过 concludeTurn() 要求结束本轮 */ }
      // additionalContexts 在 tool/result 之后才进入下一请求
    }

    // 7) 步骤边界：steering 在下一个边界被消费；turn/stopping 是 serial 钩子
    await ctx.serial('agent/turn-stopping', agent);
    // 8) 模型无待响应、无存活工具调用、无新 steering 时关闭轮次
    await agent.session.append('turn/end', { turn: claimed.turn, reason: { kind: 'completed' } });
  } catch (error) {
    // 失败：agent/request-error waterfall 决定是否 retry；默认失败是终态
    const action = await ctx.waterfall('agent/request-error', { agent, error }, async () => undefined);
    if (action?.kind !== 'retry') throw error;
  }
}
```

几个必须对齐文档的细节：

- driver 运行在 `ctx.agents.withInitiator(agent, ...)` 里；**发起者只是同进程因果归属，不是授权**，跨 worker/进程/传输时身份必须显式校验。
- `agent.status` 只有 `idle` / `running`；`running` 覆盖整个驱动排空区间，**不能用来判断某一轮是否打开**。判断轮次位置用 `TurnBoundaryProjection`（`openTurnStartSeq`、`lastStepStartSeq`、`lastBoundary`、`lastTurn`），且无需存活 Agent。
- 轮次边界**不 await flush**；耐久检查点由 `session-checkpoint-policy` 拥有，需要持久性屏障的生产方显式 `await ctx.sessions.flush(session)`。
- `agent/created` 是 **serial**：监听器全部 await 完，创建才 resolve；任一监听器抛错会**使创建失败并跳过后续监听器**。监听器里不能 await `agent.whenIdle()`。
- `agent/pre-step` 是请求推导前**唯一**的 waterfall 监听器链；`agent/request-error` 不带 `next()` 返回 retry 表示自己接管恢复。
- 取消：`agent.cancel(cause, { keepInbox })`，首次原因胜出；持久化的 `turn/end` 记录 `{ kind: 'aborted', reason }`。

### 实现顺序（建议）

1. 先写 `llm` 定义 + 一个 `llm-replay` 提供方 + 一个真实提供方；没有回放提供方，后面每个测试都要打真实网络。
2. 写 `session` 的事件追加与 `deriveMessages()`；先只支持 5 种 surface 事件，把「历史从日志派生」跑通。
3. 写 `system-prompt` 收集器与 `tools` 注册表（先不做并行，串行执行）。
4. 写 `agent-loop`：只有「纯文本」路径；再补「单工具调用」。
5. 加 `agent/pre-step`、`tools/pre-execute` 两个 waterfall。
6. 加持久化 + 崩溃恢复（只关闭尾部开放轮次）与 `session/flush` 检查点。
7. 最后才加压缩（`compaction/*` 用 surface replace，必须带 `sourceEventSeqs`）与子代理。

---

# Part B · 金融数据：Harness 保证什么，你必须自己保证什么

## B1 先给结论

**DeepSeek Harness 保证的是「过程可核对、可回放、可控」，不保证「模型说的数字是对的」。**

它是通用 agent harness，不知道什么是「市值」「复权」「T+1」。它能提供的是一个**不可篡改的账本**（仅追加日志）和一套**受控的执行管线**（schema 校验、审批、守卫、回放）。数字真不真，取决于你挂进这层账本的工具和数据源。

这个区分很重要：把「过程可核对」误当成「数据正确」，比没有日志更危险——因为它给了你虚假的信心。

## B2 机制 → 它到底保证什么

| Harness 机制（文档事实） | 保证 | 不保证 |
| --- | --- | --- |
| **Session 是仅追加日志，LLM 历史由 `deriveMessages()` 派生** | 模型看到的每条事实都能在日志里找到；不存在「另一份悄悄被改过的历史」 | 日志里的事实本身是真还是假 |
| **日志数据必须是无损 JSON**（`append` 校验，拒绝 `BigInt`、非有限数、`Date`、`Map` 等） | 回放不会因序列化失真；脏数据写不进去 | 数值精度够不够（`number` 是双精度，见 B3） |
| **`assistant/message` 内嵌 stream，`request/header` 记录这次请求的 config/tools** | 能证明「这句话是哪个模型、哪组工具、什么参数下生成的」 | 模型没读错、没算错 |
| **失败尝试记为 `assistant/attempt`，不虚构可见历史** | 失败重试不会伪造一条「看起来像是模型说的」消息 | 失败原因在业务上是否合理 |
| **工具输出有强 schema：参数 `INVALID_ARGS`、输出 `INVALID_TOOL_OUTPUT`，成功后快照、校验、冻结再渲染** | 模型拿到的是**已校验的结构化值**；`render` 是确定函数，回放同一张卡片 | schema 写对了没有；取数接口本身对不对 |
| **`tools/pre-execute` 的 `allow / deny / ask / cancel`；`ask` 只有 `allowed-once` 才执行，无审批通道即拒绝** | 高风险调用必须经过显式同意；**参数不可改写**，历史、审计、UI、执行四处一致 | 用户点「同意」之前是否看懂了风险 |
| **`ToolGuard` 单调（只能缩减权限，不返回 allow）** | 监听器顺序无法撤销拒绝；后加的 hook 不能「开后门」 | — |
| **`tools/post-execute` 可 `accept / block / 替换`** | 可在结果送回模型前再做一次否决或修订 | 你的校验规则对不对 |
| **压缩用 surface `replace` 且必须带 `sourceEventSeqs`；`toolResultPruner` 是「可回放的单节点表层替换」** | 上下文裁剪是**可追溯、可回放的改写**，不是静默删历史 | 被压缩掉的细节是否应该在金融场景保留 |
| **JSONL 持久化、`session/flush` 检查点、崩溃恢复只关闭尾部开放轮次** | 崩溃不产生半条伪造消息 | 磁盘之外的账有没有对上 |
| **`llm-replay` 提供方** | LLM 输出可回放，让「同一输入 → 同一结论」变成可测试的命题 | 模型当初的选择正确 |
| **`approval` waterfall 无回答方 → `unavailable`** | 无人值守时审批**失败关闭**，不会默认放行 | — |

一句话：**Harness 把「谁说的、基于什么说的、经过了谁的同意」钉死在日志里；「说的对不对」仍然是一个业务问题。**

## B3 金融数据特有的六类错误，Harness 默认不管

| 错误类别 | 典型表现 | Harness 默认行为 | 你要加的防线 |
| --- | --- | --- | --- |
| **来源错 / 过期** | 用昨收当日价、停牌股有「最新价」 | 只要工具返回了，它就当真 | 工具输出必带 `source`、`asOf`、`freshness`；过期直接 `block` |
| **时点错（look-ahead）** | 用 2025 年报解释 2024 年估值 | 不懂「披露日」 | **point-in-time** 数据层：查询参数强制带 `asOfDate`，只返回当时可得数据 |
| **数值精度 / 单位 / 币种** | 万元与亿元混算；浮点误差；港币当人民币 | JSON 无损即可，它是纯值 | 数值用**字符串十进制**或缩放整数；单位与币种作为 schema 必填字段；不做 `number` 运算 |
| **口径错** | 复权/不复权混用；合计 ≠ 分项之和 | 不校验业务恒等式 | `post-execute` 做**校验闸门**：交叉合计、区间、单位一致、同比口径一致 |
| **模型编造** | 模型凭记忆写了一个 ROE | 日志忠实记录了这句编造 | 系统提示 + 工具结果带 `citation`（`toolCallId` + 字段）；无引用的数字一律 `block` |
| **越权执行** | 分析任务里下了单 | 写类工具只要注册就能被调 | 读/写工具分离；写类工具 `ask` + 单调 `ToolGuard`；无审批通道时自然失败 |

## B4 落地设计：把金融市场当成一组 seam 接进来

```
marketData (seam 定义)  ←  provider: tushare / akshare / wind / fixture
        ▲
        │ inject
   tool-market-data (consumer)  →  get_quote / get_financials / get_announcements
   calc (core, 纯函数)          →  compute_metrics（估值、ROE、同比…）
   compliance (core/guard)      →  单位一致、合计校验、时效、引用完整性
```

### 1) 工具输出 schema：把「证据」写进契约

```ts
interface QuoteRow {
  readonly symbol: string;          // 品牌化 InstrumentId
  readonly tradeDate: string;       // YYYY-MM-DD，交易所日历
  readonly close: string;           // 十进制字符串，禁用 number
  readonly currency: 'CNY' | 'HKD' | 'USD';
  readonly unit: 'yuan' | 'wan' | 'yi';
  readonly source: 'tushare' | 'akshare' | 'wind' | 'fixture';
  readonly asOf: string;            // 数据可得时间（ISO 8601）
  readonly adjusted: 'none' | 'qfq' | 'hfq';
}

interface QuoteResult {
  readonly rows: readonly QuoteRow[];
  readonly citations: readonly { readonly toolCallId: string; readonly field: string }[];
  readonly caveats: readonly string[];
}
```

### 2) 校验闸门：用 `tools/post-execute` 把坏结果拦在模型之前

```ts
export const inject = ['tools'];

export function apply(ctx: Context): void {
  ctx.on('tools/post-execute', async (exec, result, next) => {
    if (exec.name !== 'get_financials') return next();

    const denied = validateFinancials(exec.arguments, result);
    if (denied) {
      // block 会把结果变成带纠正反馈的 isError，模型可以据此改参数重试
      return { kind: 'block', feedback: [{ type: 'text', text: denied }] };
    }
    return next();
  });
}
```

`validateFinancials` 至少检查四件事：**单位/币种在行内一致**；**合计 = 分项之和**（容差内）；**`asOf` 不晚于查询时点**；**每条数值都带 `citation`**。

### 3) 写操作：`ask` + 单调守卫

```ts
// 交易类工具必须走审批；无审批回答方时 ask 自动失败（unavailable）
ctx.on('tools/pre-execute', async (exec, next) => {
  if (exec.name === 'place_order') {
    return { kind: 'ask', reason: `下单：${exec.arguments.symbol} ${exec.arguments.quantity} 股` };
  }
  return next();
});

// 守卫只能拒绝，不能放行；后注册的插件无法撤销前面的拒绝
ctx.tools.guard((exec) => {
  if (exec.name === 'place_order' && !isTradingHours(exec.arguments)) return '非交易时段';
  return undefined;
});
```

### 4) 分析任务只给只读工具

财务分析、投研问答这类会话，把写类工具**不注册**比注册后再拦更可靠：`ctx.tools.restrict({ allow: [...] })` 或用独立的工具集装配。`tools/change` 会通知注册变化；注意**每个模型步骤开始前捕获的 `ToolStep` 决定本步可用的工具**，步骤中途替换工具会以 `UNKNOWN_TOOL` 失败，这正好保护了「一次分析中途权限没变」。

### 5) 引用与结论的绑定

- 系统提示写死一条：**任何数字必须来自工具结果，并附带来源**。
- 工具结果里给每行一个稳定引用（`toolCallId` + 行号/字段），模型在回答里引用它。
- 交付前用一条 `serial` 钩子做**引用完整性检查**：回答里的每个数字 ID 都能在本次会话的 `tool/result` 里找到；否则要求模型重答。
- 需要「重算一遍」时，用一个**独立的校验 Agent**（`ctx.subagents` 派发）只拿到原始行重新 `compute_metrics`，与主 Agent 的结论对账。

## B5 正确性验收：把「感觉对」变成测试

| 测试 | 断言 |
| --- | --- |
| **金标数值** | 固定 fixture → `compute_metrics` 的十进制字符串与手工值逐位相等 |
| **单位/币种冲突** | 混入 `wan` 行 → `post-execute` 返回 `block`，模型收到纠错反馈 |
| **过期数据** | `asOf` 早于要求时点 → 拒绝；不会出现在下一请求 |
| **时点泄漏** | 查询 2024-06-30 基本面，返回 2025 年报 → 校验拒绝 |
| **编造数字** | 回答含无 `citation` 的数字 → 引用完整性检查失败 |
| **回放一致** | `llm-replay` 重放同一会话 → 最终答案逐字节相同 |
| **崩溃恢复** | 在工具执行中 kill 进程 → 重启后只关闭开放轮次，无伪造 `assistant/message` |
| **越权** | 无审批通道下调 `place_order` → `APPROVAL_UNAVAILABLE`，无执行 |
| **审计导出** | 会话 JSONL 可独立重建：每个结论都能定位到 `request/header` 与 `tool/result` |

## B6 一个可以拿去用的检查清单

在把金融数据接进 Harness 之前，逐条问：

- [ ] 每个数字是否**必然**来自一次 `tool/result`，而不是模型记忆？
- [ ] 每个工具结果是否带 `source` / `asOf` / `currency` / `unit` / `adjusted`？
- [ ] 数值是否用十进制字符串或整数，**不出现 `number` 运算**？
- [ ] 是否在 `post-execute` 做了单位一致、交叉合计、时效检查？
- [ ] 写操作是否全部 `ask` + 单调 `ToolGuard`，且无人值守时失败关闭？
- [ ] 分析会话是否**根本不注册**写类工具？
- [ ] 回答里的数字是否能回溯到 `toolCallId`？
- [ ] 是否用 `llm-replay` + 固定 fixture 做了回放测试？
- [ ] 交付用户前是否显式 `session/flush`，让审计留痕落盘？
- [ ] 是否有独立的校验 Agent 做第二道重算？

---

## 参考

- [能力 Seams 与核心服务](https://deepseek-harness.github.io/deepseek-harness/reference/capability-seams)
- [Cordis 事件系统](https://deepseek-harness.github.io/deepseek-harness/develop/framework/events)
- [服务与依赖](https://deepseek-harness.github.io/deepseek-harness/develop/framework/service)
- [核心子系统（agent/agent-loop 契约）](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/core)
- [工具子系统](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/tools)
- [会话子系统](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/session)
- 本仓库：[agent-loop.md](agent-loop.md) · [architecture.md](architecture.md)
