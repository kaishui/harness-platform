# Harness Platform · Everything is a Plugin

公司内部可用的「一切皆插件」Harness 平台最小完整版本：内核只负责插件加载/卸载、可逆副作用、服务注册与依赖注入、作用域隔离；
**Executor 执行能力**、**Workflow 编排器**、**HTTP 后端** 全部是插件，新增节点类型或执行能力只需新增插件并加载，不修改内核。

- TypeScript ESM（Node >= 22），仅使用 Node 标准库与 TypeScript
- 无任何外部插件/DI 框架，未使用 Cordis 或 `@deepseek-ai/cordis`
- Backend：Node 原生 `http`，JSON 遵循 lowerCamelCase，错误体统一 `{"error":{"code":"...","message":"..."}}`
- Frontend：Vite + React，开发态由 Vite 代理 `/v1` 到后端，生产态由后端直接托管 `web/dist`

## 文档

- [docs/architecture.md](docs/architecture.md)：架构设计文档（分层、内核语义、生命周期时序、扩展点、测试矩阵）
- [docs/usage.md](docs/usage.md)：使用说明（启动、API 示例、.http 运行、新增插件/接口步骤、排障）
- [docs/agent-loop.md](docs/agent-loop.md)：Agent Loop 实现指南（参考 DeepSeek Harness 能力 Seams：服务角色、turn/step 状态机、接口定义、本仓库落地路径）
- [docs/agent-loop-cordis-finance.md](docs/agent-loop-cordis-finance.md)：通用模型层与 Cordis 落地代码稿；金融数据场景下 Harness 的保证边界与补强清单
- [docs/fin-reports.md](docs/fin-reports.md)：金融固定报表落地设计（五个节点插件、pipeline-kernel、四层防线、cron 调度、API 与验证结果）
- [backend/http/README.md](backend/http/README.md)：`.http` 契约规范与运行方式

## Agent Chain：deepagents → LangGraph → LangChain → ACP → OpenCode

在「一切皆插件」之上，用五个插件承接一条真实的 LLM 智能体链路，每个环节都是可独立装卸的插件，最后落到真实 DeepSeek 调用：

| 层 | 插件名 | 服务名 | 说明 |
| --- | --- | --- | --- |
| LangChain | `deepseek` | `deepseek` | 用 `@langchain/openai` 的 `ChatOpenAI` 指向 DeepSeek 端点，实现可注入的 `LlmService` |
| LangGraph | `langgraph` | `agentGraph` | 把 `StateGraph` 封装为 `compile -> invoke` 的状态机服务 |
| deepagents | `deepagents` | `deepagents` | 注入 `agentGraph` + `deepseek`，编排「思考 → 工具调用 → 反思」循环 |
| ACP | `acp` | `acp` | Agent Client Protocol 适配：把编排结果序列化为 ACP 帧（message/tool_call/tool_result/final） |
| OpenCode | `executor-opencode` | （executor `opencode`） | 真实调用 `opencode run` CLI，走 DeepSeek 模型，解析 JSON 事件流返回文本 |

关键差异：DeepSeek 官方 API 模型名是 `deepseek-chat`（LangChain 通道），而 opencode 内置 provider 的模型名是 `deepseek-flash` / `deepseek-v4-pro`（OpenCode 通道）。两个命名空间由 `.env` 的 `DEEPSEEK_MODEL` 与 `OPENCODE_DEEPSEEK_MODEL` 分别控制。

配置：把 `.env.example` 复制为 `.env`，填入 `DEEPSEEK_API_KEY`（或 opencode 惯例的 `deepseek_auth_token`）。有 key 时 `pnpm test` 会真实调用 DeepSeek 跑通整条链（无 key 时对应用例跳过）。

## 目录结构

