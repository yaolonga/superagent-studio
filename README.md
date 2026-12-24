<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img alt="SuperAgent Studio" src="./assets/banner-light.svg" width="660" />
  </picture>
</p>

<p align="center">
  <a href="./packages/studio/LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.19%2B%20%2F%2024%2B-339933?logo=node.js&logoColor=white" alt="Node.js ^22.19.0 or >=24.0.0" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.7" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-18.3.1-61DAFB?logo=react&logoColor=black" alt="React 18.3.1" /></a>
  <a href="#架构概览"><img src="https://img.shields.io/badge/Platform-Windows%20(WSL2)%20%7C%20Linux%20%7C%20macOS-informational" alt="Platform" /></a>
</p>

<p align="center"><strong>简体中文</strong></p>

# SuperAgent Studio

**SuperAgent Studio** 是面向本机和自托管环境的可视化项目控制台与执行器 Hub。它把 DSH Profile、SuperAgent 工作流、模型与机器人身份、执行器和运行环境集中到一个 Web 管理界面，帮助你在同一台机器上隔离管理多个项目，并将任务路由到本机或远程执行器。

Studio 的唯一源码、开发和正式发布入口是本仓库 monorepo。正式 npm 包为 `@superagent-studio/studio`，CLI 命令为 `superagent-studio`。Studio 正式包携带与自身匹配的 `dsh-superagent` 运行包，并通过 npm 依赖调用 AgentHost 的公开 CLI；SuperAgent 不再单独发布或更新。独立 `@superagent-studio/agent-host` 产品仍保留自己的版本与发布流程。

> **适用范围：** Studio 是单用户运维控制台，不是多租户 SaaS。Studio 控制台与 Execution Hub 共用监听地址和端口，默认只监听本机 `127.0.0.1:3090`。Profile 的运行语义由 DSH 和 `dsh-superagent` 提供；外部 CLI 和远端节点执行由 AgentHost 支持。

## 目录

