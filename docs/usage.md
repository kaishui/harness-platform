# Harness Platform 使用说明

面向开发者的快速上手、开发、测试与扩展指南。架构与设计细节见 [`architecture.md`](./architecture.md)，`.http` 契约规范见 [`../backend/http/README.md`](../backend/http/README.md)。

## 1. 环境要求

- Node.js >= 22
- pnpm（锁文件已提交）

## 2. 安装与验证

```bash
pnpm install
pnpm test        # 运行 vitest（39 个用例）
pnpm check:http  # 校验 backend 接口的 .http 契约
pnpm demo        # 编译并运行 http_request -> llm_call -> shell 示例 DAG
```

`pnpm demo` 会打印示例工作流逐节点的状态、尝试次数与输出。

## 3. 启动服务

### 生产模式（单端口 8080）

```bash
pnpm build        # 后端 TS -> dist/
pnpm build:web    # 前端 -> web/dist/
pnpm start        # 后端 + 静态托管 web/dist
```

打开 <http://127.0.0.1:8080>：左侧为当前已注册的 Executor 及其 failureContract，右侧可编辑 Workflow JSON 并运行，底部展示运行结果与逐节点输出。

环境变量：`PORT`（默认 8080）、`HOST`（默认 127.0.0.1）。

### 开发模式（热更新）

```bash
pnpm dev
```

同时启动后端（8080）与 Vite 开发服务器（<http://localhost:5173>，`/v1` 代理到 8080）。

## 4. API 调用示例

```bash
# 列出 Executor
curl http://127.0.0.1:8080/v1/executors

# 运行一个工作流
curl -X POST http://127.0.0.1:8080/v1/workflows/run \
  -H 'content-type: application/json' \
  -d '{"nodes":[{"id":"hello","type":"shell","inputs":{"command":"echo","args":["hi"]}}]}'

# 查询运行结果
curl http://127.0.0.1:8080/v1/workflows/run-1
```

错误统一为 `{"error":{"code":"...","message":"..."}}`。

## 5. 运行 `.http` 契约文件

1. 复制 `.env.example` 为 `.env`，设置 `API_TOKEN`（本地可为任意字符串）。
2. 启动后端：`pnpm build && pnpm start`。
3. 用 VS Code REST Client 或 JetBrains HTTP Client 打开 `backend/http/**/*.http`，逐 case 发送请求；每个 case 的注释给出期望状态码与关键响应字段。

## 6. 编写新插件

### 6.1 新 Executor（新增节点类型）

```ts
// src/executors/upper.ts
import type { Plugin } from '../kernel/types.js';
import type { Executor, ExecutorRegistryService } from '../executor/types.js';

export const createUpperExecutorPlugin = (): Plugin => ({
  name: 'executor-upper',
  inject: ['executorRegistry'],
  apply(ctx) {
    const registry = ctx.get<ExecutorRegistryService>('executorRegistry');
    const executor: Executor<string, string> = {
      type: 'upper',
      failureContract: { retryable: false, maxRetries: 0, timeoutMs: 1000 },
      execute: (node) => String(node).toUpperCase(),
    };
    ctx.effect(() => registry.register(executor.type, executor));
  },
});
```

在 `src/backend/server.ts` 的 `createDefaultHost` 中 `host.load(createUpperExecutorPlugin())` 即可在工作流中使用 `"type": "upper"`；卸载该插件后 `upper` 类型立即从 registry 消失，重新加载后恢复。

### 6.2 新服务 + 消费者

```ts
// 提供方
host.load({ name: 'clock', apply(ctx) { ctx.provide('clock', { now: () => Date.now() }); } });

// 消费方：依赖就绪时 apply，提供方卸载时自动回滚，恢复后重新 apply
host.load({
  name: 'ticker',
  inject: ['clock'],
  apply(ctx) {
    ctx.inject(['clock'], (clock) => {
      const timer = setInterval(() => console.log((clock as { now(): number }).now()), 1000);
      return () => clearInterval(timer);
    });
  },
});
```

`setInterval` 的清理放在 `inject` 回调返回的 disposer 中，因此提供方卸载、消费方卸载都会精确清除定时器。

### 6.3 新 backend 接口

1. 在 `src/backend/app.ts` 的 `createRoutes()` 中增加 `RouteDefinition`（方法、路径、handler）。
2. 在 `scripts/check-http-contracts.mjs` 的 `ROUTE_FILES` 登记 `METHOD path -> .http 文件`。
3. 新建 `backend/http/<module>/<resource>/<method>-<action>.http`（normal + error，至少包含接口适用性的 400/404 等）。
4. 运行 `pnpm check:http` 与 `pnpm test`。

## 7. 排障

| 现象 | 排查 |
| --- | --- |
| 前端提示加载失败 | 浏览器控制台/Network 看 `/v1/executors`；确认后端已启动且端口为 8080（开发态 Vite 代理到 8080） |
| 工作流失败 `no executor registered for type "x"` | 对应 Executor 插件未加载或已被卸载；检查 `createDefaultHost` 或插件加载记录 |
| 工作流 `partial` | 有节点失败或被跳过（`onFailure: skip` 或上游失败导致依赖跳过）；查看结果表中的逐节点 error |
| `pnpm start` 返回 404 而非前端页面 | 先执行 `pnpm build:web` 生成 `web/dist` |
| `pnpm check:http` 报 orphan / missing | 路由与 `.http` 文件未一一对应：同步 `ROUTE_FILES` 与 `backend/http` 目录 |
| 端口被占用 | 设置 `PORT=8081 pnpm start`；开发态需同步修改 `web/vite.config.ts` 中 `/v1` 代理目标端口 |

## 8. 提交前检查清单

```bash
pnpm test
pnpm check:http
pnpm typecheck   # 后端 + 前端
```
