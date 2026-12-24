# SuperAgent Studio 仓库地图

本文件帮助开发者和代码代理快速找到实现入口。具体操作规则以当前用户请求、包内 README、专题文档和源码为准；接手时的工作树状态必须现场检查。

## 工作入口与边界

- 本 monorepo 根目录是唯一开发、构建、测试和发布入口，使用根锁文件与 `pnpm@10.33.2`。
- 开始前运行 `git status --short` 和 `git diff --stat`；保留现有改动，不使用 `reset`、`checkout`、`stash` 或 `clean` 清理工作树。
- `references/` 是只读历史基线，不参与构建，不从中复制实现依赖。历史评审和 `discuss/` 文档用于追溯，不作为现行行为规范。
- `node_modules/`、`dist/`、`lib/`、`.artifacts/` 和运行状态目录是依赖、生成产物或运行数据；编辑其对应源码，不把这些目录当作手工维护的源文件。
- 不自动推送、打标签、发布、部署、重启 Profile 或改动远端状态；这些操作需要用户明确授权。
- 私人部署脚本、目标地址、用户名称和凭据不进入共享仓库。
- 共享文档、示例和测试夹具使用通用标识或 `.example.test` 域名，不写个人服务器地址、系统用户名、本机绝对路径或真实 Profile 名称。

## 包地图

| 路径 | 包与职责 | 关键入口 |
|---|---|---|
| `packages/contracts` | 共享协议、执行事件、Agent 配置、Git 策略和跨进程契约 | `src/`；[README](packages/contracts/README.md) |
| `packages/core` | 宿主无关的 SuperAgent 领域模型、Engine、工单与交互能力 | `src/`；[README](packages/core/README.md) |
| `packages/agent-host` | 独立 AgentHost 产品：远端节点、CLI/Web 管理界面、Agent provider 适配器 | `src/`、`scripts/`；[README](packages/agent-host/README.md) |
| `packages/superagent` | SuperAgent 编排、来源、授权、执行路由和 DSH 兼容适配 | `src/`、`prompts/`、`skills/`；[README](packages/superagent/README.md) |
| `packages/studio` | Studio 控制台、HTTP API、Execution Hub、CLI、正式打包和更新 | `src/`、`scripts/`、`templates/`；[README](packages/studio/README.md) |
| `references/` | 旧仓库快照与 Git 历史，仅供只读比较 | 不得作为导入或构建输入 |

主要依赖方向：`contracts → core → superagent`；`contracts → agent-host → superagent`；Studio 编排管理和打包 SuperAgent runtime，并通过公开 npm CLI 使用 AgentHost。检查边界时以 [仓库结构与包边界](docs/architecture/repository-structure.md) 和 workspace manifest 为准。

## 现行文档地图

- [产品与架构蓝图](docs/architecture/superagent-studio-blueprint.md) 说明 DSH 宿主、项目隔离、页面复用、实施顺序和验收标准。

- [文档目录](docs/README.md)：仓库规范和各包文档索引。
- [仓库结构与包边界](docs/architecture/repository-structure.md)：职责、依赖方向和新模块准入。
- [产品术语](docs/terminology.md)：Studio、AgentHost、SuperAgent runtime 与 DSH 兼容名的使用边界。
- [工具链](docs/toolchain.md)：Node、pnpm 与 CI 支持范围。
- [版本与发布](docs/versioning.md)、[Changesets](docs/changesets.md)、[npm 发布](docs/publishing.md)、[发版指南](docs/releasing.md)。
- Studio 专题：[CLI 与更新](packages/studio/docs/cli.md)、[Execution Hub](packages/studio/docs/execution-hub.md)、[Profile 恢复](packages/studio/docs/profile-recovery.md)。
- SuperAgent 专题：`packages/superagent/docs/` 下的领域、授权、提示词、执行器、Watchdog 和 Windows/WSL 说明。
- AgentHost 专题：优先读 [AgentHost README](packages/agent-host/README.md) 和该包内实现附近的测试。

`docs/CODEX-HANDOFF.md` 是面向接手者的补充说明；它不保存当前分支、未提交修改或一次性验证结果。

## 常用命令

从 monorepo 根目录运行：

| 目的 | 命令 |
|---|---|
| 安装锁定依赖 | `pnpm install --frozen-lockfile` |
| 全工作区类型检查 | `pnpm typecheck` |
| 全工作区构建 | `pnpm build` |
| 全工作区测试 | `pnpm test` |
| 只测试 SuperAgent | `pnpm superagent:test` |
| 只构建 SuperAgent | `pnpm superagent:build` |
| 构建并同步本机 runtime | `pnpm superagent:build:sync` |
| Studio 与 AgentHost Hub 联调 | `pnpm hub:test` |
| AgentHost 打包构建 | `pnpm agent-host:build` |

先运行与改动范围相符的检查，再决定是否扩大。SuperAgent 测试夹具目前包含 POSIX shell、`sleep`、`python3` 和 symlink 假设；完整 `pnpm superagent:test` 应在 Linux/WSL 下运行。Windows 上不能把这类失败直接当作 SuperAgent 功能回归。AgentHost pack matrix 会另外验证 Windows/Linux 包可安装性。

## 遇到修改请求时

1. 读目标包 README 与相关专题文档，沿着包边界修改源文件。
2. 不把 DSH、某个 CLI 或节点实现升级成通用领域概念；保留已声明的 DSH 兼容边界。
3. 不修改历史 `references/`，也不删除发布记录、review 和讨论档案，除非用户明确要求清理历史。
4. 只运行必要验证；报告实际命令、结果和未验证的平台。文档改动检查相对链接、格式和 `git diff --check`。