```
src/
  kernel/types.ts         Context / Plugin / PluginHost 契约
  kernel/context.ts       作用域：effect 栈、provide/get、inject 激活与停用、isolate
  kernel/plugin-host.ts   PluginHost / Fiber：依赖就绪 apply、依赖消失回滚、恢复重新 apply
  executor/types.ts       Executor / FailureContract / ExecutorRegistryService 契约
  executor/registry.ts    ExecutorRegistry 插件（服务名 executorRegistry）
  executors/http.ts       http_request 执行器插件（fetch）
  executors/llm.ts        llm_call 执行器插件 + 可注入的 mock LLM 服务（服务名 llm）
  executors/shell.ts      shell 执行器插件（child_process.execFile）
  executors/compose-article.ts  compose_article 执行器插件（合并分节成文）
  executors/write-file.ts write_file 执行器插件（落盘）
  executors/opencode.ts   opencode 执行器插件（真实调用 opencode run + DeepSeek）
  article/workflow.ts     写技术入门文章 Workflow 定义 + demo
  llm/deepseek.ts         DeepSeek LLM 服务插件（LangChain 通道，服务名 deepseek）
  agent/langgraph.ts      LangGraph 状态机插件（服务名 agentGraph）
  agent/deepagents.ts     deepagents 编排插件（服务名 deepagents）
  agent/acp.ts            ACP 协议适配插件（服务名 acp）
  workflow/types.ts       Workflow DAG / 运行结果 / WorkflowEngineService 契约
  workflow/engine.ts      WorkflowEngine 插件（服务名 workflow，inject executorRegistry）
  backend/errors.ts       统一错误体与 ApiError
  backend/app.ts          路由表与最小 HTTP 服务（含 web/dist 静态托管）
  backend/server.ts       默认插件装配与启动入口
  demo.ts                 http_request -> llm_call -> shell 示例 DAG
web/                      Vite + React 前端（Executor 列表、Workflow 编辑器、运行结果）
backend/http/            每个 backend 接口一个独立 .http 契约文件
scripts/                  check-http-contracts / demo / dev
tests/                    vitest：kernel、executor、workflow、http-contract、backend、agent-chain
```

## 核心语义

### Context（`src/kernel/context.ts`）

| 方法 | 行为 |
| --- | --- |
| `effect(fn)` | 执行 `fn` 并把返回的 disposer 压入本作用域栈；`reset()` 时**逆序**执行。先执行再入栈，因此 `ctx.effect(() => ctx.provide(...))` 的内层注册会先于外层回滚 |
| `provide(name, svc)` | 注册服务并自动进入 effect 栈，作用域重置/卸载时移除并重新评估所有消费者 |
| `get / tryGet` | 本作用域优先，随后沿父作用域向上查找；隔离作用域看不到父作用域 |
| `inject(names, cb)` | 所有依赖就绪时调用 `cb`，`cb` 返回的 disposer 在依赖消失或作用域重置时执行；依赖恢复时重新调用 `cb` |
| `isolate(name?)` | 创建子作用域：子作用域内 `provide/get` 优先查子作用域，不修改父作用域；子作用域释放不影响父作用域 |

### PluginHost / Fiber（`src/kernel/plugin-host.ts`）

- 插件入口：`{ name, inject?, apply(ctx) }`；加载时创建 `Fiber`（独立的作用域）。
- `inject` 依赖全部就绪后调用 `apply`；依赖未就绪时 Fiber 处于 `pending` 并记录 `missing`。
- 依赖消失时自动**回滚**该插件（逆序撤销所有 effect / 服务），依赖恢复后重新 `apply`。
- 插件 `ctx.provide` 的服务会发布到宿主上下文中供其它插件消费；卸载插件后服务精确移除。
- `unload(name)` 按作用域栈逆序执行全部 disposer，不留悬挂引用。

### ExecutorRegistry

- 插件 `executor-registry` 提供 `executorRegistry` 服务：`register(type, executor)` 返回 disposer、`get(type)`、`list()`、`onChange(fn)`。
- `Executor` 包含 `type`、`execute(node, context)`、`failureContract({ retryable, maxRetries, timeoutMs })`。
- 每个 Executor 都是独立插件，在 `apply` 里通过 `ctx.effect(() => registry.register(...))` 注册自己；卸载插件后对应 type 自动消失，重新加载后恢复。

### WorkflowEngine

- 插件 `workflow-engine` 提供 `workflow` 服务，`inject: ['executorRegistry']`。
- 校验声明式 DAG（`nodes: [{ id, type, depends_on, inputs, onFailure? }]`），拒绝重复 id、未知依赖与环。
- 入度为 0（依赖已全部完成）的节点在同一个 wave 中并发派发；按 `node.type` 从 `executorRegistry` 查找执行器，不硬编码任何节点类型。
- `inputs` 中的 `nodes.<id>.output` 引用在执行前替换为上游输出；上游未成功则下游 `skipped`。
- 按执行器的 `failureContract` 执行超时与重试：可重试且 `maxRetries` 次重试耗尽后，`onFailure: 'fail'`（默认）标记 `failed`，`onFailure: 'skip'` 标记 `skipped` 且工作流可继续。
- 运行结果状态：`succeeded` / `partial`（有失败或跳过但仍有成功节点）/ `failed`。

