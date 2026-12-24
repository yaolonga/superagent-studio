<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img alt="SuperAgent Studio" src="./assets/banner-light.svg" width="660" />
  </picture>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.19%2B%20%2F%2024%2B-339933?logo=node.js&logoColor=white" alt="Node.js ^22.19.0 or >=24.0.0" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.7" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-18.3.1-61DAFB?logo=react&logoColor=black" alt="React 18.3.1" /></a>
  <a href="#架构概览"><img src="https://img.shields.io/badge/Platform-Windows%20(WSL2)%20%7C%20Linux%20%7C%20macOS-informational" alt="Platform" /></a>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="./README.en.md">English</a>
</p>

**SuperAgent Studio** 是 `superagent-studio` monorepo 中的跨平台本地 Web 控制台与执行器 Hub，用于管理 DSH Profile、SuperAgent 运行时和执行器。正式 Studio 包统一携带与自身版本匹配的 SuperAgent 运行包；本机 Agent 模型测试通过 Studio 对 `@superagent-studio/agent-host` 的 npm 运行时依赖调用公开 CLI。`dsh-superagent` 与 DSH Profile 兼容状态继续保留，AgentHost 产品及其发布流程保持独立。

### 为什么需要这个项目？

在 DeepSeek Harness (`dsh`) 中使用 SuperAgent 原型插件时，**一个 profile 只能管理一个项目**。当你希望在同一台机器上同时托管多个代码仓库时，就需要手动创建和维护多个独立 profile，并反复处理端口分配、GitHub/飞书配置、插件安装、模型 Provider 同步以及跨 profile 冲突检查。

`SuperAgent Studio` 正是为了解决这一痛点而生：通过统一的可视化界面**一键创建和管理多个项目对应的 profile**，大幅**简化 GitHub 与飞书配置**（机器人授权、仓库/飞书群绑定、允许名单、作用域防冲突），并支持**插件库与模型 Provider 一次维护、多 profile 共享同步**，配合环境体检与管理台版本检查。SuperAgent 运行包随 Studio 正式包统一分发与更新。

> `SuperAgent Studio` 是单用户运维控制台，与执行器 Hub 共用监听地址和端口，默认为 `127.0.0.1:3090`。它负责项目编排、隔离与可视化配置；Profile 运行语义由 DSH 和 `dsh-superagent` 提供，外部 CLI 执行由 AgentHost 支持。

---

## 核心特性

- **dsh-superagent 多项目与多 Profile 创建管理**
  - 按代码仓库一键创建独立 profile（自动分配独立端口、状态目录、基线 clone、会话与工作区登记），轻松并行运行多个 SuperAgent 项目。
  - 在同一控制台内统一启停、重启、查看实时日志、归档删除 profile，并内嵌真实 DSH 面板（`iframe` 保活，切换页面不丢现场）。
  - 自动检测并拦截跨 profile 的资源冲突（仓库、飞书群、clone 目录、端口与宽泛 `@` 策略），确保每个项目边界清晰。
- **大幅简化 SuperAgent 配置（GitHub / 飞书）**
  - **GitHub 一键接入**：可视化完成机器人账号登录（浏览器 Device Flow 授权或 PAT，独立隔离在 `gh-agent` 配置目录中），自动校验目标仓库写权限，表单式配置仓库、分支与允许名单。
  - **飞书快速配置**支持统一维护全局飞书机器人身份（写入前自动预校验凭据有效性，并在初始化前备份/回滚 `.enc` 密钥文件）。可在各 profile 表单启用飞书来源，选择群聊、接收策略（仅 `@` / 全部）与名单同步群（`syncChat`），免去手写复杂 YAML 补丁。
- **公共插件库（多 Profile 同步）**
  - 支持接入 DSH 插件市场索引检索下载（默认内置索引涵盖 7,000+ 插件）。
  - 支持 `npm` 包名、本地 `link:` 目录以及直接上传 `.zip` / `.tar.gz` 压缩包（纯 Node 解压，内置路径穿越拦截与体积上限保护）。
  - 公共库一次下载维护，创建 profile 时可直接勾选预装，也可随时**同步到多个已有 profile**（不静默重启服务，按需重启生效）。
