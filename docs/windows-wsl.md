# Windows 与 WSL 本地开发

在 Windows PowerShell 中操作。Manager 仓库和插件仓库各有一个入口。

| 操作 | 运行目录 | 命令 |
|---|---|---|
| 构建并后台启动或重启 Manager | `dsh-superagent-manager` | `npm run build:start` |
| 停止该入口托管的 Manager | `dsh-superagent-manager` | `npm run manager:stop` |
| 只在 WSL 验证构建 | `dsh-superagent-prototype-verify` | `.\scripts\build-and-deploy.ps1 -CheckOnly` |
| 构建并同步，检查代理，重启本机 AgentHost | 插件仓库 | `.\scripts\build-and-deploy.ps1` |
| 同上，并重启货车标签 Profile `tle` | 插件仓库 | `.\scripts\build-and-deploy.ps1 -RestartProfile` |
| 同上，并更新 63 的 AgentHost | 插件仓库 | `.\scripts\build-and-deploy.ps1 -RestartProfile -DeployServer63` |

## 构建和运行

1. 先启动 Manager。Windows 上的 AgentHost 沿用工作区的 `agent-host.config.json`，连接 Manager Hub。脚本会从 Manager 确认该节点已连接。重启 AgentHost 会影响它托管的任务，需要保留时加 `-SkipWindowsAgentHostRestart`。
2. 脚本在 `Ubuntu-22.04` 使用 Manager 的 Linux 用户和 Node 工具链构建当前工作区快照，包含未提交代码。需要 WSL 中已有 `rsync`、`flock`、Python 3 和 Manager 工具链。清单、锁文件和依赖匹配时复用现有依赖。加 `-ForceInstall` 可强制重装。重装后旧依赖保留在 `~/.cache/dsh-superagent-manager/` 下的 `previous.*` 目录。
3. 构建成功才把源码和 `lib` 发布到 `~/.dsh-superagent-manager/bundles/dsh-superagent`，再镜像到工作区 `lib`。请只在 `lib` 中放生成文件。所有链接此 bundle 的 Profile 在下次启动时加载新版本。
4. `-RestartProfile` 通过本机 Manager 启动或重启 `tle`。检测到运行中或排队的任务时会暂停这次操作，避免中断任务。默认保留 Profile 进程。

## 63 直连

63 的 AgentHost 连接 Windows 指定局域网地址的 `19830/ws/nodes`。代理只接受 63 的 WebSocket 请求，核对 WSL 监听进程属于 `tle`，并确认匿名升级请求返回 `401` 后才转发到 `127.0.0.1:19830`。Profile 负责鉴权。请仅在受信任的网络使用当前 `ws` 连接。

```powershell
.\scripts\build-and-deploy.ps1 -ProxyAction Status
.\scripts\build-and-deploy.ps1 -ProxyAction Ensure
.\scripts\build-and-deploy.ps1 -ProxyAction Ensure -EnableProfileListener
.\scripts\build-and-deploy.ps1 -ProxyAction Stop
```

`-ProxyAction` 仅管理代理，跳过构建。`Ensure` 会复用本仓库的后台代理。`-EnableProfileListener` 可为配置好接入凭据的 `tle` 热启用回环监听，保留现有 Hub 连接。停止代理会断开 63。网卡地址、发行版、用户或端口变更时，先停止代理，核对 PowerShell 脚本开头的设置和 63 的直连地址，再执行 `Ensure`。代理不修改防火墙或开机启动项。

普通构建可用 `-SkipProxy` 跳过代理检查。代理就绪且连接数为 0 时，请核对 63 的服务、连接地址、接入凭据以及 Windows 防火墙是否允许来自 63 的连接。还可以在 `tle` 的执行器页面确认远程节点在线。

## 部署到 63

只有显式加 `-DeployServer63` 才会连接 63。原有的 `-SkipServer63Deploy` 仍可用。部署前确认 63 没有正在执行的任务，目标机已经安装 Node、应用依赖和 `dsh-agent-host.service`。本机需要 Python 和 Paramiko。脚本从运维凭据文件读取 SSH 配置并校验主机指纹，复用目标机已有的直连凭据。首次配置时可通过环境变量 `AGENTHOST_SUPERAGENT_TOKEN` 提供接入凭据，请勿提交到仓库。

部署更新 `lib` 和 `package.json`，保留已有节点身份及状态目录。发现已启用的 Hub 或其他直连目标时会停止部署。完成后检查 systemd 服务和代理上的 WebSocket 连接。依赖发生变化时需另行同步 63 的运行依赖。