- [为什么使用 SuperAgent Studio](#为什么使用-superagent-studio)
- [核心能力](#核心能力)
- [架构概览](#架构概览)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [Studio 安装与更新](#studio-安装与更新)
- [源码开发](#源码开发)
- [安全与运行边界](#安全与运行边界)
- [文档导航](#文档导航)

## 为什么使用 SuperAgent Studio

在 DeepSeek Harness (`dsh`) 中运行 SuperAgent 时，一个 Profile 通常对应一个项目。要在同一台机器管理多个代码仓库，传统方式需要手动创建多个隔离 Profile，并分别处理端口、目录、模型、GitHub/飞书身份、插件和执行目标，还要避免 Profile 之间争用仓库、群聊或其它共享资源。

SuperAgent Studio 将这些日常操作集中起来：

- 从项目仓库创建隔离的 Profile，并统一查看各项目运行状态；
- 以表单维护共享模型、Provider 和机器人身份，按需同步到多个 Profile；
- 管理插件库、本机 CLI 与远程执行器；
- 检查运行环境、连接状态和版本，减少手工排查；
- 通过一个受保护的本地 Web 控制台管理本机与 WSL 运行环境。

## 核心能力

### 多项目与 Profile 管理

- 按项目创建隔离 Profile，管理独立端口、状态目录、仓库 clone、会话和工作区。
- 在「项目」中查找、启停和归档项目，查看跨项目监控；在「工作台」查看运行总览和待办。
- 检查跨 Profile 的仓库、飞书群、clone 目录、端口和宽泛消息匹配策略冲突。
- 在项目内查看原生 DSH 主会话、全局流转、工单和工作区，也可以打开完整运行面板。见 [工作台与项目](packages/studio/README.md#工作台与项目)。

### GitHub、飞书与项目身份

- 通过向导配置 GitHub 机器人身份，支持浏览器 Device Flow 或 Personal Access Token，并可检查目标仓库写入权限。
- 集中配置飞书机器人身份，在各 Profile 中选择群聊、接收策略和名单同步群。
- 在项目表单中维护仓库、分支和允许名单，避免在多个配置文件中重复手工编辑。

> GitHub、飞书等第三方凭据会影响外部账号或项目的访问能力。请只授予完成任务所需的权限，并将凭据保存在 Studio 的本地受保护配置中。

### 插件库与运行包

- 从 DSH 插件市场索引检索并管理插件，也支持 npm 包、本地 `link:` 目录和压缩包。
- 将共享插件库中的内容用于新 Profile，或按需同步到已有 Profile；同步不会静默重启正在运行的服务。
- Studio 正式包包含匹配版本的 `dsh-superagent` 运行包。安装和更新 Studio 时不需要另外克隆或构建 SuperAgent 仓库，也不提供独立插件 Release、分支升级或回滚流程。

### 模型与 Provider

- 集中配置常用模型 Provider 和模型列表，并将共享设置同步到多个 Profile。
- Provider API Key 与非敏感模型配置分开保存；需要时可对单个 Profile 设置覆盖项。
- 支持从 Provider 的模型接口读取可用模型，以减少手工维护模型名称。

### 执行器与远程节点

- 管理内置 DSH Worker、已安装的本地 CLI，以及可用的 ACP 执行器。
- 发现并管理远程 AgentHost 节点，将任务路由到可用的节点和 Provider。
- 执行候选来自本地可用运行时及在线且存在可用 Provider 的节点；Hub 清单用于发现，不等同于可执行连接证明。
- Profile 的 remote listener、连接开关和接入凭据继续由现有 Orchestrator 设置管理，不在通用 Studio 中复制一套配置。

### 环境检查与更新

- 检查工具链、Profile、身份、模型配置、执行器连接和工作区等常见运行条件。
- 从 GitHub Release 或 npm 准备正式 Studio 版本更新。
- Studio 与匹配的 SuperAgent 运行包作为整体验证、切换或回滚；独立 AgentHost 仍可按自己的发布流程单独管理。

## 架构概览

```text
┌─────────────────────────────────────────────────────────────┐
│ SuperAgent Studio                                             │
│                                                               │
│  packages/studio       Web 控制台、CLI、HTTP API、Execution Hub│
│  packages/contracts     共享协议、配置和执行契约               │
│  packages/core          工单、授权、派工和验收领域逻辑         │
│  packages/superagent    SuperAgent 编排、执行路由和 DSH 适配层  │
│  packages/agent-host    独立 AgentHost 产品与远端执行节点       │
└─────────────────────────────────────────────────────────────┘
                  │                         │
                  │ 本机 / WSL 运行环境      │ WebSocket / Hub
                  ▼                         ▼
       ┌──────────────────┐        ┌──────────────────┐
       │ DSH Profiles     │        │ AgentHost 节点   │
       │ 项目、插件、会话  │        │ CLI Providers    │
       └──────────────────┘        └──────────────────┘
```

### Monorepo 包布局

| 路径 | 职责 | 发布方式 |
|---|---|---|
| `packages/contracts` | 共享执行协议、远程通信、Git 策略和配置契约 | 构建时内联，不单独发布 |
| `packages/core` | SuperAgent 插件使用的工单、授权、派工和验收领域逻辑 | 内部包，随编排插件构建 |
| `packages/studio` | Studio Web 管理台、Execution Hub、`superagent-studio` CLI 和正式包 | `@superagent-studio/studio`，统一携带匹配的 SuperAgent 运行包 |
| `packages/superagent` | `dsh-superagent` 编排、执行和 DSH 宿主适配 | 随 Studio 正式包分发，不单独发布插件 |
| `packages/agent-host` | 独立 AgentHost 运行时、CLI 管理界面和 Provider 适配器 | `@superagent-studio/agent-host` 独立发布 |
| `references/` | 旧仓库历史快照和只读基线 | 不作为开发入口 |

Studio 的运行状态与源码分离。默认运行根为 `~/.superagent-studio`；Windows 宿主机通常将其放在所选 WSL 发行版中。运行根会保存本地配置、状态、工具链、Profile 数据、归档和随包安装的运行包。请勿将本地运行状态或凭据提交到源码仓库。

## 环境要求

### 宿主机

| 项目 | 要求 |
|---|---|
| Node.js | `^22.19.0` 或 `>=24.0.0`；与所有包的 `engines` 一致，推荐 Node 22/24 LTS |
| Windows | 运行 WSL 环境时需要安装 WSL2 和 Linux 发行版，例如 `Ubuntu-22.04` |
| macOS / Linux | 可直接作为 Studio 宿主机；按需提供 DSH 运行环境 |

### Profile 运行环境

- `python3`：用于部分 Profile 服务脚本。
- `git`：在操作项目仓库、clone 和工作区时需要；不属于 Studio 正式包安装或更新依赖。
- Studio 随初始化安装受管理的 Node.js、DSH CLI 和相关工具链。
- GitHub CLI、飞书 CLI 等按使用场景启用；具体安装位置和隔离方式见安装向导与包文档。
- AgentHost 远程节点需安装相应产品及可用的 CLI Provider，并完成 Hub/节点连接配置。

版本号、可选工具和平台细节会随包更新；部署前以当前包清单和对应运行向导为准，不要将历史 README 中的版本号当作永久锁定值。

## 快速开始

### 通过 npm 使用正式包

对应版本已发布到 npm 后，在宿主机终端运行：

```sh
npm install -g @superagent-studio/studio
superagent-studio start --open
```

Studio 默认监听 `127.0.0.1:3090`。启动日志会给出带访问令牌的本地地址；保持令牌私密，不要把完整地址贴到公开渠道。

临时运行或安装固定版本可使用：

```sh
npx --yes --package @superagent-studio/studio@latest -- superagent-studio start --open
npm install -g @superagent-studio/studio@0.3.2
```

示例版本仅用于展示命令格式，实际可用版本取决于 npm registry 中已发布的版本。

### 首次初始化

1. 打开启动日志提供的本地 Studio 地址。
2. 进入「环境 → 安装引导」，按页面提示初始化运行根和所需工具链。
3. 在「共享模型」中配置 Provider 和模型；在「机器人身份」中配置 GitHub 或飞书身份。
4. 使用「新建 Profile」为项目选择仓库、模型和执行器，然后检查新 Profile 的运行状态。
5. 如需远程执行，配置 AgentHost 节点及其 Provider，再在项目侧配置执行目标和路由规则。

Studio 不会自动迁移所有旧 Profile 配置。复用旧数据前，先检查包内 Profile 文档和项目的 `project.json` 格式，确认仓库、消息来源与执行路由字段符合当前版本。

### 从源码运行

开发者需在本 monorepo 根目录安装依赖并显式构建：

```powershell
pnpm install
pnpm studio:build
pnpm studio:start
```

`pnpm studio:build` 构建 Studio 与其随包运行时，`pnpm studio:start` 启动源码模式服务。Windows 下 Studio 会按配置连接 WSL 运行环境；不需要把 Studio 包目录当作独立仓库安装。

## Studio 安装与更新

### 正式包分发

- Studio npm 包：`@superagent-studio/studio`，CLI：`superagent-studio`。
- Studio GitHub Release 标签：`superagent-studio@vX.Y.Z`。
- Studio 与匹配版本的 SuperAgent 运行包使用同一个已验证的 `.tgz` 发布和更新。
- 独立 AgentHost 使用自己的 `agent-host@vX.Y.Z` 标签和发布工作流。

### 更新前的重要事项

- 用户必须先停止所有正在运行或具有自动恢复意图的 Profile；更新器不得代为停止 Profile 或清除恢复意图。
- `superagent-studio update` 只准备目标版本。通过同一个 `superagent-studio start` 入口启动时才切换。
- 启动器只有在新版 Studio 和匹配运行包都就绪后才整体提交；启动失败时应一起回滚。
- 涉及数据库或其它持久化格式迁移时，回滚必须同时恢复与旧运行时代码兼容的更新前快照。
- 源码模式的正式自更新不会替换开发工作树中的运行包。

Studio 自更新只负责 Studio 正式包及其匹配运行包，不等于远程 AgentHost 部署，也不代表远端机器已经迁移。远端发布与部署需要独立检查和明确授权。

## 源码开发

本仓库是唯一的开发、构建、测试和发布入口。使用根目录固定的 `pnpm@10.33.2`；`references/` 仅供只读对照，不要直接修改其中内容。

```powershell
# 安装并构建
pnpm install
pnpm studio:build

# 运行 Studio
pnpm studio:start

# 构建并托管启动 / 停止 Studio
pnpm studio:build:start
pnpm studio:stop

# 按包验证
pnpm --filter @superagent-studio/studio typecheck
pnpm --filter @superagent-studio/studio test
pnpm hub:test

# 需要构建独立 AgentHost 时
pnpm agent-host:build
```

完整工作区构建为 `pnpm build`，全量测试为 `pnpm test`；这两项范围较大，应按改动选择，而不是每次都无差别运行。Windows/WSL 下的源码构建和运行包同步方式见 [Windows 与 WSL 本地开发](packages/superagent/docs/windows-wsl.md)。私有节点部署参数不属于仓库共享配置。

修改 Studio 页面时可单独启动 Vite 开发服务：

```sh
pnpm --filter @superagent-studio/studio dev
```

具体的构建、测试、端口转发和部署参数见 [Windows 与 WSL 本地开发](packages/superagent/docs/windows-wsl.md) 与 [CLI 与 npm 分发](packages/studio/docs/cli.md)。

## 安全与运行边界

- **监听范围：** 默认仅监听本机。需要局域网访问时，应在「系统 → 服务器配置」中明确设置地址，理解所有可达客户端都可能访问管理界面；服务端绑定 `0.0.0.0` 时，客户端仍应通过实际网卡 IP 连接。
- **访问令牌：** 启动地址可能包含 token。不要把 token、API Key、SSH 凭据或运行根中的敏感文件提交到 Git、日志截图或公开工单。
- **端口转发：** Studio 的 Windows/WSL TCP 转发默认关闭。它是透明转发，不提供额外鉴权或来源过滤；只有确认网络边界和防火墙策略后，才可显式启用并绑定具体网卡 IP。
- **Profile 生命周期：** 更新和数据库迁移不得擅自停止用户 Profile、清除恢复意图或覆盖运行状态。变更前说明影响并遵循备份、兼容和回滚约束。
- **远程连接：** Profile listener 配置使用现有 Orchestrator 管理路径。Hub 的在线清单是发现信息，不应单独作为远端具备可执行连接的证明。
- **源码与发布：** 任何 `git push`、打标签、发布、远端部署或生产服务重启都必须经维护者/用户明确确认；不要把本地构建成功描述成远端部署完成。

## 文档导航

| 主题 | 文档 |
|---|---|
| 产品方向、架构与实施顺序 | [SuperAgent Studio 蓝图](docs/architecture/superagent-studio-blueprint.md) |
| Codex 或新开发者接手 | [Codex 交接说明](docs/CODEX-HANDOFF.md) |
| CLI、npm 安装、更新与端口转发 | [CLI 与 npm 分发](packages/studio/docs/cli.md) |
| Execution Hub、节点和路由 | [Execution Hub](packages/studio/docs/execution-hub.md) |
| Profile 生命周期与恢复 | [Profile 恢复](packages/studio/docs/profile-recovery.md) |
| Studio 发布流程 | [Studio 发布流程](packages/studio/docs/release-workflow.md) |
| Studio 与独立 AgentHost 发布边界 | [发版指南](docs/releasing.md) |
| Windows 与 WSL 本地开发 | [Windows 与 WSL 本地开发](packages/superagent/docs/windows-wsl.md) |
| SuperAgent 运行包 | [SuperAgent README](packages/superagent/README.md) |
| 独立 AgentHost 产品 | [AgentHost README](packages/agent-host/README.md) |

`references/`、历史 `discuss/`、评审记录和旧发布记录仅用于追溯背景，不是当前操作手册。若历史资料与现行源码或文档不一致，以当前源码和现行指南为准。

## 许可证

本项目基于 [MIT License](packages/studio/LICENSE) 开源。
