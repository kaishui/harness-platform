# Harness Platform 架构文档

> 版本：0.1.0 · 对应提交 `main` 分支实现 · 技术栈：TypeScript ESM（Node >= 22）+ 原生 `http` + Vite/React

## 1. 设计目标与原则

| 原则 | 含义 |
| --- | --- |
| **一切皆插件** | 内核只做四件事：插件加载/卸载、可逆副作用、服务注册与依赖注入、作用域隔离。Executor、Workflow 引擎、甚至后端服务都通过插件装配。 |
| **可逆副作用** | 一切注册都返回 disposer 并进入所属作用域的效果栈；卸载或回滚时**逆序**执行，不留悬挂引用。 |
| **零框架依赖** | 仅使用 Node 标准库与 TypeScript，未引入 Cordis / `@deepseek-ai/cordis` 或任何第三方 DI/插件框架。 |
| **扩展不改内核** | 新增节点类型 = 新增一个 Executor 插件；新增执行能力 = 新增插件；内核代码零改动。 |
| **契约先行** | 每个 backend 接口都有独立 `.http` 契约文件（正常 + 异常 case），由 `pnpm check:http` 在 CI 中校验。 |

非目标（当前版本）：多租户、持久化存储、远程插件市场、细粒度鉴权（`.http` 里保留 `Authorization` 头与失败用例约定，未在最小版本中实现鉴权中间件）。

## 2. 总体架构

```mermaid
flowchart TB
  subgraph UI["前端 web/ (Vite + React)"]
    A1[Executor 列表]
    A2[Workflow 编辑器]
    A3[运行结果视图]
  end

  subgraph BE["Backend src/backend (Node 原生 http)"]
    R1["GET /v1/executors"]
    R2["POST /v1/workflows/run"]
    R3["GET /v1/workflows/:id"]
    ST[静态托管 web/dist]
  end

  subgraph CORE["内核 src/kernel（不知道 Executor / Workflow）"]
    CTX[Context<br/>effect / provide / get / inject / isolate]
    HOST[PluginHost / Fiber<br/>依赖就绪 apply · 依赖消失回滚 · 恢复重跑]
  end

  subgraph PLUGINS["插件（全部通过 ctx.effect 注册，可热插拔）"]
    REG[executor-registry<br/>服务: executorRegistry]
    WF[workflow-engine<br/>服务: workflow · inject executorRegistry]
    E1[executor-http → http_request]
    E2[executor-llm → llm_call]
    E3[executor-shell → shell]
    LLM[llm-mock<br/>服务: llm]
  end

  UI -->|HTTP /v1| BE
  ST --> UI
  BE -->|host.context.tryGet| REG
  BE -->|host.context.tryGet| WF
  E1 --> REG
  E2 --> REG
  E3 --> REG
  E2 -.可选注入.-> LLM
  WF -->|按 node.type 查找| REG
  REG --> CTX
  WF --> CTX
  E1 --> CTX
  E2 --> CTX
  E3 --> CTX
  LLM --> CTX
  HOST --> CTX
```

### 2.1 分层职责

| 层 | 目录 | 职责 | 依赖方向 |
| --- | --- | --- | --- |
| 内核 | `src/kernel/` | Context 作用域、Fiber 生命周期、服务注入 | 不依赖任何上层 |
| 执行器抽象 | `src/executor/` | `Executor`/`FailureContract` 契约 + `ExecutorRegistry` 插件 | → 内核 |
| 执行器实现 | `src/executors/` | `http_request`、`llm_call`、`shell`，各自独立插件 | → 内核、执行器抽象 |
| 编排 | `src/workflow/` | `WorkflowEngine` 插件、DAG 调度、失败契约执行 | → 内核、执行器抽象 |
| 后端 | `src/backend/` | 路由表、统一错误体、静态托管、默认插件装配 | → 内核、执行器抽象、编排 |
| 前端 | `web/` | Executor 展示、Workflow 编辑与运行、结果可视化 | → HTTP API |

## 3. 内核

### 3.1 数据结构

```ts
// src/kernel/types.ts
export interface Context {
  readonly name: string;
  effect(fn: () => Disposer): Disposer;
  provide<V>(name: ServiceName, service: V): Disposer;
  get<V = unknown>(name: ServiceName): V;
  tryGet<V = unknown>(name: ServiceName): V | undefined;
  inject(names: readonly string[], callback: InjectCallback): Disposer;
  isolate(name?: string): Context;
  reset(): void;
  dispose(): void;
}

export interface Plugin {
  readonly name: string;
  readonly inject?: readonly string[];
  apply(ctx: Context): void | Disposer | Promise<void | Disposer>;
}
```

