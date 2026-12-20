<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img alt="DSH SuperAgent Manager" src="./assets/banner-light.svg" width="660" />
  </picture>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.19%2B%20%2F%2024%2B-339933?logo=node.js&logoColor=white" alt="Node.js ^22.19.0 or >=24.0.0" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.7" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black" alt="React 19" /></a>
  <a href="#架构概览"><img src="https://img.shields.io/badge/Platform-Windows%20(WSL2)%20%7C%20Linux%20%7C%20macOS-informational" alt="Platform" /></a>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="./README.en.md">English</a>
</p>

面向 **DSH SuperAgent 原型插件**（上游：[deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)，当前维护分支：[yaolonga/dsh-superagent-prototype](https://github.com/yaolonga/dsh-superagent-prototype)）的跨平台本地 Web 管理控制台。

### 为什么需要这个项目？

在 DeepSeek Harness (`dsh`) 中使用 SuperAgent 原型插件时，**一个 profile 只能管理一个项目**。当你希望在同一台机器上同时托管多个代码仓库时，就需要手动创建和维护多个独立 profile，并反复处理端口分配、GitHub/飞书配置、插件安装、模型 Provider 同步以及跨 profile 冲突检查。

`dsh-superagent-manager` 正是为了解决这一痛点而生：通过统一的可视化界面**一键创建和管理多个项目对应的 profile**，大幅**简化 GitHub 与飞书配置**（机器人授权、仓库/飞书群绑定、允许名单、作用域防冲突），并支持**插件库与模型 Provider 一次维护、多 profile 共享同步**，配合环境体检与基于 GitHub Releases 的插件更新。

> `dsh-superagent-manager` 是单用户运维控制台，与执行器 Hub 共用监听地址和端口，默认为 `127.0.0.1:3090`。它负责编排、隔离与可视化配置，底层运行语义由 DSH 与 SuperAgent 原型承担。

---

## 核心特性

- **ds-superagent 多项目与多 Profile 创建管理**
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
  - 在「执行器」页面管理内置 DSH Worker、Codex、Claude Code 与 24 个 ACP CLI。未安装的 CLI 展示官方安装来源，用户可逐项安装到当前运行根的 `toolchain/agents/`。
  - 初次初始化内置 Node.js 24.24.0 LTS。已有运行根可在「环境与更新 → 安装引导」单独升级。
- **共享模型与 Provider 管理（多 Profile 同步）**
  - 在 `models.patch.yml` 统一维护 `openai-completions`、`openai-responses`、`anthropic-messages` 三类 provider，API Key 独立保存在 `env.local`（`0600` 权限）。
  - 支持携带密钥拉取远端 `/models` 模型列表；**一次配置即在多 profile 间共享同步**，同时也支持为单个 profile 单独覆盖指定模型。
- **环境体检与 GitHub Releases 更新**
  - 20+ 项并行健康检查：覆盖工具链、DSH 版本墙、机器人身份、模型密钥、磁盘与归档清理、工作区与会话目录一致性。
  - 统一通过 **GitHub Releases API** 检测管理台与 DSH SuperAgent 插件更新；支持 `engines.dsh` 版本墙预检、构建失败自动回滚、一键回滚上一版，以及待重启横幅灰度生效。
- **跨平台宿主机架构**
  - HTTP 控制面与 React 界面直接运行在 **Windows**、**Linux** 或 **macOS** 宿主机。
  - Windows 下通过 `RuntimeAdapter` 自动桥接 **WSL2**，采用参数数组安全调用 `wsl.exe`，并通过 `\\wsl.localhost\...`（含 WSL 软链接兼容处理）透明访问运行根配置。

---

## 界面预览

### 多项目 Profile 总览
一屏查看所有已创建的 SuperAgent 项目 profile、端口、代码仓库、飞书状态与服务健康，支持一键重启、停止或内嵌打开真实 DSH 面板。

![多项目 Profile 总览](./assets/screenshots/overview.png)

### 一键新建 Profile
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

### 版本检测与更新（GitHub Releases）
统一通过 GitHub Releases API 检测管理台与 DSH SuperAgent 插件更新，支持折叠查看更新日志、DSH 版本墙校验、一键更新与回滚。

![版本检测与更新](./assets/screenshots/updates.png)

---

## 架构概览

```text
┌─ 展示层  src/web/ (React 19 + TSX + Vite -> dist/web/)
│    api/client.ts · components/{Sidebar,Dialog,Dropdown,Icons} · pages/*
│
├─ 控制面  src/server/ (TypeScript + 原生 Node http -> dist/server/{cli,index}.mjs)
│    ├─ cli.ts / index.ts        CLI 参数解析、HTTP 路由、token/cookie 鉴权、静态资源
│    ├─ infra/runtime.ts         跨平台 RuntimeAdapter（Win <-> WSL2 / Linux & macOS 原生）
│    ├─ infra/{config,exec,dsh-client}.ts
│    └─ services/{profile,catalog,checks,identity,updates,archive}.ts
│
└─ 运行与数据根  ~/.dsh-superagent-manager/（Windows 下位于 WSL2 内）
     ├─ config/       config.json · env.local (0600) · models.patch.yml
     ├─ dsh-home/     独立隔离的 DSH_HOME（profiles、凭据、插件状态）
     ├─ data/         projects/<profile>/ · plugin-store/ · plugins/
     ├─ toolchain/    独立内置的 node · dsh · gh · lark
     ├─ bundles/      dsh-superagent（Git 仓库，通过 link: 链接到各 profile）
     ├─ state/        token (0600) · catalog.json · gh-agent-config/ · superagent-update.json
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
| `git`（`>= 2.32`） | 必需 | 直接共用系统 `PATH` |
| `node`（`24.24.0` LTS） | 必需 | 独立内置于 `<运行根>/toolchain/node`，首次初始化时安装 |
| `dsh`（`0.2.1-rc.3`） | 必需 | 独立内置于 `<运行根>/toolchain/dsh`（锁定版本以满足 `engines.dsh` 版本墙） |
| `gh`（GitHub CLI） | 使用 GitHub 来源时必需 | 置于或软链至 `<运行根>/toolchain/gh/bin/gh`，登录态隔离于 `state/gh-agent-config` |
| `@larksuite/cli` | 可选（启用飞书时需要） | 安装于 `<运行根>/toolchain/lark`，配置隔离于 `~/.lark-cli-dsh-superagent` |

已有环境会保留当前的内置 Node。可在「环境与更新 → 安装引导」点击「升级内置 Node」，或在 Linux、WSL2、macOS 终端运行 `bash scripts/init.sh --upgrade-node`。自定义运行根时追加 `--root <目录>`。升级会校验安装包并备份旧版到 `<运行根>/_archive/`，只更新内置 Node 和 npm。已运行的服务下次启动时使用新版本。

---

## 快速开始

> Windows 用户仅需提前确保系统已安装 WSL2（若未安装，在管理员 PowerShell 运行 `wsl --install -d Ubuntu-22.04` 即可），无需手动在 WSL 里执行复杂安装命令。

### 1. 克隆并启动管理台

在**宿主机终端**（Windows PowerShell / macOS / Linux）运行：

```bash
git clone https://github.com/yaolonga/dsh-superagent-manager.git
cd dsh-superagent-manager
npm install
npm run build
npm start
```

启动后终端会打印带鉴权 token 的本地访问地址：

```text
dsh-superagent-manager: http://127.0.0.1:3090/?token=<你的 token>
```

开发时可在宿主机一键构建并后台启动，Windows 仍由 Manager 自动检测 WSL。

```bash
npm run build:start
npm run build:start -- --wsl-distro Ubuntu-22.04 --open
npm run manager:stop
```

每个用户在同一仓库只托管一个后台实例。重复执行 `build:start` 会先构建，成功后再停止旧实例，等新实例的登录页响应后返回。构建失败不会停止旧进程。重启期间 Hub 会短暂断开。`manager:stop` 只停止此脚本托管的实例。若端口由前台 `npm start` 占用，请先在原终端按 `Ctrl+C`。

后台启动不保存 CLI 输出，只显示不含令牌的地址。可用 `--open` 自动登录，也可在 `--` 后指定 `--root`、`--host`、`--port`、`--wsl-distro`。每次启动请传入所需参数。

### 2. 在 Web 界面一键初始化环境

打开浏览器链接，进入 **「环境 → 安装引导」**，点击 **「一键初始化运行环境」**（可勾选同时安装飞书 CLI）：

- 自动创建 `~/.dsh-superagent-manager` 运行目录骨架
- 自动安装内置 Node、`DSH CLI`、`GitHub CLI`（若系统已有则自动复用）与可选的飞书 CLI
- 自动拉取并构建 DSH SuperAgent 插件、生成全部命令垫片并预置插件库
- 全程实时展示安装日志，操作幂等可重复执行

> 若 Linux / WSL 精简镜像缺少系统基础命令 `python3` / `git` / `curl`，初始化日志会给出提示，在终端执行一次 `sudo apt-get update && sudo apt-get install -y python3 git curl xz-utils` 后重试即可。

### 3. 配置身份与模型，创建项目 Profile

按「安装引导」页清单依次完成：
1. 在 **「共享模型」** 添加 Provider 并填写 API Key；
2. 在 **「机器人身份」** 授权登录 GitHub 机器人（如需飞书再配置飞书机器人）；
3. 点击左侧 **「+ 新建 profile」** 为你的项目一键创建并启动 SuperAgent。

新建 Profile 默认使用内置 DSH。选择本机 Codex 或 Claude Code 时，Manager 会在创建时将其设为 `executor.routing` 的默认目标。本机指插件运行所在的环境，例如 WSL。创建后，在插件的「工单执行智能体」中配置远程节点、默认目标和路由规则。Manager 中的技能与 MCP 挂载方式、工作流模板和服务重启都不会改写派工路由。

沿用已有 Profile 时，请检查 `data/projects/<profile>/project.json`。仓库信息保存在 `repository` 对象中，包含 `provider`、`baseUrl`、`repo`（`owner/name`）和 `branch`。飞书和钉钉的指定群分别保存在 `feishu.chats` 和 `dingtalk.chats` 数组中，每项包含 `chatId`，可选填 `name` 和 `listen`。Manager 不会自动迁移旧版顶层 `repo`、`branch` 或来源下的 `chatId`、`chatIds`。

### CLI 参数

```bash
dsh-superagent-manager [start] [选项]
dsh-superagent-manager update [版本|latest] --source release|npm
dsh-superagent-manager version

选项:
  --port <port>     HTTP 监听端口（默认 3090，或环境变量 PORT）
  --host <addr>     HTTP 监听地址（默认 127.0.0.1，或环境变量 HOST；局域网访问可设 0.0.0.0）
  --root <dir>      运行根目录（默认 ~/.dsh-superagent-manager，或环境变量 DSH_SAM_ROOT）
  --print-token     打印带 token 的访问地址后退出
  --open            启动后打开浏览器
  --wsl-distro <d>  Windows 下选择 WSL 发行版
  -v, --version     打印 CLI 安装版本，不启动环境
  -h, --help        显示帮助
```

CLI 已提供 npm 的命令入口。npm 包正式发布后，可通过 `npm install -g dsh-superagent-manager` 安装，再运行 `dsh-superagent-manager start --open`；临时运行可使用 `npx --yes dsh-superagent-manager@latest start --open`。当前是否可安装取决于 npm registry 的实际发布状态。

`update` 默认读取 GitHub 的最新正式 Release；`update --source npm` 从 npm registry 读取最新稳定版本。两种来源均下载预构建软件包，验证后隔离安装，重新启动管理台时生效。安装、固定版本、镜像和发布检查见 [CLI 与 npm 分发](docs/cli.md)。

---

## 版本检测与更新机制

### SuperAgent 原型仓库与分支约定

- **上游原型仓库**：[deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)
- **当前维护的更新源仓库**：[yaolonga/dsh-superagent-prototype](https://github.com/yaolonga/dsh-superagent-prototype)
  - `master` 分支：作为当前 SuperAgent 原型插件的**主要更新源**（日常迭代与发版基线）
  - `main` 分支：用于跟踪和同步上游 `deepseek-ai/dsh-superagent-prototype` 的远程更新

### 基于 GitHub Releases API 的更新流程

管理台本体与 DSH SuperAgent 插件均在 **「环境 → 版本与更新」** 中统一通过 **GitHub Releases API** 管理：

- **管理台更新**：检测所配置 GitHub 仓库的最新 Release，提供直接更新按钮与 CLI 命令。下载正式构建包并校验后，由 CLI 重启管理台 HTTP 服务；新版启动失败时恢复旧版。CLI 还支持 npm registry 来源；仅更新管理台时不重启项目 Profile。直接运行 HTTP 入口时需按提示手动启动 CLI。
- **DSH SuperAgent 插件更新**（支持指向你自己的 fork 仓库）：
  1. 通过 GitHub Releases API 检测最新发布的 Release 标签（直连受限时自动回退到已登录的 `gh-agent`）。
  2. 切换代码前先读取目标版本的 `engines.dsh`，与当前内置 DSH CLI 做**版本墙校验**，不兼容直接拦截。
  3. 仅当锁文件或源码有变更时，使用内置钉版 `pnpm` 执行 `install` 与 `build`；**任一步失败自动回滚到更新前的 commit**。
  4. 更新完成后**绝不自动重启**正在运行的 profile，而是弹出待重启提示条，方便先重启单个测试 profile 验证，再逐步重启生产 profile 或一键回滚。

---

## 本地开发

```bash
# 启动 Vite 前端开发服务（自动将 /api 代理到 127.0.0.1:3090）
npm run dev

# 类型检查
npm run typecheck

# 代码规范检查与格式化（Biome）
npm run lint
npm run format

# 运行单元测试与接口冒烟测试（Vitest）
npm test

# 生产构建（tsup 后端 + Vite 前端）
npm run build
```

---

## 安全模型

- **监听范围**默认仅限本机。局域网访问可在「系统 → 服务器配置」中选择网卡 IP 或 `0.0.0.0`，保存后重启 Manager。地址和端口分别按命令行参数、环境变量、`config/server.json`、默认值的顺序取值。客户端连接时使用实际网卡 IP。
- **鉴权机制**：使用常量时间比对（`timingSafeEqual`）校验 token，并签发 `HttpOnly; SameSite=Strict` Cookie。
- **敏感文件隔离**：API 密钥（`config/env.local`）与访问 token（`state/token`）均以 `0600` 权限落盘（Windows 下同步在 WSL2 内执行 `chmod 600`）。
- **命令注入防护**：所有外部命令与 `wsl.exe` 桥接均采用参数数组调用，禁止 shell 字符串拼接。
- **安全压缩包解压**：纯 Node `.zip` / `.tar.gz` 解压器严格拦截越界路径（`../`、绝对路径），限制文件条目数与总解压体积（512 MB），并跳过符号链接。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