- **执行器与本机智能体目录**
  - 在「资源 → 执行器」管理内置 DSH Worker、Codex、Claude Code 与 24 个 ACP CLI。未安装的 CLI 展示官方安装来源，用户可逐项安装到当前运行根的 `toolchain/agents/`。
  - 初次初始化内置 Node.js 24.24.0 LTS。已有运行根可在「管理 → 环境与更新 → 安装引导」单独升级。
- **共享模型与 Provider 管理（多 Profile 同步）**
  - 在 `models.patch.yml` 统一维护 `openai-completions`、`openai-responses`、`anthropic-messages` 三类 provider，API Key 独立保存在 `env.local`（`0600` 权限）。
  - 支持携带密钥拉取远端 `/models` 模型列表；**一次配置即在多 profile 间共享同步**，同时也支持为单个 profile 单独覆盖指定模型。
- **环境体检与 Studio 版本更新**
  - 20+ 项并行健康检查：覆盖工具链、DSH 版本墙、机器人身份、模型密钥、磁盘与归档清理、工作区与会话目录一致性。
  - 检测与更新 SuperAgent Studio 正式包；每个包携带版本匹配的 SuperAgent 运行包，并声明 AgentHost npm 运行时依赖，通过启动器就绪检查后整体切换或整体回滚。
- **跨平台宿主机架构**
  - HTTP 控制面与 React 界面直接运行在 **Windows**、**Linux** 或 **macOS** 宿主机。
  - Windows 下通过 `RuntimeAdapter` 自动桥接 **WSL2**，采用参数数组安全调用 `wsl.exe`，并通过 `\\wsl.localhost\...`（含 WSL 软链接兼容处理）透明访问运行根配置。

---

## 工作台与项目

- **工作台**汇总各项目的运行状态和需要人工处理的工单。打开**项目 → 全部项目**可以搜索、按状态筛选、启停或归档项目；**跨项目监控**汇总可连接项目最近 24 小时的流转。
- 进入项目后，在**项目概览**的常用入口打开全局流转、工作区、派单与路由、节点接入或运行诊断。**主会话**打开当前项目在 DSH 中的原生对话；要使用其他 DSH 功能，可以打开**运行面板**。
- 顶栏的**主题与外观**可切换强调色，以及浅色、深色或跟随系统；偏好保存在当前浏览器。

![全部项目（示例数据）](./assets/screenshots/project-list.png)

![项目概览及常用入口（示例数据）](./assets/screenshots/project-workspace.png)

## 功能预览

### 新建项目
填写项目信息、勾选公共插件库插件并选择共享默认模型或独立模型，自动完成 profile 派生、目录初始化与服务拉起。

![一键新建 Profile](./assets/screenshots/new-profile.png)

### 公共插件库（多 Profile 同步）
支持从 DSH 插件市场检索下载、`npm` 包名、本地 `link:` 目录与压缩包上传，一次下载维护后可同步到多个 profile。

![公共插件库](./assets/screenshots/plugins.png)

### 共享模型与 Provider 管理（多 Profile 同步）
集中维护多模型 Provider、自动拉取远端模型列表并隔离保存 API 密钥，所有 profile 共享同步，也支持单 profile 覆盖。

![共享模型与 Provider 管理](./assets/screenshots/models.png)

### 机器人身份配置（GitHub / 飞书）
可视化完成 GitHub 机器人授权（浏览器 Device Flow / PAT）与飞书机器人凭据校验配置，告别繁琐的命令行与配置文件。

![机器人身份配置](./assets/screenshots/identity.png)

### Studio 与内置运行时版本更新
SuperAgent 运行包随 Studio 正式包一起构建、发布与更新，不提供单独插件 Release、分支更新或回滚流程。Studio 通过 AgentHost npm 运行时依赖调用其公开 CLI。切换前须由用户停止所有运行中的 Profile 并清除自动恢复意图；启动器确认新 Studio 和匹配的运行包均已就绪后才提交，启动失败则一并恢复旧版本。

![版本检测与更新](./assets/screenshots/updates.png)

---

## 架构概览