### 示例 Executor

| type | 行为 | failureContract |
| --- | --- | --- |
| `http_request` | `fetch` 发请求，返回 `{ status, body, contentType }`；5xx 抛出以触发重试 | retryable, maxRetries 2, timeout 10s |
| `llm_call` | 调用可注入的 `llm` 服务（默认 `llm-mock` 插件提供确定性 mock），返回 `{ text, model }` | retryable, maxRetries 1, timeout 30s |
| `shell` | `child_process.execFile` 执行命令，返回 `{ stdout, stderr, exitCode }` | 不重试, timeout 10s |
| `compose_article` | 把多个分节（`{ text }`）合并成一篇 markdown 文章（标题 + 分节） | 不重试, timeout 5s |
| `write_file` | 把字符串或 `{ text }` 内容写入磁盘文件 | 不重试, timeout 5s |

## 写技术入门文章 Workflow

内置一个「写技术入门文章」的多阶段 Workflow（`src/article/workflow.ts`，`buildArticleWorkflow(spec)` 构建），模拟人类写入门教程的流水线：

```
outline (llm_call 大纲)
   ↓
section1 … section5 (llm_call，依赖 outline，同 wave 并发撰写各分节)
   ↓
assemble (compose_article，整值引用 nodes.section*.output 合并成文)
   ↓
save (write_file，落盘 doc/article.md)
```

- 通过 `nodes.<id>.output` **整值引用**串起数据流；并行 `section` 节点验证引擎的 wave 调度。
- 默认示例主题为「UI 入门」（面向零基础新手，step by step 教程），见 `UI_TUTORIAL_SPEC`。
- 前端 UI 提供「写技术入门文章」按钮，一键加载该 Workflow 并运行。

```bash
pnpm demo:article   # 命令行直接运行并生成 doc/article.md
```

## 快速开始

```bash
pnpm install        # 安装依赖
pnpm test           # 运行 vitest（38 个用例）
pnpm check:http     # 校验 .http 契约文件
pnpm demo           # 编译并运行 http_request -> llm_call -> shell 示例 DAG
```

### 启动服务

```bash
pnpm build          # 编译后端 TS -> dist/
pnpm build:web      # 构建前端 -> web/dist/
pnpm start          # 启动后端 http://127.0.0.1:8080，同时托管 web/dist
```

打开 <http://127.0.0.1:8080> 即可使用前端：查看已注册 Executor、编辑/运行 Workflow DAG、查看逐节点结果与输出。
开发态可以使用 `pnpm dev` 同时启动后端与 Vite 开发服务器（<http://localhost:5173>，`/v1` 代理到 8080）。

## Backend API

| 方法 | 路径 | 说明 | 契约文件 |
| --- | --- | --- | --- |
| `GET` | `/v1/executors` | 列出已注册 Executor，支持 `pageSize` / `pageToken` | `backend/http/executors/list-executors.http` |
| `POST` | `/v1/workflows/run` | 运行一个 Workflow，返回运行结果（201） | `backend/http/workflows/run-workflow.http` |
| `GET` | `/v1/workflows/:id` | 查询 Workflow 运行结果（404 未找到） | `backend/http/workflows/get-workflow.http` |

错误体统一为 `{"error":{"code":"...","message":"..."}}`；未知路由 404，方法不允许 405。

## .http 契约

每个 backend 接口都有独立 `.http` 文件，包含 `normal` 与 `error` 用例、`# @name`、`# Expected-Status`、`# Expected-Body`，
不硬编码密钥（使用 `{{$dotenv API_TOKEN}}`）。详见 [`backend/http/README.md`](backend/http/README.md)。

## 测试覆盖

`pnpm test` 覆盖：

- `effect` 逆序回滚；`provide/get/inject` 就绪激活、提供方卸载后停用、恢复后重新激活；`isolate` 作用域隔离
- Executor 插件卸载后 registry 中 type 消失、重新加载后恢复；自定义 Executor 插件无需修改内核
- WorkflowEngine 按 type 派发、`nodes.<id>.output` 引用、入度 0 并发、超时、重试（前两次失败第三次成功）、`onFailure: skip`、非法 DAG
- 热替换：卸载 Executor 插件后引擎不再派发该 type，重新注册后恢复
- 代码/依赖中不含任何 Cordis 引用（`grep -ri cordis src tests web package.json` 为空）
- 每个 backend 路由都有独立 `.http` 文件且包含 normal/error、命名、状态码、lowerCamelCase、无硬编码密钥