`ContextImpl` 内部每个作用域是一个 `ScopeNode`：

- `services: Map<name, unknown>`：本作用域声明的服务；
- `consumers: Set<ConsumerRecord>`：`inject` 的激活记录；
- `children: Set<ContextImpl>`：子作用域；
- `effects: EffectEntry[]`：本作用域的效果栈（`provide`、`inject`、显式 `effect` 共用）。

### 3.2 Effect 栈：可逆副作用

```mermaid
sequenceDiagram
  participant P as 插件/调用方
  participant C as ContextImpl
  participant S as effects 栈
  P->>C: effect(fn)
  C->>C: 执行 fn() 得到 disposer
  C->>S: push({ fn: disposer })
  Note over C,S: 先执行、后入栈：<br/>fn 内部再注册的内容位于本条目之下
  P->>C: reset()
  loop 从栈顶弹出
    C->>S: pop()
    S-->>C: entry.fn()
  end
```

关键点：`effect(fn)` **先执行 `fn` 再入栈**。因此 `ctx.effect(() => ctx.provide(...))` 的内层 `provide` 条目先入栈、外层条目后入栈；回滚时内层先撤销，外层 disposer 随后执行，顺序严格反转。手动调用返回的 disposer 会先把自己从栈中摘除，避免重复执行。

### 3.3 服务查找与作用域隔离

- `get/tryGet`：**本作用域优先**，再沿 `parent` 向上查找，最近持有该服务的 scope 生效；`detached` 作用域（插件 Fiber 使用）不向上继承。
- `isolate(name?)`：创建一个子作用域。子作用域 `provide` 同名服务时**遮蔽**父作用域，但不会修改父作用域；子作用域释放不影响父作用域，父作用域仍能看到自己的值。子作用域在未遮蔽时仍可读取父作用域服务。
- 任何服务新增/移除都会触发树内所有 `inject` 消费者重新评估。

### 3.4 inject：激活 / 停用 / 重新激活

```mermaid
stateDiagram-v2
  [*] --> 未激活
  未激活 --> 激活中: 依赖全部可见
  激活中 --> 已激活: 同步返回（或 Promise resolve）
  激活中 --> 未激活: 回调执行期间依赖消失
  已激活 --> 未激活: 任一依赖消失 / 作用域 reset
  已激活 --> 已激活: 无关服务变化（幂等跳过）
  未激活 --> 激活中: 依赖恢复
  已激活 --> 已停用: reset / dispose
  未激活 --> 已停用: reset / dispose
```

- 每次激活带一个 `generation` 令牌；若回调异步执行期间发生停用或作用域释放，迟到的 disposer 会被立即调用丢弃。
- 回调返回的 disposer 被保存；停用时调用并清空，之后依赖恢复会重新调用回调。

### 3.5 PluginHost / Fiber 生命周期

```mermaid
sequenceDiagram
  participant U as 调用方
  participant H as PluginHost
  participant F as Fiber(provider)
  participant G as Fiber(consumer, inject:[svc])
  U->>H: load(provider)
  H->>F: 创建 detached scope，apply(ctx)
  F->>H: ctx.provide('svc', value) 发布到 host
  U->>H: load(consumer)
  H->>G: 依赖可用，apply(ctx)
  G->>G: ctx.inject(['svc'], cb) → 激活
  U->>H: unload(provider)
  H->>F: scope.dispose() 逆序回滚
  H->>H: 移除 published['svc']
  H->>G: evaluate()：依赖缺失 → 回滚 G 的 scope，状态 pending
  U->>H: load(provider)（重新加载）
  H->>F: apply(ctx) 再次发布 'svc'
  H->>G: evaluate()：依赖恢复 → 重新 apply，重新激活
```

- 插件 `ctx.provide` 同时写入 Fiber 的私有 scope 与宿主的 `published` 表，并镜像到 `host.context`，供其它插件与 backend 读取。
- `unload(name)` 顺序：标记 `disposed` → `scope.dispose()` → 移除其发布的服务 → `evaluate()` 级联回滚/重评估所有依赖方。
- `evaluate()` 多轮扫描至无变化，保证「一个插件 `apply` 发布的服务可在同一次评估中解除其它插件的阻塞」。
- `apply` 内抛错：回滚其作用域与发布项，状态回到 `pending`，不污染其它插件。

## 4. Executor 体系

### 4.1 契约（`src/executor/types.ts`）

