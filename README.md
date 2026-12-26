<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img alt="SuperAgent Studio" src="./assets/banner-light.svg" width="660" />
  </picture>
</p>

<p align="center">
  <strong>基于 SuperAgent 原型理念扩展的多项目 AI 研发总控台、DSH 可视化控制台与执行器 Hub</strong>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.19%2B%20%2F%2024%2B-339933?logo=node.js&logoColor=white" alt="Node.js ^22.19.0 or >=24.0.0" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.7" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-18.3.1-61DAFB?logo=react&logoColor=black" alt="React 18.3.1" /></a>
  <a href="#环境要求"><img src="https://img.shields.io/badge/Platform-Windows%20(WSL2)%20%7C%20Linux%20%7C%20macOS-informational" alt="Platform" /></a>
  <a href="#cli-与-mcp-接入"><img src="https://img.shields.io/badge/MCP-stdio%20%26%20Streamable%20HTTP-6942b7" alt="MCP Server" /></a>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="./README.en.md">English</a>
</p>

<p align="center">
  <img src="./assets/screenshots/studio-tour.gif" alt="SuperAgent Studio 与 DSH / SuperAgent 协同运行导览" width="100%" />
</p>

---

## 项目简介

**SuperAgent Studio** 参考并扩展自 DeepSeek Harness 团队开源的 **`dsh-superagent` 原型插件**，是面向本机与自托管环境的多项目 AI 研发总控台与 Execution Hub。

在原生 **DeepSeek Harness (`dsh`)** 中，**SuperAgent** 作为一个插件运行在单个 DSH Profile 里，负责守护一个代码仓库。当团队或个人需要并行托管多个项目、接入多种外部执行器（Claude Code / Codex / OpenCode / Gemini CLI 等）并保证长期无人值守的消息可靠性时，单纯依靠单个研究原型会面临大量手工运维与边界问题。

SuperAgent Studio 将这一模式工程化为完整的三层体系：

- **DSH（DeepSeek Harness）**：底层智能体宿主运行时与 Web 会话环境（每个项目一个隔离 Profile）；
- **SuperAgent（`dsh-superagent` 插件）**：**嵌入 DSH** 的项目级主动编排插件，负责监听、评估、建单、派工、审查与原路回复；
- **SuperAgent Studio**：统筹多个 DSH Profile + SuperAgent 实例的控制面，提供全局流转地图、共享资源与模板、执行器 Hub、全局智能体审批、CLI 与 MCP 服务端。

> **适用范围与定位**：SuperAgent Studio 定位为单用户本机 / 自托管运维控制台，并非多租户 SaaS。控制台与 Execution Hub 共用监听地址和端口，默认仅监听 `127.0.0.1:3090`。

---

## 目录

