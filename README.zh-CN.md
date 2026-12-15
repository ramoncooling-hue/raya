# Raya 4.0 — 本地优先的多 Agent 轻量控制塔

[English README](./README.md) · [架构设计文档](./docs/ARCHITECTURE.md) · [零配置离线交互 Demo](./demo/index.html)

> **你不一定需要 Alpaca 或 T3，先搞明白你最终到底需要什么。**
>
> **Raya** 是一张本地运行的多 Agent **任务全景图与飞行记录仪**。深度推理、对话历史与最强原厂能力留在你顺手的原生 Agent（Antigravity、Claude、Codex、Gemini、WorkBuddy 等）里；Raya 只在你的本地硬盘上管好四件事：**任务承诺、上下游依赖、进度回执与最终产物**。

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

### 2. 四色热敏小票 & 原子流线图
AI 的每次执行都会吐成一张热敏小票，四色票头一秒分清全局状态：
- **执行蓝（`head-run`）**：正在执行中
- **待拍板琥珀（`head-warn`）**：等待你定口径或审批（进入 `P0`）
- **异常阻断红（`head-err`）**：触发熔断待介入（进入 `P0`）
- **完工待撕绿（`head-ok`）**：已合拢交付，随时撕票上墙（进入 `P1`）

顶部单行 DAG 原子流水线标明上下游等待条件，票内 SVG 贝塞尔分支轨清晰记录并行分叉、自动恢复的瞬时报错（自动折叠不误报）与交付文件。

![四色热敏小票与原子流线图](./docs/screenshots/02-receipts-dag.png)

### 3. 就地拍板 & 全屏拟物小票墙
在票面一键点 `✓ 批准`，完工后咔嚓撕下小票——纸屑飞溅、贴上亚麻软木板/碳黑磁力板全屏成就墙，顶部 5 位机械翻牌里程表（`NO. 000XX`）实时加一，且支持随时一键贴回原画布。

![全屏拟物小票墙](./docs/screenshots/03-receipt-wall.png)

同类报错小票按根因自动叠成一摞（×N），每张附「吃一堑长一智」复盘卡片，右侧实时渲染根因账本。

![吃一堑长一智小票墙与复盘账本](./docs/screenshots/07-lessons-learned-wall.png)

### 4. 420px 窄轨 HUD 伴随条
自己写代码或写文章时，把 Raya 缩成一条 `420px` 零溢出侧边伴随条：只把需要你拍板（`P0`）和验收（`P1`）的事蹦出来，后台运行中的 `P2` 静默折叠，绝不打断心流。

![420px 窄轨 HUD](./docs/screenshots/04-narrow-hud.png)

### 5. 本地知识星图（Propose-Only 沉淀机制）
支持千级 Markdown 节点与 `[[双链]]` 60fps 丝滑渲染（下图为真实本地千级节点知识库运行实拍）。严格执行 **Propose-Only 铁律**：AI 只能提交提案草稿，经你人工确认后才会写入正式知识库。

![真实环境 Wiki 知识星图](./docs/screenshots/06-wiki-starmap-real.png)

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