```ts
export interface FailureContract {
  readonly retryable: boolean;   // 是否允许重试
  readonly maxRetries: number;   // 首次失败后的最大重试次数
  readonly timeoutMs: number;    // 单次尝试硬超时
}
export interface Executor<I = unknown, O = unknown> {
  readonly type: string;
  execute(node: I, context: ExecutionContext): Promise<O> | O;
  readonly failureContract: FailureContract;
}
```

### 4.2 注册表与插件（`src/executor/registry.ts`）

- `executor-registry` 插件在 `apply` 中 `ctx.provide('executorRegistry', new ExecutorRegistry())`。
- `register(type, executor)` 返回 disposer，并校验类型非空、`executor.type === type`、不可重复注册；变更时触发 `onChange`。
- 注册表本身不持有清理逻辑——由调用方用 `ctx.effect` 包住 `register` 返回值，所以卸载 Executor 插件时其 type 自动消失。

### 4.3 内置 Executor 插件

| 插件 | type | 实现 | failureContract | 输出 |
| --- | --- | --- | --- | --- |
| `executor-http` | `http_request` | `fetch` + `AbortController` | retryable, maxRetries 2, timeout 10s | `{ status, body, contentType }`；5xx 抛错触发重试 |
| `executor-llm` | `llm_call` | 调用 `llm` 服务（`executor-llm` 构造时优先参数，其次 `ctx.tryGet('llm')`，否则内置 mock） | retryable, maxRetries 1, timeout 30s | `{ text, model }` |
| `executor-shell` | `shell` | `child_process.execFile`（不经 shell 插值 `args`） | 不重试, timeout 10s | `{ stdout, stderr, exitCode }` |
| `llm-mock` | — | 提供 `llm` 服务，确定性文本输出 | — | — |

### 4.4 新增一个节点类型

```ts
// 新插件文件，无需修改内核与 WorkflowEngine
export const myExecutorPlugin: Plugin = {
  name: 'executor-my-type',
  inject: ['executorRegistry'],
  apply(ctx) {
    const registry = ctx.get<ExecutorRegistryService>('executorRegistry');
    const executor: Executor = {
      type: 'my_type',
      failureContract: { retryable: false, maxRetries: 0, timeoutMs: 5000 },
      async execute(node, context) { /* ... */ },
    };
    ctx.effect(() => registry.register(executor.type, executor));
  },
};
```

加载后 WorkflowEngine 立即可以按 `type: 'my_type'` 派发；卸载后该 type 自动从 registry 消失，正在等待或后续的节点会明确失败（`no executor registered for type "..."`）。

## 5. WorkflowEngine

### 5.1 声明式 DAG

```json
{
  "nodes": [
    { "id": "fetch", "type": "http_request", "inputs": { "url": "https://example.com" } },
    { "id": "summarize", "type": "llm_call", "depends_on": ["fetch"],
      "inputs": { "prompt": "总结 nodes.fetch.output" } },
    { "id": "report", "type": "shell", "depends_on": ["summarize"],
      "inputs": { "command": "echo", "args": ["workflow-complete"] } }
  ]
}
```

- `inputs` 中以 `nodes.<id>.output` 形式出现的字符串会在执行前替换为上游输出对象。
- `onFailure` 可选 `'fail'`（默认）或 `'skip'`。

### 5.2 调度流程

```mermaid
flowchart TD
  A[validate: 去重 / 依赖存在 / Kahn 判环] --> B{存在依赖均已结算的节点?}
  B -- 是 --> C[组成当前 wave，全部并发派发]
  C --> D[解析 inputs 引用]
  D --> E{依赖是否全部 succeeded?}
  E -- 否 --> F[标记 skipped]
  E -- 是 --> G{registry 有该 type?}
  G -- 否 --> H[标记 failed / skipped]
  G -- 是 --> I[attempt: 超时 + 重试]
  I --> J{成功?}
  J -- 是 --> K[输出存入 outputs，标记 succeeded]
  J -- 否 --> L[按 onFailure 标记 failed / skipped]
  K --> B
  F --> B
  H --> B
  L --> B
  B -- 否 --> M[汇总状态 succeeded / partial / failed]
```

### 5.3 重试与超时语义

- 最多尝试次数 `1 + (retryable ? maxRetries : 0)`。
- 每次尝试用 `Promise.race` 加超时，超时错误参与后续重试判断。
- 执行器抛出 `{ retryable: false }` 标记的错误时立即停止重试。
- 状态汇总：无失败无跳过 → `succeeded`；有失败/跳过但仍有成功节点 → `partial`；全部失败 → `failed`。
- 运行记录保存在 engine 的内存 `Map`，`start()` 返回实时快照，`run()` 返回完成 Promise，`get(id)`/`list()` 供查询；`onChange` 监听每次节点与整体状态变化。

