# Windows 与 WSL 本地开发

> [!IMPORTANT]
> 本文的 `build-and-deploy.ps1` 是源码开发、DSH 兼容性验证和明确授权的本地运行同步工具，不是正式 Studio 发布或用户更新器。正式 `superagent-studio` 包由 `prepack` 构建并携带匹配的 `dsh-superagent` 与内置 AgentHost 运行入口；不再为 SuperAgent 插件创建独立 Release、分支升级或回滚。

开发、构建和测试统一从 `superagent-studio` monorepo 根目录执行；不再依赖同级的旧源码 checkout。

```powershell
# 从仓库根目录运行后续命令
```

| 操作 | 在 monorepo 根目录运行 |
|---|---|
| 构建并后台启动 Studio | `pnpm studio:build:start` |
| 停止由该入口托管的 Studio | `pnpm studio:stop` |
| 构建 Windows AgentHost（先构建 Contracts） | `pnpm agent-host:build` |
| 运行 Studio 与 AgentHost Hub 联调测试 | `pnpm hub:test` |
| 仅在 WSL 验证 SuperAgent/AgentHost 构建 | `.\packages\superagent\scripts\build-and-deploy.ps1 -CheckOnly` |
| 源码模式构建、同步开发运行包并重启 Windows AgentHost | `.\packages\superagent\scripts\build-and-deploy.ps1` |
| 同上，并重启货车标签 Profile `tle` | `.\packages\superagent\scripts\build-and-deploy.ps1 -RestartProfile` |
| 同上，并更新 63 的 AgentHost | `.\packages\superagent\scripts\build-and-deploy.ps1 -RestartProfile -DeployServer63` |

## 构建与运行

1. 先启动 Studio。根级 `package.json` 提供统一入口；工作区源码分别位于 `packages/studio`、`packages/agent-host` 和 `packages/superagent`。
2. `build-and-deploy.ps1 -CheckOnly` 在 WSL 中基于 monorepo 根目录和根 `pnpm-lock.yaml` 创建隔离源码快照，依次构建 Contracts、Core、AgentHost 与 SuperAgent，不发布、不重启。WSL 需要已有 `rsync`、`flock`、Python 3 和 Studio 的 Node/Corepack 工具链。
3. 正常源码构建会把 `dsh-superagent` 运行包和独立 AgentHost CLI 发布到 `~/.superagent-studio/bundles/dsh-superagent`，并把 SuperAgent 的 `lib` 镜像到 `packages/superagent/lib`。这只更新开发运行包；正式自更新不会改写源码模式的运行包。WSL 构建缓存位于 `~/.cache/superagent-studio/`；`-ForceInstall` 会强制使用根锁文件重新安装构建依赖。
4. 默认保留运行中的 Profile。需要更新正式 Studio 或同步开发运行包时，必须先由用户停止所有正在运行或有自动恢复意图的 Profile；脚本和更新器不得代为停止或清除恢复意图。
5. 若要重启 Windows AgentHost，脚本会在 Windows 上构建 `packages/agent-host`，再运行 `packages/agent-host/lib/cli.js`。默认配置位置为 monorepo 根目录的 `agent-host.config.json`（该文件已被 Git 忽略）；也可用 `-AgentHostConfig <路径>` 指向其他本地配置。配置缺失时脚本会停止，不会生成空配置。不要把 Token 提交到仓库。只构建而不重启时可加 `-SkipWindowsAgentHostRestart`。

## 63 直连

63 的 AgentHost 连接 Windows 指定局域网地址的 `19830/ws/nodes`。代理只接受 63 的 WebSocket 请求，核对 WSL 监听进程属于 `tle`，并确认匿名升级请求返回 `401` 后才转发到 `127.0.0.1:19830`。Profile 负责鉴权。请仅在受信任的网络使用当前 `ws` 连接。

```powershell
.\packages\superagent\scripts\build-and-deploy.ps1 -ProxyAction Status
.\packages\superagent\scripts\build-and-deploy.ps1 -ProxyAction Ensure
.\packages\superagent\scripts\build-and-deploy.ps1 -ProxyAction Ensure -EnableProfileListener
.\packages\superagent\scripts\build-and-deploy.ps1 -ProxyAction Stop
```

`-ProxyAction` 仅管理代理，跳过构建。`Ensure` 会复用本仓库的后台代理。`-EnableProfileListener` 可为配置好接入凭据的 `tle` 热启用回环监听，保留现有 Hub 连接。停止代理会断开 63。网卡地址、发行版、用户或端口变更时，先停止代理，核对脚本开头的设置和 63 的直连地址，再执行 `Ensure`。代理不修改防火墙或开机启动项。

普通构建可用 `-SkipProxy` 跳过代理检查。代理就绪且连接数为 0 时，请核对 63 的服务、连接地址、接入凭据以及 Windows 防火墙是否允许来自 63 的连接。还可以在 `tle` 的执行器页面确认远程节点在线。

## 部署到 63

只有显式加 `-DeployServer63` 才会连接目标服务器。`-SkipServer63Deploy` 仍可用于显式跳过。部署前确认目标服务器没有正在执行的任务，目标机已经安装 Node、应用依赖和 `agent-host.service`。本机需要 Python 和 Paramiko。脚本从运维凭据文件读取 SSH 配置并校验主机指纹，复用目标机已有的直连凭据。首次配置时可通过环境变量 `AGENTHOST_SUPERAGENT_TOKEN` 提供接入凭据，请勿提交到仓库。

部署脚本通过 `-CredentialsFile` 读取运维凭据文件；未显式传参时读取环境变量 `SUPERAGENT_CREDENTIALS_FILE`。请在本机安全地设置该变量或在命令行传入文件路径，不要把实际路径或凭据文件加入文档、命令样例或 Git。

部署使用本次 WSL 构建的 `packages/agent-host` CLI（独立于 SuperAgent 插件的 `lib`），更新 `lib` 和 `package.json`，保留已有节点身份及状态目录。发现已启用的 Hub 或其他直连目标时会停止部署。完成后检查 systemd 服务和代理上的 WebSocket 连接。依赖发生变化时需另行同步 63 的运行依赖。