- [什么是 SuperAgent](#什么是-superagent)
- [与 SuperAgent 原型插件的关系及扩展](#与-superagent-原型插件的关系及扩展)
- [核心能力](#核心能力)
- [界面预览](#界面预览)
- [系统架构](#系统架构)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [CLI 与 MCP 接入](#cli-与-mcp-接入)
- [安装、更新与源码开发](#安装更新与源码开发)
- [安全与运行边界](#安全与运行边界)
- [文档导航](#文档导航)
- [参与贡献](#参与贡献)
- [致谢与许可证](#致谢与许可证)

---

## 什么是 SuperAgent

**SuperAgent** 不只是一个对话机器人，而是一套面向软件研发协作的**主动式编码智能体工作范式**。它遵循上游原型插件 [000 Philosophy](packages/superagent/docs/000-philosophy.md) 的核心原则：

> **尽可能少占用人类注意力，尽可能创造更多价值。**
>
> （Take as little human attention as possible, and give as much value as possible.）

这意味着：

- **只在被明确请求或书面规则允许时行动**：请求必须直接指向智能体，并来自团队授权名单或已开放的会话；
- **只在需要人类决策或有可用结果时开口**：接单确认一次，执行期间保持静默，结果就绪、遇到阻塞或无法完成时再结构化汇报并原路回复（例如提交 PR 并关联原讨论）；
- **按影响而非工作量决定何时停下**：局部改动直接推进到可审查产物，涉及设计决策则提出一个具体问题等待人类确认；
- **诚实汇报**：草稿标明未完成，失败如实报告，不绕过权限或控制面约束。

### 核心领域概念与工作流

```mermaid
flowchart LR
    Source["Source 消息来源<br/>GitHub / 飞书 / 钉钉 / Studio 助手"] --> Thread["Thread 触发与线程"]
    Thread -- "已有订阅" --> Worker["Executor & Worktree<br/>内置 DSH / 远程 CLI"]
    Thread -- "新请求" --> Eval["Evaluation & Policy<br/>主会话研判与授权"]
    Eval --> Ticket["Ticket 工单<br/>排队 · 执行 · 阻塞 · 待人工"]
    Ticket --> Worker
    Worker --> Review["Report & Review<br/>Commit / PR / CI / 验收"]
    Review --> Reply["原路回复 & Watchdog 守护"]
```

| 概念 | 含义说明 |
| --- | --- |
| **Source（消息来源）** | 统一的外部事件入口，如 GitHub（Issue / PR / 评论）、飞书（群聊 / `@` / 私聊）、钉钉，以及本项目新增的 `Studio` 总控助手来源。 |
| **Evaluation & Policy（评估与授权）** | 根据允许名单、来源规则与项目提示词，判断一条消息是否构成合法任务；未授权或主动发现类规则可先以「仅观察」模式运行。 |
| **Thread & Subscription（线程与订阅直通）** | 将连续追问绑定到原会话线程；一旦已有 Worker 订阅该线程，后续补充需求直接路由给该 Worker，避免重复建单。 |
| **Ticket（工单）** | 获授权任务的结构化生命周期对象，记录来源、执行基线分支、关联 PR、CI 状态、当前阶段（待处理 / 执行中 / 待人工 / 已结束）。 |
| **Executor & Workspace（执行器与隔离工作区）** | 每个工单在独立的 git worktree 与会话中执行，可路由至内置 DSH Session Worker、本机 CLI，或远程 AgentHost 节点上的 Claude Code / Codex / OpenCode / Gemini CLI。 |
| **Report & Review（报告与审查）** | Worker 通过结构化工具（如 `orchestrator_report`）回报进度、产物、Commit 与验收依据，经审查和基线校验后向用户交付结果或 PR。 |
| **Watchdog（巡检与守护）** | 持续监测卡住的工单、主会话异常及「已完成但未回复用户」（`report_unanswered`）的结果，确保长期无人值守时不会悄无声息地漏掉交付。 |

---

## 与 SuperAgent 原型插件的关系及扩展

本项目**参考并基于 DeepSeek Harness 团队开源的 `dsh-superagent` 研究原型**（MIT License）演进。我们在保留其核心领域模型（Source / Policy / Ticket / 订阅直通 / DSH Cordis 插件形态）的基础上，针对多项目协作、远程混合执行与长期稳定运维做了系统性扩展：

| 维度 | 上游 `dsh-superagent` 原型 | 本项目（SuperAgent Studio）的扩展 |
| --- | --- | --- |
| **项目与隔离规模** | 单个 DSH Profile 管理单个 GitHub 仓库 | 多项目隔离 Profile 并行托管，自动检测仓库 / 飞书群 / 端口 / 目录冲突，并提供全局流转地图与跨项目监控 |
| **消息来源与交互** | GitHub 与可选飞书 | 保留原插件来源机制并新增钉钉及 `Studio` 独立来源（总控助手跨项目派单）；飞书支持长连接 Stream 模式与交互审批卡片 |
| **配置与管理体验** | 主要通过 `SETUP.md` 由编码智能体引导配置并维护配置文件 | 提供完整可视化 Web 控制台（项目向导、GitHub Device Flow / PAT、飞书身份、模型与 API Key 分离、技能 / MCP / 9,000+ 插件市场索引） |
| **执行器与调度** | 以 DSH 会话 Worker 为主 | 新增 **Execution Hub** 与独立 **`@superagent-studio/agent-host`**，统一管理内置 DSH、本机 CLI / ACP 与远程执行节点，按项目路由与限流 |
| **可靠性与运维** | 研究原型形态 | 强化 Watchdog 巡检与未回复结果补偿、SSE 持久化消费确认与 Outbox 重试、来源授权一致性校验、升级互斥与原子回滚 |
| **生态与效率工具** | 单项目插件 Web 面板 | 内嵌真实 DSH 运行面板与原生主会话，并新增**全局智能体抽屉**（分级审批）、**开发模板（Scaffolds）**、**存储空间逐级下钻监测** |
| **开放接口** | 面向 DSH 宿主内部使用 | 新增 `superagent-studio` 运维 CLI 与 **`stdio` / Streamable HTTP MCP 服务端**（`ssm_` 分权令牌） |
| **工程架构与分发** | 单一插件研究仓库 | 拆分 `contracts` / `core` / `superagent` / `studio` / `agent-host` monorepo，Studio 正式包绑定匹配版本的 `dsh-superagent` 运行包统一交付 |

---

## 核心能力

| 模块 | 能力说明 |
| --- | --- |
| **全局流转地图** | 默认首页呈现「Studio 总控链路」与「项目直连来源」双路拓扑，支持全屏铺满、项目筛选、Watchdog 状态及深色 / 浅色主题。 |
| **多项目与 Profile 管理** | 按仓库派生隔离 Profile（独立端口、状态目录、仓库 clone、会话与工作区），支持启停、重启、归档与资源冲突拦截。 |
| **内嵌 DSH 与 SuperAgent** | 项目内直接内嵌真实的 DSH 运行面板（左侧 `Superagent` 插件即开即用）、原生主会话、工单列表与多执行器工作区。 |
| **全局智能体与 IM 审批** | 跨项目诊断、查询与任务派发；风险操作经审批卡片在网页端或飞书长连接机器人确认执行，支持无头页面截图。 |
| **开发模板（Scaffolds）** | 内置 `Rust / Tauri` 与 `React + Node` 外壳（均含 `AGENTS.md`）；16:10 封面画廊、Git / ZIP / 现有项目脱敏提炼、目录懒加载与语法高亮源码树、变量预览与空仓安全初始化。 |
| **执行器与远程节点** | 统一管理内置 DSH Worker、本机 CLI / ACP 与远程 AgentHost 节点，实时发现节点与可用 Provider。 |
| **存储空间监测** | 第一期只读统计主机运行根与在线远程节点占用，按「项目 → 机器 → 分类 → Worktree 明细」逐级下钻，共享镜像与硬链接去重并标识可回收的干净 Worktree。 |
| **共享模型与插件市场** | 集中维护模型 Provider、技能、MCP 服务与 DSH 插件市场索引，一次配置按需同步至多个项目。 |
| **CLI 与 MCP 服务端** | 统一运维 CLI 与 `stdio` / `POST /mcp`（Streamable HTTP）服务端，`read`（13）/ `dispatch`（16）/ `ops`（19）三档分权。 |

---

## 界面预览

> 以下截图采集自本地真实运行环境（已自动脱敏私有 IP、群聊 ID 与访问令牌）。

### 全局流转地图（默认首页 · 深色 / 浅色自适应）

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/screenshots/flow-map-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/screenshots/flow-map-light.png" />
    <img alt="全局流转地图" src="./assets/screenshots/flow-map-light.png" width="100%" />
  </picture>
</p>

<details>
<summary>展开查看浅色与深色主题对比</summary>

| 浅色主题 | 深色主题 |
| --- | --- |
| ![全局流转地图 - 浅色](./assets/screenshots/flow-map-light.png) | ![全局流转地图 - 深色](./assets/screenshots/flow-map-dark.png) |

</details>

### 深入项目：SuperAgent 嵌入 DSH 协同运行

下面组图展示了 **SuperAgent 插件如何直接嵌入 DeepSeek Harness (`dsh`)**，并由 Studio 统一调度工单、多执行器工作区与原生主会话：

#### 内嵌真实 DSH 运行面板（SuperAgent 插件）

左侧 DSH 菜单直接加载 **`Superagent` 插件**，右侧实时展示该项目内的消息来源、触发线程、订阅直通、主会话研判、工单路由与执行器池。

![内嵌 DSH 运行面板与 SuperAgent 插件](./assets/screenshots/project-dsh-panel.png)

#### 项目概览与多执行器工作区

| 项目概览（SuperAgent 实时执行流） | 多执行器工作区（内置 DSH / Claude Code / OpenCode） |
| --- | --- |
| ![项目概览](./assets/screenshots/project-overview.png) | ![多执行器工作区](./assets/screenshots/project-workspaces.png) |

#### SuperAgent 工单闭环与原生主会话

| 工单列表（多来源 · PR · CI 状态） | 原生 `dsh-superagent` 主会话 |
| --- | --- |
| ![工单列表](./assets/screenshots/project-tickets.png) | ![原生 DSH 主会话](./assets/screenshots/project-dsh-session.png) |

### 全局智能体与操作审批

在任意页面呼出右侧抽屉进行跨项目诊断与调度；需要人工确认的操作会生成结构化审批卡片，并可与飞书交互卡片同步。

![全局智能体与操作审批](./assets/screenshots/assistant-drawer.png)

### 多项目管理与远程执行器

| 全部项目 | 远程执行器与节点（Execution Hub） |
| --- | --- |
| ![全部项目](./assets/screenshots/projects.png) | ![远程执行器与节点](./assets/screenshots/execution-hub.png) |

### 开发模板（Scaffolds）

提供 16:10 应用外壳封面画廊、全高自适应源码查看器（目录懒加载、默认折叠、矢量文件图标、语法高亮、粘性行号与 `{{var}}` 模板变量高亮）以及导入 / 提炼弹窗。

![开发模板封面画廊](./assets/screenshots/scaffolds-gallery.png)

| 源码树与语法高亮 | 导入或提炼开发模板 |
| --- | --- |
| ![开发模板详情与源码高亮](./assets/screenshots/scaffolds-detail.png) | ![导入或提炼开发模板弹窗](./assets/screenshots/scaffolds-import.png) |

### 存储空间监测与 MCP 服务端接入

| 存储空间逐级下钻统计 | MCP 接入与分权配置 |
| --- | --- |
| ![存储空间监测](./assets/screenshots/storage.png) | ![MCP 服务端接入](./assets/screenshots/mcp-settings.png) |

### 共享模型与插件市场

| 共享模型与 Provider | DSH 插件市场 |
| --- | --- |
| ![共享模型与 Provider](./assets/screenshots/models.png) | ![DSH 插件市场](./assets/screenshots/plugins.png) |

---

## 系统架构

```mermaid
flowchart TD
    User["Web 浏览器 / 飞书机器人"] --> Studio
    AI["外部 AI 工具 (Cursor / Claude / Codex / Antigravity)"] -- "stdio / Streamable HTTP (POST /mcp)" --> Studio
    CLI["superagent-studio CLI"] --> Studio

    subgraph Studio["packages/studio — 控制面与 Execution Hub"]
        Web["React 控制台 (src/web)"]
        API["HTTP API / SSE / MCP (src/server)"]
        Assistant["全局智能体 & 审批中心"]
        Hub["Execution Hub"]
        Scaffolds["开发模板引擎"]
        Web <--> API
        Assistant --> API
        API --> Hub
        API --> Scaffolds
    end

    API -- "本机 / WSL2 运行根" --> DSH["DSH Profiles（宿主运行时）"]
    DSH -- "加载 Cordis 插件" --> SA["packages/superagent (dsh-superagent)"]
    SA --> Core["packages/core 工单 · 授权 · 派工 · 验收"]
    Hub -- "WebSocket" --> Nodes["packages/agent-host 远程执行节点 (CLI / ACP Providers)"]
```

### Monorepo 包结构

| 路径 | 当前版本 | 职责 | 发布方式 |
| --- | --- | --- | --- |
| `packages/studio` | `0.4.0` | Studio Web 控制台、Execution Hub、MCP 服务端、`superagent-studio` CLI 与正式包 | `@superagent-studio/studio`（携带匹配版本的 SuperAgent 运行包） |
| `packages/agent-host` | `0.3.0` | 独立 AgentHost 运行时、本地 CLI 管理界面与 Provider 适配器 | `@superagent-studio/agent-host`（独立版本与发布流程） |
| `packages/superagent` | `0.2.0` | 基于上游原型演进的 `dsh-superagent` 编排插件与 DSH 宿主适配层 | 随 Studio 正式包分发，不单独发布 |
| `packages/core` | — | 宿主无关的 Ticket、Assignment、Policy、Engine 领域核心 | 内部包，随编排插件构建 |
| `packages/contracts` | — | 共享执行协议、远程通信、Git 策略与配置契约 | 构建时内联，不单独发布 |
| `references/` | — | 上游历史原型与只读基线快照 | 仅供对照，不作为开发入口 |

Studio 的运行状态与源码目录分离，默认运行根为 `~/.superagent-studio`（Windows 宿主机模式下桥接至所选 WSL 发行版）。

---

## 环境要求

### 宿主机

| 项目 | 要求 |
| --- | --- |
| **Node.js** | `^22.19.0` 或 `>=24.0.0`（推荐 Node 22 / 24 LTS） |
| **包管理器（源码开发）** | 仓库根目录固定 `pnpm@10.33.2` |
| **Windows** | 使用 WSL 运行根时需安装 WSL2 与 Linux 发行版（如 `Ubuntu-22.04`） |
| **Linux / macOS** | 可直接作为宿主机运行并按需提供 DSH 运行环境 |

### 运行时依赖

- `git`：用于仓库 clone、工作区管理、Git 开发模板导入与空仓初始化；
- `python3`：用于部分 Profile 运行脚本及随包安装校验；
- 远程执行节点需部署 `@superagent-studio/agent-host` 及对应的 CLI Provider；
- 无头页面截图能力需运行环境具备 Chromium / 中文字体。

---

## 快速开始

### 方式一：通过 npm 全局安装（推荐）

对应版本发布至 npm registry 后执行：

```sh
npm install -g @superagent-studio/studio
superagent-studio start --open
```

或使用 `npx` 临时启动：

```sh
npx --yes --package @superagent-studio/studio@latest -- superagent-studio start --open
```

启动后终端会输出本地访问地址（默认 `http://127.0.0.1:3090/?token=...`）。请妥善保管访问令牌，不要将完整带 token 的链接贴到公开渠道或截图中。

### 方式二：从源码运行

在 monorepo 根目录执行：

```powershell
pnpm install
pnpm studio:build
pnpm studio:start
```

如需后台托管构建与启动：

```powershell
pnpm studio:build:start
pnpm studio:stop
```

### 首次初始化步骤

1. 打开启动日志提供的本地 Studio 地址；
2. 进入 **管理 → 环境与更新**，按安装引导初始化运行根与工具链；
3. 进入 **资源 → 模型** 配置 Provider 与 API Key，进入 **管理 → 身份与渠道** 配置 GitHub / 飞书身份；
4. 可在 **资源 → 开发模板** 选择外壳模板或导入自定义模板，联动跳转新建项目；
5. 通过 **项目 → 新建项目** 派生隔离 Profile，按需在 **资源 → 执行器** 接入远程 AgentHost 节点。

---

## CLI 与 MCP 接入

### 常用运维 CLI

```sh
# 运行状态与环境体检
superagent-studio status --json
superagent-studio doctor --json

# 项目运维
superagent-studio project list
superagent-studio project restart <project> --json
superagent-studio project tickets <project> --state open --limit 20
superagent-studio project logs <project> --lines 200

# 任务派发与追问
superagent-studio dispatch send --project <project> --title "标题" --text "任务目标与验收条件"
superagent-studio dispatch followup --project <project> --dispatch <dispatchId> --text "补充要求"

# 开发模板、执行器与存储
superagent-studio scaffold list --json
superagent-studio scaffold check-tools <scaffoldId> --json
superagent-studio executor list --json
superagent-studio storage status --json
```

### MCP 服务端（Cursor / Claude Desktop / Codex / Antigravity）

Studio 支持三档最小权限范围（工具数量按权限累加）：

- `read`（13 个工具）：只读状态、项目、工单、线程、日志、模板、执行器、存储与体检信息；
- `dispatch`（16 个工具，本机 `stdio` 默认）：在 `read` 基础上增加任务派发、追问及提案提交（高危操作进入人工审批队列）；
- `ops`（19 个工具）：在 `dispatch` 基础上增加项目启停/重启、工单操作与空间扫描。

**本机 `stdio` 配置：**

```json
{
  "mcpServers": {
    "superagent-studio": {
      "command": "superagent-studio",
      "args": ["mcp"]
    }
  }
}
```

**远程 Streamable HTTP（`POST /mcp`）令牌管理：**

```sh
superagent-studio token create --label "cursor-remote" --scope dispatch
superagent-studio token list
superagent-studio token revoke <tok_id>
```

远程客户端可直接连接 `http://<Studio地址>/mcp`（请求头携带 `Authorization: Bearer ssm_...`），或使用本机 `stdio` 代理模式接入。完整参数说明见 [CLI 与 npm 分发](packages/studio/docs/cli.md)。

---

## 安装、更新与源码开发

### 版本更新说明

- Studio 正式发布标签为 `superagent-studio@vX.Y.Z`；独立 AgentHost 使用 `agent-host@vX.Y.Z`。
- `superagent-studio update` 仅下载并校验目标版本与匹配的运行包，不自动停止任何 Profile；待用户停止所有运行中或具有自动恢复意图的 Profile 后，通过同入口 `superagent-studio start` 完成切换或失败回滚。
- 源码模式不会被正式自更新流程替换开发工作树中的运行包。

### 常用开发命令

```powershell
# 按包验证与构建
pnpm --filter @superagent-studio/studio typecheck
pnpm --filter @superagent-studio/studio test
pnpm --filter @superagent-studio/studio run build
pnpm hub:test

# 仅开发前端界面时启动 Vite dev server
pnpm --filter @superagent-studio/studio dev

# 构建独立 AgentHost
pnpm agent-host:build
```

Windows + WSL2 源码调试细节见 [Windows 与 WSL 本地开发](packages/superagent/docs/windows-wsl.md)。

---

## 安全与运行边界

- **默认本机监听**：控制台与 Execution Hub 默认绑定 `127.0.0.1:3090`。如需局域网访问，请在 **管理 → 服务器配置** 显式配置监听地址并配合防火墙策略；绑定 `0.0.0.0` 时客户端应使用实际网卡 IP 连接。
- **凭据与令牌隔离**：访问令牌、模型 API Key、GitHub / 飞书凭据与 MCP 分权令牌（磁盘仅保存 SHA-256 摘要）严禁提交至 Git 仓库、公开工单或日志截图。
- **MCP 边界防护**：`/mcp` 默认拒绝跨源浏览器 `Origin` 请求，且分权令牌无法访问管理台 Cookie 或令牌管理接口；跨不可信网络部署请配置反向代理 TLS。
- **端口转发风险提示**：Windows / WSL TCP 转发默认关闭，仅支持绑定具体私网网卡 IP（拒绝 `0.0.0.0` / `::` 且不提供来源鉴权），启用前请确认防火墙边界。
- **模板与初始化安全**：开发模板导出会自动过滤 `.git`、`node_modules`、`target`、`dist`、`.env` 与常见私钥文件；空仓初始化前强制以 `git ls-remote` 校验目标无提交记录，且绝不自动执行模板内脚本。

---

## 文档导航

| 主题 | 文档 |
| --- | --- |
| 产品蓝图与架构演进 | [SuperAgent Studio 蓝图](docs/architecture/superagent-studio-blueprint.md) |
| SuperAgent 理念与设计文档 | [000 Philosophy](packages/superagent/docs/000-philosophy.md) · [SuperAgent README](packages/superagent/README.md) |
| 仓库结构与包边界 | [Repository Structure](docs/architecture/repository-structure.md) |
| CLI、MCP 与端口转发 | [CLI 与 npm 分发](packages/studio/docs/cli.md) |
| Execution Hub 与路由 | [Execution Hub](packages/studio/docs/execution-hub.md) |
| Profile 生命周期与恢复 | [Profile 恢复](packages/studio/docs/profile-recovery.md) |
| 发布与版本规范 | [发版指南](docs/releasing.md) · [Studio 发布流程](packages/studio/docs/release-workflow.md) |
| Windows 与 WSL 本地开发 | [Windows 与 WSL 本地开发](packages/superagent/docs/windows-wsl.md) |
| 工具链与术语 | [Toolchain](docs/toolchain.md) · [Terminology](docs/terminology.md) |
| 子包文档 | [AgentHost README](packages/agent-host/README.md) · [Studio README](packages/studio/README.md) · [Core README](packages/core/README.md) |

---

## 参与贡献

欢迎通过 Issue 或 Pull Request 反馈问题与提交改进。提交前建议：

1. 在改动对应包内运行 `typecheck`、相关单元测试与构建检查；
2. 避免将本地运行根数据、测试凭据或带令牌的截图提交至仓库；
3. 涉及版本发布时遵循 [Changesets 说明](docs/changesets.md) 与 [发版指南](docs/releasing.md)。

---

## 致谢与许可证

- **原型致谢**：本项目参考并基于 DeepSeek Harness 团队开源的 **`dsh-superagent`** 研究原型演进，衷心感谢原作者团队在主动式编码智能体领域的设计与实践。
- **开源协议**：本仓库基于 **[MIT License](./LICENSE)** 开源（`Copyright (c) 2026 yaolonga`）；其中 `packages/superagent` 保留上游原型插件原始版权声明与 MIT 协议文本（见 [packages/superagent/LICENSE](./packages/superagent/LICENSE)，`Copyright (c) 2026 DeepSeek Harness Team`）。