### 5.4 与内核解耦

WorkflowEngine 不认识任何具体节点类型：只依赖 `executorRegistry` 服务与 `ExecutorRegistryService` 接口。它通过 `ctx.inject` / `ctx.tryGet` 动态获取 registry，Workflow 插件卸载时其 `workflow` 服务随之消失，恢复后重新 `apply`。

## 6. Backend HTTP 层

### 6.1 路由表（`src/backend/app.ts`）

| 方法 | 路径 | 成功 | 异常 | 契约文件 |
| --- | --- | --- | --- | --- |
| `GET` | `/v1/executors` | 200 `{executors: ExecutorInfo[]}`，支持 `pageSize`/`pageToken` 分页 | 400 `INVALID_ARGUMENT` | `backend/http/executors/list-executors.http` |
| `POST` | `/v1/workflows/run` | 201 `WorkflowRun` | 400（空 nodes / 环 / 非法 JSON / 非法字段） | `backend/http/workflows/run-workflow.http` |
| `GET` | `/v1/workflows/:id` | 200 `WorkflowRun` | 404 `NOT_FOUND` | `backend/http/workflows/get-workflow.http` |

错误体统一：

```json
{ "error": { "code": "NOT_FOUND", "message": "Workflow run \"x\" not found" } }
```

- JSON 字段全部 lowerCamelCase；分页使用 `pageSize` / `pageToken`。
- 未知路由 404 `NOT_FOUND`，方法不允许 405 `METHOD_NOT_ALLOWED`，服务不可用 503 `SERVICE_UNAVAILABLE`，内部错误 500 `INTERNAL`。
- 请求体上限 1 MiB；写操作要求 `Content-Type: application/json` 且 JSON 可解析。
- 非 `/v1/*` 的 GET/HEAD 请求回退到 `web/dist` 静态资源（SPA 路由）。

### 6.2 插件装配（`src/backend/server.ts`）

```ts
export function createDefaultHost(): PluginHostImpl {
  const host = createHost();
  host.load([
    createExecutorRegistryPlugin(),
    createWorkflowEnginePlugin(),
    createHttpExecutorPlugin(),
    createMockLlmPlugin(),
    createLlmExecutorPlugin(),
    createShellExecutorPlugin(),
  ]);
  return host;
}
```

- 路由处理器通过 `host.context.tryGet` 动态读取 `executorRegistry` / `workflow` 服务，服务不存在时返回 503，而非持有引用——与插件热插拔保持一致。
- `createBackend()` 支持注入自定义 host，测试可替换/卸载插件验证行为。

### 6.3 `.http` 契约规范

- 路径：`backend/http/<module>/<resource>/<method>-<action>.http`（全小写 kebab-case）。
- 顶点变量：`@baseUrl = http://localhost:8080`、`@token = {{$dotenv API_TOKEN}}`。
- 每个 case：`### Case: <normal|error> - <描述> - <状态码>` + `# @name` + `# Expected-Status` + `# Expected-Body`。
- 写操作 normal case 必须有 `Content-Type: application/json` 与合法 JSON；写接口至少一个 400 校验失败 case；资源读取至少一个 404 case。
- `pnpm check:http` 校验：路由↔文件双向映射（无缺失、无孤立文件）、normal/error 存在、命名与期望注释数量一致、无硬编码 secret、`Expected-Body` 可解析且键 lowerCamelCase、写请求声明 JSON 头且有可解析 body、写接口含 400、`:id` 资源读取含 404。

## 7. 前端（`web/`）

- **技术**：React 18 + Vite 6，`@vitejs/plugin-react`。
- **页面结构**（`web/src/App.tsx`）：
  1. 已注册 Executor 面板：加载时调用 `GET /v1/executors`，展示 type 与 `failureContract`，提供刷新。
  2. Workflow 运行面板：JSON 编辑器 + 两个示例（`SAMPLE_WORKFLOW`、`SAMPLE_PARALLEL`），点击调用 `POST /v1/workflows/run`；若返回 `status: running`，按 250ms 轮询 `GET /v1/workflows/:id` 直到终态。
  3. 运行结果面板：整体状态徽章、逐节点表格（状态/尝试次数/起止时间）、每节点 `<details>` 输出（超长截断 600 字符）。
