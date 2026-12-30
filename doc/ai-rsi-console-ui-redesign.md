# RSI 审计台 · 界面改版记录（控制台式重写）

> 日期：2026-12-31 · 范围：`web/` 前端整体重写（后端、接口契约、`src/rsi` 逻辑未改动）
> 线上：https://rsi-audit-console.app.workbuddy.host/?sharecode=A5VAWNGUF6

## 0. 改版结果一览

| 项 | 结果 |
| --- | --- |
| 界面形态 | 由「长滚动卡片堆叠」重写为**控制台外壳**：左侧深色导航 + 顶栏状态 + 视图切换 |
| 信息架构 | 4 个视图：概览 / 演练 / 审计事件 / 工作流，hash 路由（刷新、分享保留当前视图） |
| 主题 | 亮色优先，跟随系统 `prefers-color-scheme` 自动切换暗色；两套主题均已截图核验 |
| 响应式 | 桌面（≥1024px 侧边栏）/ 移动（吸顶横向导航）；390px 宽度实测无横向溢出 |
| 功能 | 原有能力全部保留：策略概览、5 个演练场景、本地/云端审计、Executor 列表、Workflow 运行、固定报表运行 |
| 校验 | `pnpm typecheck`、`pnpm test` 188/188、`pnpm check:http` 13/13、`pnpm build`、`pnpm build:web` 全绿 |
| 线上 | 已重新发布（同一分享链接），线上首页资源哈希与本地构建一致；线上演练 → 云端镜像 → 云端加载链路验证通过 |

## 1. 改版动因

旧界面（`App.tsx` + `RsiConsole.tsx` 单文件 503 行）的问题：

- 所有内容平铺在一个长页面里，没有导航层级，策略 / 演练 / 审计 / 工作流混在一起；
- 顶部是「Harness · Everything is a Plugin」的技术 Demo 口吻，与「RSI 审计台」的安全审计定位不一致；
- 移动端表格行高失控、审计表需要横向滚动才能看到摘要；
- 演练按钮在云端镜像期间长时间禁用，且每次都会把整张本地审计表重新镜像一遍。

改版后的定位：**面向平台工程师、安全/合规评审与值班负责人的运行时安全审计控制台**——一屏看清姿态（概览）→ 动手验证拦截（演练）→ 追溯留痕（审计事件）→ 调试执行链路（工作流）。

## 2. 设计系统（Design Tokens）

| 分类 | Token | 亮色 | 暗色 |
| --- | --- | --- | --- |
| 画布 | `--bg` | `#f3f4f7` | `#0a0c10` |
| 表面 | `--surface` / `--surface-2` / `--surface-3` | `#ffffff` / `#f7f8fb` / `#eef1f6` | `#12151c` / `#171b24` / `#1d2230` |
| 描边 | `--line` / `--line-strong` | `#e5e8ef` / `#d2d7e2` | `#222836` / `#303849` |
| 文本 | `--ink` / `--ink-2` / `--muted` / `--faint` | `#10131a` / `#3b4351` / `#667085` / `#97a0b1` | `#e9ecf3` / `#c3c9d6` / `#8b94a6` / `#677086` |
| 品牌色 | `--accent` / `--accent-soft` / `--accent-line` | `#3056d3` | `#7c96ff` |
| 成功 | `--ok` / `--ok-soft` / `--ok-line` | `#0f8a5f` | `#3ddc9a` |
| 警告 | `--warn` / `--warn-soft` / `--warn-line` | `#b45309` | `#f5b544` |
| 危险 | `--bad` / `--bad-soft` / `--bad-line` | `#c0342b` | `#ff7b72` |
| 侧边栏 | `--sidebar` / `--sidebar-2` / `--sidebar-accent` | 始终深色 `#0e1117` / `#171c26` / `#8fa8ff` | 同左 |

