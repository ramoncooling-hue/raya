# Raya 4.0 — 本地优先的多 Agent 轻量控制塔

[English README](./README.md) · [架构设计文档](./docs/ARCHITECTURE.md) · [零配置离线交互 Demo](./demo/index.html)

**Raya 4.0** 是本地优先的多 Agent 协同控制塔与任务记录仪，面向同时使用 Codex、Gemini、DSH 或其他原生 Agent 的开发者与小团队。它集中管理派单、任务依赖、接力交接、进度与交付文件；推理、对话和工具留在原生 Agent。接入能力因工具及本机配置而异。

> 公开版现已包含新版小票界面和统一归档票墙。离线 Demo 用演示数据展示验收时间线；本机具名验收签发与代查收权限不随公开版发布。详见[更新说明](./CHANGELOG.md)。

---

## 2026-12-21 版本亮点

- **原生 macOS 顶部灵动岛（`RayaCompanion.app` v4.0.0 + `/island` + `/api/v6/control-tower/island-state`）**：纯黑无边框、紧贴物理刘海的三列对称 Grid；右翼 5s 上下轮播；展开为极简浅底 **Agent Pulse** 小卡；短卡 6s 自动收回；一键批准 / 撕票归档并与总台实时同步；完成态一键直跳总控窗口。

![原生 macOS 顶部灵动岛效果（脱敏演示数据）](./docs/screenshots/08-notch-dynamic-island.png)
- **事项进度与版本化本机快照**：按事项聚合里程碑进度（支持权重百分比或完成计数），本机快照版本管理与只读续聊提要。
- **派单预检与冷却保护**：派单前复查桌面窗口与冷却状态，杜绝缺窗空票与静默误派。
- **多分支 QA 收口与已处置故障折叠**：多分支写任务支持证据绑定技术收口，已处置历史故障优雅折叠且保留审计原事实，并修复未接自动验收席死锁与原流程已验收归档。
- **DSH 只读复核校验**：补齐 DSH 原生 ACP 交付指纹复核与清晰错误反馈。
- **零频闪画布与滚动锚定**：横向小票画布与多视图重绘精确保持滚动位置，防止连续撕票跳回首张与 SSE 重复重绘频闪。
- **15 天具体子项目蓝色热力图**：动态发现各工作区下的具体子项目（`产品板块/*`、`业务板块/*`、`projects/*`、`modules/*`），按热度从强到弱渲染 15 天 5 阶蓝色热力格，含今日高亮列、`今日活跃 / N 天前 / ⚠ N 天未动` 状态标签，并可展开「推进明细与断点抽屉」查看推进时间线与「上次停在哪」未闭环事项；左侧栏的「事项进度」已合并进「✦ 全局总览」，浅/深双主题全部使用 CSS 变量（零裸写 hex）。
- **取消 Gemini 长任务 10 分钟默认超时**：GeminiDock 派发默认改为 `--timeout 0`（`timeoutMin = 0`）与 `limitExecution: false`，不再把运行超过 10 分钟的长任务误判为超时，真实退出与失败仍正常回写。

---

## 为什么把 Raya 定义成这样？

对绝大多数不是纯极客的创作者、产品经理、研究者和独立开发者来说，把所有 AI 塞进一个大而全的重型套壳工具里，往往会遇到两个隐性痛点：

1. **配置门槛高、原厂迭代永远更快**：原厂 Agent 每天都在升级交互与工具循环，第三方重壳很难同步跟进。
2. **长期的迁移风险**：如果半年后你重度依赖的某个 Agent 工具关停、涨价，或者出现了更强的新工具，被锁在黑盒里的历史任务、决策过程与交付物，还能一键带走吗？

**Raya 的答案是「轻量解耦 + 本地资产主权」**：
- **不重写聊天框**：原生 Agent 照常用，零生态绑定，今天用 A、明天换 B。
- **纯本地可读资产**：所有工单、依赖、决定与文件全部落盘本地 **Markdown + SQLite WAL**，断网可用，随时无缝迁移。
- **看得见的掌控感与成就感**：用热敏小票、原子流线图、拟物小票墙和 420px 窄轨伴随条，把多任务焦虑变成踏实的推进感。

---

## 界面与核心亮点

### 1. 全局控制塔（浅色暖纸 / 深色碳黑双主题）
顶部 2×2 脉搏指标 + 5 大 Agent 实时负载条；下方遵循注意力分层——活跃项目给足信息密度，静默项目收成轻胶囊。

![全局控制塔浅色](./docs/screenshots/01-overview-light.png)

![全局控制塔深色](./docs/screenshots/05-overview-dark.png)

### 1.1 15 天具体子项目蓝色热力图
总览内嵌 15 天具体子项目热力图：5 阶蓝色热力格、今日高亮列、`今日活跃 / N 天前 / ⚠ N 天未动` 状态标签，下方展开「推进明细与断点抽屉」，展示子项目推进记录与「上次停在哪」未闭环事项。

![15 天具体子项目蓝色热力图总览](docs/screenshots/09-project-heatmap-overview.png)

### 2. 四色热敏小票 & 原子流线图
AI 的每次执行都会吐成一张热敏小票，四色票头一秒分清全局状态：
- **执行蓝（`head-run`）**：正在执行中
- **待拍板琥珀（`head-warn`）**：等待你定口径或审批（进入 `P0`）
- **异常阻断红（`head-err`）**：触发熔断待介入（进入 `P0`）
- **完工待撕绿（`head-ok`）**：已合拢交付，随时撕票上墙（进入 `P1`）