- **错误处理**：`api.ts` 将非 2xx 解析为 `ApiError(status, code, message)`，界面展示 `CODE (status): message`。
- **开发/生产**：`pnpm dev` 同时起后端与 Vite（5173，`/v1` 代理到 8080）；`pnpm build && pnpm build:web && pnpm start` 后后端直接托管 `web/dist`，单端口 8080 访问。

## 8. 序列图：一次完整运行

```mermaid
sequenceDiagram
  participant U as 用户
  participant Web as React
  participant API as Backend
  participant WF as WorkflowEngine
  participant Reg as ExecutorRegistry
  participant Ex as http_request 等插件

  U->>Web: 点击运行
  Web->>API: POST /v1/workflows/run
  API->>API: parseWorkflowDefinition 校验
  API->>WF: run(definition)
  WF->>WF: validate（去重/依赖/判环）
  loop wave 调度
    WF->>Reg: get(node.type)
    Reg-->>WF: Executor
    WF->>Ex: execute(inputs, context)
    Ex-->>WF: output
  end
  WF-->>API: WorkflowRun
  API-->>Web: 201 WorkflowRun
  Web->>API: GET /v1/workflows/:id（如仍在运行则轮询）
  API-->>Web: 200 WorkflowRun
```

## 9. 目录与文件清单

```
src/kernel/types.ts         Context / Plugin / PluginHost 契约
src/kernel/context.ts       作用域实现（effect 栈、provide/get、inject、isolate）
src/kernel/plugin-host.ts   PluginHost / Fiber 生命周期
src/executor/types.ts       FailureContract / Executor / Register 契约
src/executor/registry.ts    ExecutorRegistry 插件
src/executors/http.ts       http_request 插件
src/executors/llm.ts        llm_call 插件 + llm 服务/mock
src/executors/shell.ts      shell 插件
src/workflow/types.ts       Workflow DAG / 运行结果 / 引擎服务契约
src/workflow/engine.ts      WorkflowEngine 插件
src/backend/errors.ts       ApiError 与统一错误体
src/backend/app.ts          路由定义、路由表、静态托管
src/backend/server.ts       默认插件装配与启动入口
src/demo.ts                 http_request → llm_call → shell 示例 DAG
scripts/check-http-contracts.mjs  .http 契约校验
scripts/demo.mjs / dev.mjs  子进程启动脚本
backend/http/**/*.http      每个 backend 接口的独立契约
web/                        Vite + React 前端
tests/                      vitest 用例
docs/                       架构文档与使用说明
```

## 10. 测试矩阵

| 文件 | 覆盖点 |
| --- | --- |
| `tests/kernel.test.ts` | effect 逆序与嵌套、`provide/get/inject` 激活/停用/重激活、`isolate` 隔离与释放、PluginHost 依赖就绪/回滚/重跑、卸载移除服务 |
| `tests/executor.test.ts` | registry 增删/通知/重复注册校验、Executor 插件卸载后 type 消失与恢复、三类原型 Executor 实际行为、自定义插件不改内核 |
| `tests/workflow.test.ts` | 按 type 派发、输出引用、入度 0 并发、重试第 3 次成功、不可重试 1 次停止、超时跳过、`onFailure: skip`、非法 DAG、热替换、运行记录查询 |
| `tests/http-contract.test.ts` | 路由与 `.http` 双向覆盖、normal/error、`@name`/状态/期望体数量、无硬编码密钥、写请求 JSON、lowerCamelCase、无 Cordis 依赖/引用 |
| `tests/backend.test.ts` | 三个接口的正常/异常路径、分页、未知路由 404、方法不允许 405、统一错误体、卸载插件立即反映到 `GET /v1/executors` |

运行：`pnpm test`（39 个用例）、`pnpm check:http`。

## 11. 扩展点与演进方向

- **新增 Executor**：按 §4.4 新增插件并在 `createDefaultHost` 加载即可。
- **新增 backend 接口**：在 `createRoutes` 增加路由 → 在 `scripts/check-http-contracts.mjs` 的 `ROUTE_FILES` 登记契约文件 → 新建 `.http` → `pnpm check:http`。
- **持久化运行记录**：当前为内存 `Map`，可将 `WorkflowEngine` 存储替换为可注入服务而不改内核。
- **鉴权**：`.http` 已预留 `Authorization: Bearer {{token}}`，可在 backend 路由前增加鉴权中间件并返回 401 `UNAUTHENTICATED`。
- **独立部署前端**：`web/vite.config.ts` 的代理仅用于开发；生产可直接由反向代理托管 `web/dist` 并把 `/v1` 转发到后端。
