# Windows 与 WSL 本地开发

Studio monorepo 是唯一源码、构建和测试入口。SuperAgent runtime 随匹配版本的 Studio 发布；AgentHost 仍是独立 npm 产品。个人部署目标、账户名、IP 地址和凭据不能写进共享文档或源码。

## 常用命令

以下命令都从 monorepo 根目录运行：

| 操作 | 命令 |
|---|---|
| 构建并启动 Studio | `pnpm studio:build:start` |
| 停止由 Studio CLI 托管的服务 | `pnpm studio:stop` |
| 构建本机 AgentHost | `pnpm agent-host:build` |
| 运行 SuperAgent 测试 | `pnpm superagent:test` |
| 运行整个工作区测试 | `pnpm test` |
| 构建 SuperAgent runtime 并同步到本机运行根 | `pnpm superagent:build:sync` |
| 仅构建 SuperAgent runtime | `pnpm superagent:build` |
| 运行 Studio 与 AgentHost Hub 联调测试 | `pnpm hub:test` |

SuperAgent 测试夹具目前依赖 POSIX shell 命令；完整 SuperAgent 测试应在 Linux 或 WSL 环境运行。Windows Runner 的 AgentHost 包校验与完整 SuperAgent 测试是不同的检查。

## Windows 与 WSL 构建

`pnpm superagent:build:sync` 从 monorepo 根目录构建 runtime，并同步到 Studio 运行根的共享 bundle。Windows 上构建可以在宿主机执行；同步到 WSL 运行根时使用 Studio 当前选择的 WSL 发行版和配置。运行根默认位于 `~/.superagent-studio`，可以通过 `SUPERAGENT_STUDIO_HOME` 或命令参数指定。

同步命令会检查 Profile 运行状态和共享锁；构建成功不等于 Profile 已重新加载新 runtime。需要验证新 runtime 时，由用户在 Studio 中手动重启对应项目实例。

在 WSL 中运行测试时，建议将仓库放在 WSL Linux 文件系统下，并使用 Linux 自己安装的 Node.js 与 pnpm。不要让 Windows 与 WSL 共用 `node_modules`。根目录固定使用 `pnpm@10.33.2`；Node.js 使用 `^22.19.0` 或 `>=24.0.0`。

## 私人部署工具

指向个人远端节点或用户运行环境的部署脚本不纳入共享仓库。此类脚本应作为本机忽略文件维护，并从根 `.gitignore` 排除；执行部署或服务重启前应核实目标和影响范围。正式 Studio 发布和 AgentHost 发布流程见根目录 `docs/releasing.md`。