```text
┌─ 展示层  src/web/ (React 18.3.1 + TSX + Vite -> dist/web/)
│    api/client.ts · components/{Sidebar,Dialog,Dropdown,Icons} · pages/*
│
├─ 控制面  src/server/ (TypeScript + 原生 Node http -> dist/server/{cli,index}.mjs)
│    ├─ cli.ts / index.ts        CLI 参数解析、HTTP 路由、token/cookie 鉴权、静态资源
│    ├─ infra/runtime.ts         跨平台 RuntimeAdapter（Win <-> WSL2 / Linux & macOS 原生）
│    ├─ infra/{config,exec,dsh-client}.ts
│    └─ services/{profile,catalog,checks,identity,updates,archive}.ts
│
└─ 运行与数据根  ~/.superagent-studio/（Windows 下位于 WSL2 内）
     ├─ config/       config.json · env.local (0600) · models.patch.yml
     ├─ dsh-home/     独立隔离的 DSH_HOME（profiles、凭据、插件状态）
     ├─ data/         projects/<profile>/ · plugin-store/ · plugins/
     ├─ toolchain/    独立内置的 node · dsh · gh · lark
     ├─ bundles/      dsh-superagent（随包安装的预构建运行包，通过 link: 供 Profile 使用）
     ├─ state/        token (0600) · catalog.json · gh-agent-config/ · Profile 意图与更新事务
     ├─ bin/          自动生成的 shim（dsh · gh-agent · lark-bot · new-project · ...）
     └─ _archive/     已删除 profile 的自动归档目录
```

---

## 环境要求

### 宿主机（运行 Web 管理台）
- **Node.js** `^22.19.0 || >=24.0.0`
- **仅 Windows**：需已安装 **WSL2** 及 Linux 发行版（如 `Ubuntu-22.04`）

### Linux / WSL2 运行环境
| 组件 | 是否必需 | 共用 / 隔离策略 |
|---|---|---|
| `python3` | 必需 | 直接共用系统 `PATH`（profile 服务启停脚本依赖） |
| `git`（`>= 2.32`） | 项目仓库操作时必需 | 共用系统 `PATH`；不是 Studio 正式包安装或更新依赖 |
| `node`（`24.24.0` LTS） | 必需 | 独立内置于 `<运行根>/toolchain/node`，首次初始化时安装 |
| `dsh`（`0.2.1-rc.3`） | 必需 | 独立内置于 `<运行根>/toolchain/dsh`（锁定版本以满足 `engines.dsh` 版本墙） |
| `gh`（GitHub CLI） | 使用 GitHub 来源时必需 | 置于或软链至 `<运行根>/toolchain/gh/bin/gh`，登录态隔离于 `state/gh-agent-config` |
| `@larksuite/cli` | 可选（启用飞书时需要） | 安装于 `<运行根>/toolchain/lark`，配置隔离于 `~/.lark-cli-dsh-superagent` |

已有环境会保留当前的内置 Node。可在「管理 → 环境与更新 → 安装引导」点击「升级内置 Node」，或在 Linux、WSL2、macOS 终端运行 `bash scripts/init.sh --upgrade-node`。自定义运行根时追加 `--root <目录>`。升级会校验安装包并备份旧版到 `<运行根>/_archive/`，只更新内置 Node 和 npm。已运行的服务下次启动时使用新版本。

---

## 快速开始

> Windows 用户仅需提前确保系统已安装 WSL2（若未安装，在管理员 PowerShell 运行 `wsl --install -d Ubuntu-22.04` 即可），无需手动在 WSL 里执行复杂安装命令。

### 1. 安装并启动 Studio

对应版本正式发布到 npm 后，在**宿主机终端**（Windows PowerShell / macOS / Linux）运行：

```sh
npm install -g @superagent-studio/studio
superagent-studio start --open
```

正式包包含预构建 Studio 和匹配的 SuperAgent 运行包，并通过 npm 安装 AgentHost 运行时依赖；不需要克隆独立仓库，也不需要客户端 Git 或 pnpm。

源码开发才需要克隆 monorepo，并使用根目录固定的 `pnpm@10.33.2` 显式构建：

```bash
git clone https://github.com/yaolonga/superagent-studio.git
cd superagent-studio
pnpm install
pnpm studio:build
pnpm studio:start
```

启动后终端会打印带鉴权 token 的本地访问地址：

```text
SuperAgent Studio: http://127.0.0.1:3090/?token=<你的 token>
```