- **字体**：`Inter` → 系统字体栈（`PingFang SC` / `Microsoft YaHei`）；ID、路径、指纹、事件字段统一等宽字体栈（`ui-monospace` / `SF Mono` / `Menlo`）。
- **字阶**：页标题 22px/650、卡片标题 14px/600、正文 14px、辅助 12.5px、标签 11px 大写 + 0.06em 字距、统计数字 28px/650（等宽数字）。
- **间距**：4/8 栅格；卡片内边距 18px（移动端 14px）；卡片间距 18px（移动端 14px）。
- **圆角**：16px（卡片）/ 12px（内嵌块）/ 9px（控件）/ 999px（胶囊）。
- **阴影**：仅 2 档（`--shadow-sm` 静态、`--shadow-md` 结果面板/悬停）。
- **图标**：`web/src/icons.tsx` 内置 25 个 24×24 线性图标（1.8 描边）+ 品牌标识 `BrandMark`（圆角方块 + 脉冲折线，favicon 同款内联 SVG），无外部图标依赖。

## 3. 信息架构与路由

| 视图 | hash | 职责 | 关键内容 |
| --- | --- | --- | --- |
| 概览 | `#/overview` | 系统姿态总览 | 无回答方告警条、4 张统计卡（审批回答方 / 冻结路径 / 守卫规则 / 审计事件）、安全边界定义表、最近 5 条审计事件、云端状态脚注 |
| 演练 | `#/drills` | 动手验证拦截 | 左侧 5 个场景列表（图标、`scenario`、说明、上次结果、运行按钮）、右侧结果面板（放行/拦截、code、审计事件、指纹 + 复制、details JSON）、镜像进度提示、本次会话记录 |
| 审计事件 | `#/audit` | 留痕追溯 | 本地/云端分段切换、kind 筛选、行内展开 details + 复制 JSON、云端加载与刷新 |
| 工作流 | `#/workflows` | 执行链路调试 | Executor 卡片、Workflow JSON 编辑器 + 示例快捷按钮、宽屏「定义 \| 运行结果」并排、节点输出折叠、固定报表结果 |

- **侧边栏**：品牌区、主导航（审计事件带事件数角标）、底部「运行姿态」卡（审批门禁 / 云数据库 / 冻结边界三行状态，全部从真实接口数据推导，不写死）。
- **顶栏**：面包屑（`RSI 审计台 / 当前视图`）+ 页标题 + 描述 + 状态胶囊（审批回答方数量、云数据库状态）；`document.title` 随视图更新为 `<视图> · RSI 审计台`。
- **路由实现**：`location.hash` + `hashchange` 监听，非法 hash 回落概览；不引入路由依赖，静态托管可直接刷新任意视图。

## 4. 关键交互与行为修正

1. **演练与云端镜像解耦**（`use-rsi-console.ts`）
   - 旧行为：`runDrill` 在镜像完所有本地事件前保持 `activeDrill`，按钮长时间禁用，且页面刷新后会把整张审计表重新 RPC 一遍。
   - 新行为：演练接口返回后立即释放按钮；只镜像本次演练产生的事件（按 `auditEventIds` 精确匹配，幂等键仍是 `occurred_at|event_id`）；镜像期间在结果下方显示「正在将审计事件镜像到云端…」，完成后显示「已镜像 N 条审计事件到云端」。
2. **审计事件表**
   - 窄屏（≤700px）改为**卡片式堆叠**：类型 + 状态 + 展开按钮一行，摘要整行，底部 `#seq 时间 动作` 元信息；展开的 details 以独立卡片展示。
   - 桌面端保持表格，行内 chevron 按钮带 `aria-expanded`；details 支持一键复制 JSON。
   - kind 筛选同时作用于本地（服务端过滤）与云端（客户端过滤）。
3. **云端事件排序**（`rsi-cloud.ts`）：按 `occurred_at` 升序、同秒用 `seq` 稳定排序，修复同一秒事件乱序。
4. **工作流**：宽屏（≥1201px）编辑器与运行结果并排，运行后无需滚动即可看到结果；Executor 卡片在移动端两列排布。
5. **状态矩阵**：加载（spinner / 文案）、空（`EmptyState` 带下一步提示）、错误（`Note` 红色 + `role="alert"`）、禁用（`disabled` + 透明度）、成功/拦截（语义色横幅）。

## 5. 文件结构