顶部单行 DAG 原子流水线标明上下游等待条件，票内 SVG 贝塞尔分支轨清晰记录并行分叉、自动恢复的瞬时报错（自动折叠不误报）与交付文件。

![workspace-demo：同票退回、独立验收和技术通过（演示数据）](./docs/screenshots/02-receipts-dag.png)

### 3. 就地拍板 & 全屏拟物小票墙
在票面一键点 `✓ 批准`，完工后咔嚓撕下小票——纸屑飞溅、贴上亚麻软木板/碳黑磁力板全屏成就墙，顶部 5 位机械翻牌里程表（`NO. 000XX`）实时加一，且支持随时一键贴回原画布。

![全屏拟物小票墙](./docs/screenshots/03-receipt-wall.png)

同类报错小票按根因自动叠成一摞（×N），每张附「吃一堑长一智」复盘卡片，右侧实时渲染根因账本。

![吃一堑长一智小票墙与复盘账本](./docs/screenshots/07-lessons-learned-wall.png)

### 4. 420px 窄轨 HUD 伴随条
自己写代码或写文章时，把 Raya 缩成一条 `420px` 零溢出侧边伴随条：只把需要你拍板（`P0`）和验收（`P1`）的事蹦出来，后台运行中的 `P2` 静默折叠，绝不打断心流。

![420px 窄轨 HUD](./docs/screenshots/04-narrow-hud.png)

### 5. 本地知识星图（Propose-Only 沉淀机制）
支持千级 Markdown 节点与 `[[双链]]` 60fps 丝滑渲染。严格执行 **Propose-Only 铁律**：AI 只能提交提案草稿，经你人工确认后才会写入正式知识库。



---

## 极简架构

```mermaid
flowchart TB
    P["任意原生 Agent 或你本人"] -->|"登记计划 / 关联执行会话"| S
    subgraph R["Raya · 本机单进程服务 (127.0.0.1:8790)"]
        S["轻量调度核心 · DAG 依赖、派单、回执、写租约"]
        DB[("SQLite WAL · 任务、执行记录、事件、租约")]
        V["单文件控制塔前端 · 全局总览、热敏小票、窄轨 HUD、小票墙、知识星图"]
        S <-->|"原子事务"| DB
        DB --> V
        V -->|"审批、改派、重试、撕票"| S
    end
    S -->|"最小任务交接单"| X["可插拔 Agent 适配器 (CLI / ACP)"]
    X -->|"接单、阻塞、交付回执"| S
    X <--> N["各家原厂 Agent 会话"]
    N -->|"产出落盘"| W["本地项目文件夹与 Markdown"]
```

完整架构与协议设计见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

---

## 快速体验

### 方式一：零配置直接打开离线 Demo（推荐第一步）
直接在浏览器打开仓库内的 [`demo/index.html`](./demo/index.html)，无需安装任何依赖，即可完整体验全部交互（四色小票、就地审批、飞票撕票动效、拟物小票墙、420px 窄轨 HUD、双主题切换与知识星图）。

### 方式二：本机启动 Raya 控制塔服务
环境要求：**Node.js >= 22.5.0**（使用 Node 原生 `node:sqlite`，零 C++ 原生编译依赖）：

```bash
git clone https://github.com/ramoncooling-hue/raya.git
cd raya

cp .env.example .env
npm start
```

浏览器访问 `http://127.0.0.1:8790` 即可使用。

---

## GeminiDock 接入与配置方式（调度本机 `Gemini.app`）

Raya 的 `Gemini` 席位支持通过 **GeminiDock** 桥接命令行（`gemini-app-run`）直接调度本机 macOS 桌面端 `Gemini.app`，同时保持对标准 `gemini` CLI（`--acp`）的无缝兼容：

- **席位自动发现顺序（`config/agents.json`）**：`Gemini` 席位默认配置 `"find": ["gemini-app-run", "gemini"]`。当 `PATH` 中存在 `gemini-app-run`（或通过 `GEMINI_BIN` 显式指定）时，Raya 会优先走 GeminiDock 调度本机 `Gemini.app`；未安装时自动回退到标准 `gemini` CLI。
- **环境变量覆盖（`.env` 或 `~/.config/raya/env`）**：
  ```bash
  # 显式指定本机 GeminiDock 入口路径（不配置则按 PATH 自动发现）
  GEMINI_BIN=/usr/local/bin/gemini-app-run
  ```
- **多分支小票融合与终态回写**：GeminiDock 执行时会在 `/tmp/gemini-app-run-state/tasks/` 写入任务状态清单；Raya 控制塔会自动按 `parentRunId` 与上游对话 `conversationId` 将同源并行分支融合成单张多分支热敏小票，并在回合结束、报错或取消时自动回写终态（`delivered` / `failed` / `cancelled`）。
- **指挥官收口与原地续发**：多分支小票的全部子分支进入终态后，末尾自动追加归属发起人的 `merge` 指挥官收口节点；任意小票均可原地续发指令（`POST /api/v6/control-tower/runs/:id/followup`），直接续聊对应原厂会话。
- **「吃一堑，长一智」复盘账本**：同类报错小票按根因指纹自动归类到小票墙（`~/.config/raya/data/wall-lessons.json`，并实时渲染 Markdown 账本 `GET /api/v6/control-tower/lessons-md`）；失效纯报错小票可用 `POST /api/v6/control-tower/sweep-stale-errors` 自动入账归档。
- **手动会话轻量吸纳**：轮询 Gemini.app 侧栏手动新建的对话并入控制塔，与调度槽位做去重，不抢占前台焦点。

---

## 开源协议

MIT License © 2026 Raya Contributors
