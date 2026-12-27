# .http 契约文件

每个 backend 接口（HTTP 方法 + 路径）对应一个独立的 `.http` 文件，路径为
`backend/http/<module>/<resource>/<method>-<action>.http`（全小写 kebab-case）。

## 接口与契约映射

| 接口 | 契约文件 |
| --- | --- |
| `GET /v1/executors` | `executors/list-executors.http` |
| `POST /v1/workflows/run` | `workflows/run-workflow.http` |
| `GET /v1/workflows/:id` | `workflows/get-workflow.http` |

## 文件格式

- 顶部定义变量：`@baseUrl`、`@token = {{$dotenv API_TOKEN}}`、`@workflowId`。
- 每个 case 用 `### Case: <normal|error> - <描述> - <状态码>` 分隔。
- 每个 case 用 `# @name <caseName>` 命名，并写 `# Expected-Status:` 与 `# Expected-Body:`。
- 写操作必须包含 `Content-Type: application/json` 与合法 JSON body；至少一个 400 校验失败 case。
- 资源读取至少包含一个 404 case；不得硬编码 token/password。
- JSON 字段使用 lowerCamelCase，错误体统一为 `{"error":{"code":"...","message":"..."}}`。

## 运行方式

用 VS Code 的 [REST Client 扩展](https://marketplace.visualstudio.com/items?itemName=humao.rest-client)
或 JetBrains HTTP Client 打开任意 `.http` 文件，点击 case 上方的 `Send Request`。

先准备环境变量（放在项目根目录 `.env`，不要提交到仓库）：

```dotenv
API_TOKEN=dev-token
```

再启动后端：

```bash
pnpm build && pnpm start   # 监听 http://localhost:8080
```

## 校验

```bash
pnpm check:http
```

脚本会校验：每个 backend 路由都有对应 `.http` 文件；每个文件同时包含
`# Case: normal` 与 `# Case: error`；文件内无硬编码 token/password；
`Expected-Body` 中 JSON 字段均为 lowerCamelCase。

## 金融固定报表契约（pipelines / schedules）

| 接口 | 契约文件 |
| --- | --- |
| `POST /v1/pipelines/define` | `pipelines/define-pipeline.http` |
| `GET /v1/pipelines` | `pipelines/list-pipelines.http` |
| `GET /v1/pipelines/:id` | `pipelines/get-pipeline.http` |
| `POST /v1/pipelines/:id/run` | `pipelines/run-pipeline.http` |
| `GET /v1/pipelines/runs` | `pipelines/list-pipeline-runs.http` |
| `GET /v1/pipelines/runs/:id` | `pipelines/get-pipeline-run.http` |
| `GET /v1/schedules` | `schedules/list-schedules.http` |