```
web/
  index.html                 标题 / 描述 / theme-color / 内联 favicon；保留 vendored 云 SDK 脚本
  src/
    App.tsx                  应用外壳：侧边栏、顶栏、hash 路由、视图分发
    icons.tsx                线性图标集 + BrandMark
    components.tsx           StatusPill / Chip / CopyButton / EmptyState / Note / JsonBlock / statusTone
    use-rsi-console.ts       策略、演练、本地审计、云端镜像的唯一状态源
    views/
      RsiOverview.tsx        概览
      RsiDrills.tsx          演练
      RsiAudit.tsx           审计事件（本地 / 云端）
      Workflows.tsx          工作流运行台
    rsi-cloud.ts             云端 SDK 封装（新增稳定排序）
    styles.css               Design tokens + 布局 + 组件 + 响应式（含暗色主题）
    api.ts / samples.ts      未改动
```

- 删除：`web/src/RsiConsole.tsx`（被 `use-rsi-console.ts` + 三个 RSI 视图取代）。
- 未改动：`src/**`、`tests/**`、`backend/**`、`web/src/api.ts`、`web/public/vendor/**`。

## 6. 无障碍与移动端

- 语义标签：`aside` / `nav[aria-label]` / `header` / `main` / `dl` / `table`；导航当前项 `aria-current="page"`；分段切换 `aria-pressed`；行展开 `aria-expanded`；演练结果 `aria-live="polite"`；错误 `role="alert"`。
- 焦点：全局 `:focus-visible` 2px 品牌色轮廓；图标全部 `aria-hidden`，语义由文案承担；表头空列用 `.sr-only` 补齐。
- 点击区：粗指针设备（`pointer: coarse`）按钮最小高度 44px，图标按钮 40px。
- 动效：`prefers-reduced-motion` 下关闭过渡与旋转动画。
- 移动端实测（CDP 设备仿真 390×844）：`document.documentElement.scrollWidth === innerWidth === 390`，无横向溢出；四个视图均通过。

## 7. 验证记录

| 项 | 结果 |
| --- | --- |
| `pnpm typecheck` | 通过（`tsconfig.json` + `web/tsconfig.json`） |
| `pnpm test` | 188/188（12 个测试文件） |
| `pnpm check:http` | 13 路由 / 13 契约通过 |
| `pnpm build` / `pnpm build:web` | 通过（`index-CBhksVb3.css`、`index-DYM3dRtg.js`） |
| CDP 设备仿真 | 1360×950、390×844 下无横向溢出；亮/暗两套主题截图核验 |
| CDP 交互脚本 | 导航切换、演练（拦截 `FROZEN_PATH` / 放行 + 64 位指纹）、审计展开、kind 筛选、云端加载、工作流运行全部通过；控制台 0 错误 |
| 线上验证 | 首页 HTML 引用与本地一致的资源哈希；`GET /v1/rsi/policy` 正常；线上演练 `allowed-write` → 「已镜像 3 条审计事件到云端」→ 云端事件页加载 3 条（seq 10–12 顺序正确） |
| 数据清理 | 本地验证期间镜像到云端的 32 条测试事件已按 `created_at` 时间窗精确删除（云表恢复为空）；本地 `doc/rsi-drill.txt`、`tmp/rsi-audit.jsonl` 已清理 |

## 8. 发布信息

- 应用：RSI 审计台（`wbapp_2yEToPqCnHoGkcmmU1ra6a`），`http-service`，`verified: true`
- 分享链接：https://rsi-audit-console.app.workbuddy.host/?sharecode=A5VAWNGUF6
- 启动命令：`npm run build:src && npm run build:web && PORT=${PORT:-3000} node dist/src/backend/server.js`
- 安全姿态：托管环境未设 `RSI_APPROVER`，审批回答方为 0，高风险动作 fail-closed；线上演练产生的审计事件已镜像到云表 `rsi_audit_events`。

## 9. 后续建议

1. 概览页可接入 T4 的 `ρ_RSI` 与 `safetyMeter` 指标卡（当前 4 张统计卡已预留同构位）。
2. 审计事件表可加「按 action / 状态」筛选与时间范围（后端已支持 `action` 参数，前端未暴露）。
3. 工作流页可把样例定义收敛为后端下发的模板，避免前后端样例漂移。