日常开发可以直接在仓库根目录执行 `pnpm studio:build:start`。它会构建 SuperAgent 及其工作区依赖、Studio 服务端与网页，生成随包运行包后再后台启动 Studio。Windows 下由 Studio 自动检测 WSL。无需预先执行 `pnpm studio:build` 或额外同步插件。

```bash
pnpm studio:build:start
pnpm studio:build:start -- --wsl-distro Ubuntu-22.04 --open
pnpm studio:stop
```

每个用户在同一仓库只托管一个后台实例。重复执行 `pnpm studio:build:start` 会先构建，成功后再停止旧实例，等新实例的登录页响应后返回。构建失败不会停止旧进程。重启期间 Hub 会短暂断开。`pnpm studio:stop` 只停止此脚本托管的实例。若端口由前台 `pnpm studio:start` 占用，请先在原终端按 `Ctrl+C`。

仅修改 Studio 界面时，如果运行包版本和文件都没变，后台构建会保留原归档与清单。修改了 SuperAgent、提示词、技能或运行依赖时，请先[停止使用该运行包的项目](docs/cli.md#启动时提示项目尚未停止)，再执行后台构建启动，最后手动启动所需项目。Studio 不会自动停项目。

后台启动不保存 CLI 输出，只显示不含令牌的地址。可用 `--open` 自动登录，也可在 `--` 后指定 `--root`、`--host`、`--port`、`--wsl-distro`。每次启动请传入所需参数。

### 2. 在 Web 界面一键初始化环境

打开浏览器链接，进入 **「管理 → 环境与更新 → 安装引导」**，点击 **「一键初始化运行环境」**（可勾选同时安装飞书 CLI）：

- 自动创建 `~/.superagent-studio` 运行目录骨架
- 自动安装内置 Node、`DSH CLI`、`GitHub CLI`（若系统已有则自动复用）与可选的飞书 CLI
- 校验并安装当前 Studio 随附的匹配 SuperAgent 运行包，生成命令垫片并预置插件库；不克隆或构建独立插件仓库
- 全程实时展示安装日志，操作幂等可重复执行

> 若 Linux / WSL 精简镜像缺少基础命令 `python3` / `curl` / `xz`，初始化日志会给出提示，可在终端运行 `sudo apt-get update && sudo apt-get install -y python3 curl xz-utils` 后重试。项目 clone、工作区与版本控制操作另需 Git，但安装或更新 Studio 软件本身不依赖 Git。

### 3. 配置身份与模型，创建项目

按「安装引导」页清单依次完成：
1. 在 **「资源 → 模型」** 添加 Provider 并填写 API Key；
2. 在 **「管理 → 身份与渠道」** 授权登录 GitHub 机器人（如需飞书再配置飞书机器人）；
3. 在 **「项目 → 新建项目」** 填写项目信息并启动 SuperAgent。

新建项目默认使用内置 DSH Worker。选择本机 Codex 或 Claude Code 时，SuperAgent Studio 会在创建时将其设为 `executor.routing` 的默认目标。本机指运行组件所在的环境，例如 WSL。创建后，在项目内的「设置 → 执行设置」配置远程节点、默认目标和路由规则。Studio 中的技能与 MCP 挂载方式、工作流模板和服务重启都不会改写派工路由。

沿用已有 Profile 时，请检查 `data/projects/<profile>/project.json`。仓库信息保存在 `repository` 对象中，包含 `provider`、`baseUrl`、`repo`（`owner/name`）和 `branch`。飞书和钉钉的指定群分别保存在 `feishu.chats` 和 `dingtalk.chats` 数组中，每项包含 `chatId`，可选填 `name` 和 `listen`。SuperAgent Studio 不会自动迁移旧版顶层 `repo`、`branch` 或来源下的 `chatId`、`chatIds`。

### CLI 参数

```bash
superagent-studio [start] [选项]
superagent-studio update [版本|latest] --source release|npm
superagent-studio version

选项:
  --port <port>     HTTP 监听端口（默认 3090，或环境变量 PORT）
  --host <addr>     HTTP 监听地址（默认 127.0.0.1，或环境变量 HOST；局域网访问可设 0.0.0.0）
  --root <dir>      运行根目录（默认 ~/.superagent-studio，或环境变量 SUPERAGENT_STUDIO_HOME）
  --print-token     打印带 token 的访问地址后退出
  --open            启动后打开浏览器
  --wsl-distro <d>  Windows 下选择 WSL 发行版
  -v, --version     打印 CLI 安装版本，不启动环境
  -h, --help        显示帮助
```

CLI 已提供 npm 的命令入口。npm 包正式发布后，可通过 `npm install -g @superagent-studio/studio` 安装，再运行 `superagent-studio start --open`；临时运行可使用 `npx --yes --package @superagent-studio/studio@latest -- superagent-studio start --open`。当前是否可安装取决于 npm registry 的实际发布状态。

`update` 默认读取 GitHub 的最新正式 Release；`update --source npm` 从 npm registry 读取最新稳定版本。两种来源都只准备并校验整包；用户先满足 Profile 停止条件，随后经同一 `superagent-studio start` 入口切换，待 Studio 与运行包均就绪后提交，失败则一起回滚。安装、固定版本、镜像和发布检查见 [CLI 与 npm 分发](docs/cli.md)。

---

## 版本检测与更新

Studio 使用唯一正式 npm 包 `@superagent-studio/studio`（CLI：`superagent-studio`）。同一个 `superagent-studio@vX.Y.Z` GitHub Release 与 npm 版本对应同一 `.tgz`；包内包含与 Studio 版本匹配的 SuperAgent 运行包，并声明 AgentHost npm 运行时依赖。保留 `dsh-superagent` 身份和 DSH 兼容状态。独立 `@superagent-studio/agent-host` 产品及其现有发布流程不变。

正式标签始终使用完整的 `superagent-studio@vX.Y.Z`。传给 GitHub Release 下载任务 `job.to` 的目标值只能是纯版本号 `X.Y.Z`。安装或更新正式包不要求用户获取独立 SuperAgent 仓库，也不依赖用户机器上的 Git 或 pnpm。

升级前，用户必须停止所有正在运行或有自动恢复意图的 Profile；更新器不得自动停止或改写 Profile，不满足前置条件就拒绝升级。网页与 CLI 都由启动器等新 Studio 及其匹配运行包确认就绪后提交，启动失败则一并回滚。CLI 的 `update` 只准备版本；后续须通过相同的 `superagent-studio start` 入口完成切换。

源码模式通过 monorepo 根目录的 `pnpm build`（完整工作区）或 `pnpm studio:build`（Studio 与运行包）显式构建。正式自更新不会替换源码树中的开发运行包，也不单独拉取 SuperAgent 分支。

## 本地开发

```bash
# 启动 Vite 前端开发服务（自动将 /api 代理到 127.0.0.1:3090）
pnpm --filter @superagent-studio/studio dev

# 类型检查
pnpm --filter @superagent-studio/studio typecheck

# 代码规范检查与格式化（Biome）
pnpm --filter @superagent-studio/studio lint
pnpm --filter @superagent-studio/studio format

# 运行单元测试与接口冒烟测试（Vitest）
pnpm --filter @superagent-studio/studio test

# 生产构建（tsup 后端 + Vite 前端）
pnpm studio:build
```

---

## 安全模型

- **监听范围**默认仅限本机。局域网访问可在「系统 → 服务器配置」中选择网卡 IP 或 `0.0.0.0`，保存后重启 SuperAgent Studio。地址和端口分别按命令行参数、环境变量、`config/server.json`、默认值的顺序取值。客户端连接时使用实际网卡 IP。
- **鉴权机制**：使用常量时间比对（`timingSafeEqual`）校验 token，并签发 `HttpOnly; SameSite=Strict` Cookie。
- **敏感文件隔离**：API 密钥（`config/env.local`）与访问 token（`state/token`）均以 `0600` 权限落盘（Windows 下同步在 WSL2 内执行 `chmod 600`）。
- **命令注入防护**：所有外部命令与 `wsl.exe` 桥接均采用参数数组调用，禁止 shell 字符串拼接。
- **安全压缩包解压**：纯 Node `.zip` / `.tar.gz` 解压器严格拦截越界路径（`../`、绝对路径），限制文件条目数与总解压体积（512 MB），并跳过符号链接。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
