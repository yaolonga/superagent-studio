# CLI 与 npm 分发

管理台使用 `superagent-studio` 作为统一 CLI 入口。正式 Studio 包同时携带 Studio 和版本匹配的 SuperAgent 运行包，并通过 npm 运行时依赖调用 AgentHost 公开 CLI。网页与 CLI 更新共用启动器；确认新版 Studio 和运行包都已就绪后才提交，启动失败会一起回滚。

## 安装与启动

npm 正式发布后，可使用以下命令全局安装：

```sh
npm install -g @superagent-studio/studio
superagent-studio start --open
```

临时启动或固定 CLI 安装版本：

```sh
npx --yes --package @superagent-studio/studio@latest -- superagent-studio start --open
npm install -g @superagent-studio/studio@0.4.0
```

以上 npm 安装命令需要 registry 已发布对应版本，文档中的 `0.4.0` 为参数示例。GitHub Release 标签采用完整的 `superagent-studio@vX.Y.Z`；下载目标 `job.to` 只传纯版本 `X.Y.Z`。发布包随附预构建的管理台与匹配运行包，无需获取独立 SuperAgent 仓库，也不依赖客户端 Git 或 pnpm。

源码开发请在 monorepo 根目录运行 `pnpm install`。之后可以直接用 `pnpm studio:build:start` 完整构建 Studio 和 SuperAgent 并后台启动，启动参数放在 `--` 后。后台启动会比对已有归档：清单与归档校验通过，且版本、文件路径、内容与执行权限都一致时复用原包，避免只因重新打包的时间或 Git 提交变化就要求停止项目。`pnpm studio:stop` 只停止托管的后台 Studio。

若只构建，可运行 `pnpm build`（完整工作区）或 `pnpm studio:build`（Studio 与运行包），两者和正式打包都会生成新归档。前台启动已构建版本使用 `pnpm studio:start`。源码模式下正式自更新不会替换开发运行包。

省略 `start` 时默认启动。运行环境、监听地址、端口和 WSL 发行版都可以显式指定：

```sh
superagent-studio start --root /home/user/studio --port 3090 --host 127.0.0.1 --wsl-distro Ubuntu-22.04
superagent-studio --help
superagent-studio --version
```

`--help`、`version` 和 `--version` 在运行环境探测前返回，可在没有 WSL 的机器上执行。版本命令显示当前 CLI 安装包的版本；网页显示实际运行的 Studio 版本，二者可能在 CLI 已准备更新、而新版本尚未通过同入口 `start` 切换时不同。

## 启动时提示项目尚未停止

Studio 只在需要切换或恢复内置 SuperAgent 运行包时要求项目停止。如果项目仍在运行、期望状态为 `running` 或上次停止未获确认，启动器会列出受影响的项目和处理命令。仅停止 Studio 不会停止项目。

即使网页无法打开，也可以在仓库根目录使用已构建的 CLI。先查看项目，在确认任务可以中断后，只停止提示中的项目（将 `example-project` 换为实际 ID）：

```sh
node packages/studio/dist/server/cli.mjs project list
node packages/studio/dist/server/cli.mjs project stop example-project
```

如果启动时指定了 `--root` 或 `--wsl-distro`，请使用提示中带有对应参数的命令。确认停止成功后再重试原启动命令，例如 `pnpm studio:build:start`。手动停止的项目不会自动恢复，可在 Studio 的「项目」页面重新启动。无需删除运行包或项目数据。

## 更改监听地址和端口

在「系统 → 服务器配置」编辑 SuperAgent Studio 与执行器 Hub 共用的地址和端口。配置保存在当前运行根的 `config/server.json`，Windows 宿主机模式下位于所选 WSL 发行版中。仅本机访问可用 `127.0.0.1`，局域网可用本机网卡 IP 或 `0.0.0.0`。IPv6 地址直接填写 `::1` 等地址，浏览器访问时使用 `http://[::1]:3090` 形式。端口须为 1024 至 65535 之间的整数。

保存后，当前 SuperAgent Studio 继续监听旧地址。按以下步骤应用新配置。

1. 在服务器配置页面复制启动命令。该命令保留原运行根和 WSL 发行版，省略 `--host`、`--port`。若终端设置了 `HOST`、`PORT`，需要取消对应的环境变量覆盖。
2. 在运行 Studio 的终端按 `Ctrl+C`，等待整个 Studio 退出，再执行刚复制的命令。使用默认实例时，全局安装可用 `superagent-studio start`，源码构建后在 monorepo 根目录用 `pnpm studio:start`。单独重启 Profile、agent-host 或通过版本更新切换管理台子进程都不会重新加载监听配置。
3. 从启动日志打开管理台，确认「当前监听」和「已保存」一致。在「执行器」页面查看实际地址，更新 agent-host 和 SuperAgent 的连接配置。`0.0.0.0` 用于监听，客户端使用对应网卡的实际 IP。

地址和端口各自按以下优先级选择。命令行 `--host`、`--port` 优先，其次为环境变量 `HOST`、`PORT`，再其次为已保存的值，缺省使用 `127.0.0.1` 和 `3090`。例如仅指定 `--port 4090` 时，地址仍会读取 `HOST` 或已保存的值。新地址无法绑定时，可用 `superagent-studio start --host 127.0.0.1 --port 3090` 临时启动原实例，按需保留原 `--root` 和 `--wsl-distro`，再从页面修正并重启。

管理台的隔离更新记录按运行根、宿主安装、监听地址、端口和 WSL 发行版区分。更改监听配置后请在新地址核对运行版本。

## Windows 与 WSL 端口转发

Studio 可在自身进程内运行 TCP 转发器，不需要单独常驻旧的 `wsl-port-forward.mjs`。转发默认在所有平台关闭。

可在「系统 → 服务器配置」的「端口转发」Tab 中通过 Switch 启用，从下拉列表选择监听网卡（网卡名称与 IP），再设置目标 IP 和端口范围。「服务监听」Tab 单独管理 Studio 与 Hub 的监听配置；切换 Tab 保留未保存的表单。默认转发目标是 `127.0.0.1`，默认范围是 `19830–19840`，包含首尾且最多 128 个端口。目标使用与监听端相同的端口。Windows 下需确保宿主机能够通过目标 IP 访问 WSL 服务；也可显式填写实际 WSL IP，页面不会自动发现或更新 WSL IP。

配置保存在当前运行根的 `config/port-forward.json`，保存不会立即开启转发或中断现有连接，手动重启 Studio 后生效，无需重启项目实例。页面区分当前运行参数和已保存表单，展示成功监听端口、启动失败原因和环境变量覆盖提示，可点击「刷新状态」重新读取运行状态。端口成功监听只表示转发入口已建立，不代表目标服务当前可达。

原有环境变量仍可使用，并按字段优先于已保存配置；若页面提示覆盖，请在下次启动前移除相应变量。显式配置开关和 Windows 私网网卡地址的示例：

```powershell
$env:SUPERAGENT_MANAGER_PORT_FORWARD = '1'
$env:SUPERAGENT_MANAGER_PORT_FORWARD_HOST = '192.0.2.10' # 示例地址；替换为本机实际私网 IPv4
# 可选：默认 19830–19840，目标默认为 127.0.0.1 相同端口
$env:SUPERAGENT_MANAGER_PORT_FORWARD_START = '19830'
$env:SUPERAGENT_MANAGER_PORT_FORWARD_END = '19840'
superagent-studio start
```

也可用 `SUPERAGENT_MANAGER_PORT_FORWARD_TARGET_HOST` 指定目标 IPv4/IPv6。转发器随 Studio 启停；单个端口绑定失败会记入日志并跳过该端口，其它可用端口继续工作。设置监听地址为 loopback 会被拒绝，以避免把 `127.0.0.1:端口` 转发回自身形成循环。

> [!WARNING]
> 这是透明 TCP 转发，不提供来源地址限制或额外鉴权。当前只接受具体网卡 IP，不接受 `0.0.0.0` 或 `::`；应绑定需要使用的私网网卡，并在防火墙中限制可信来源。Profile 自身 listener 的 token/连接开关仍由 Orchestrator 的现有设置管理，Studio 不额外复制一套 Profile 配置。

## Studio 更新

当前默认来源为 GitHub Release，要求正式稳定版本和完整构建资产，不在用户机器上执行源码构建：

```sh
superagent-studio update
superagent-studio update 0.4.0
superagent-studio update --tag superagent-studio@v0.4.0 --repo yaolonga/superagent-studio
```

位置版本和 `--version` 选项会按 `superagent-studio@v<版本>` 查找 Studio Release。`--tag` 使用真实的完整标签，例如 `superagent-studio@v0.4.0`；GitHub 下载任务的 `job.to` 始终使用纯版本 `0.4.0`。Studio 与该版本相匹配的 SuperAgent 运行包作为同一下载资产的一部分校验，不单独更新插件。

npm 发布后，可以从 npm registry 更新：

```sh
superagent-studio update --source npm
superagent-studio update 0.4.0 --source npm
superagent-studio update --source npm --registry https://registry.npmjs.org
```

npm 来源固定为 `@superagent-studio/studio`，仅接受 `latest` 或完整的稳定版本号。默认 registry 为 `https://registry.npmjs.org`；可显式指定 `--registry`，或沿用环境变量 `npm_config_registry`。自更新读取公开 registry 元数据，不读取本地 `.npmrc` 的认证令牌，不支持需要 npm 登录的私有 registry。

两种来源都先下载到宿主机用户目录的独立版本存储中，验证包名、版本、Node.js 要求、完整性摘要、服务端入口、网页资产、自更新协议和随包运行包的匹配清单，再等待应用。npm 校验使用 registry 提供的 SRI，旧元数据可使用 SHA-1 `shasum`；GitHub Release 使用 SHA256。自更新不执行包内安装脚本，也不覆盖全局 npm 包或源码工作树。正式安装和更新依赖已构建的包，不调用独立 SuperAgent 仓库、Git 或 pnpm；仅接受支持管理台自更新协议且带有匹配运行包的版本。

升级前，用户必须停止所有正在运行或有自动恢复意图的 Profile。更新器不得自动停止或改写任何 Profile；Profile 前置条件未满足时网页和 CLI 更新都会拒绝继续。网页更新由启动器准备并启动新版，待 Studio 与匹配运行包均确认就绪后整体提交；启动失败时两者一起回滚。

进入或刷新管理台网页时，会自动检查 SuperAgent Studio 的正式 Release。发现高于实际运行版本的稳定版后，弹窗显示当前版本、更新目标和发布说明；点击“前往更新”进入“环境 → 版本与更新”，再按页面提示执行升级。已有未完成的更新任务时，弹窗提供“查看更新进度”。弹窗不会自动安装或重启。

点击“稍后”、关闭按钮或按 Esc，仅关闭本次页面的提示，浏览器刷新后仍会检查并提示。同一页面内切换栏目不会重复弹出；检查失败或没有新版时不弹窗。自动检查只查询管理台版本，不额外探测插件或 DSH 环境，结果最多缓存 10 分钟；更新页的“重新检测”可立即重查。

CLI `update` 校验并准备匹配的新版，但不会直接切换全局 CLI，也不会停止 Profile。准备完成后，通过同一个 `superagent-studio start` 入口启动时才切换到已准备版本；启动器待 Studio 和内置运行包都就绪后提交，任何启动失败都会恢复两者旧版。源码模式继续使用开发工作树的运行包，不会被正式自更新替换。

正在执行配置写入、环境安装、项目创建或登录等互斥操作时，需先等待操作结束，再确认 Profile 前置条件后更新。

如果需要更新全局 npm 的 CLI 本身，应使用与网页运行版本匹配的官方包。更换 CLI 前先按运行参数停止当前 Studio；安装不匹配版本不会单独替换内置运行包。

只有 `active.json` 中的 `launcherVersion` 与当前 CLI 版本完全一致时，启动器才会加载记录指定的隔离版本。版本不符或缺失时，启动器使用当前 CLI 自带的管理台，并取消指向该隔离版本的待应用任务。缺少 `launcherVersion` 的旧记录会原样保留。

`npx` 不同版本一般使用不同缓存目录，各自保存版本选择。需要长期运行时建议使用全局安装并固定运行参数。

## Studio 与内置运行包

SuperAgent 不作为独立插件更新。每个正式 `@superagent-studio/studio` 包同时携带 Studio 与匹配版本的 `dsh-superagent` 运行包；本机 Agent 模型测试从 Studio 的 `@superagent-studio/agent-host` npm 依赖调用公开 CLI，AgentHost 不复制进插件运行目录。更新时只接受 Studio 与运行包版本匹配的完整安装包；不读取独立仓库或分支，也不单独安装、构建、升级或回滚插件。独立 AgentHost 产品仍保留原有独立发布范围。

## CLI 运维与外部 AI 接入（MCP）

除启动、更新与离线救灾命令外，CLI 还通过运行中 Studio 的 HTTP 接口提供统一运维与派单能力（自动读取本地 `server.json` 与访问密钥，也支持 `--url` / `--token` 或环境变量 `SUPERAGENT_STUDIO_URL`、`SUPERAGENT_STUDIO_TOKEN`）：

```sh
superagent-studio status --json
superagent-studio doctor [--project demo] --json
superagent-studio project restart demo --json
superagent-studio project tickets demo --state open --limit 20
superagent-studio project threads demo --filter subscribed --limit 20
superagent-studio project logs demo --lines 200
superagent-studio dispatch list [--project demo] --json
superagent-studio dispatch status <dispatchId> --json
superagent-studio dispatch send --project demo --title "标题" --text "任务内容与验收条件"
superagent-studio dispatch followup --project demo --dispatch <dispatchId> --text "补充需求"
superagent-studio executor list --json
superagent-studio storage [status|scan] --json
superagent-studio approval list --json
```

### MCP 权限分档

MCP 工具按三档层级权限过滤，防止外部 AI 误操作：

- `read`（12 个工具）：状态、项目、工单、线程、日志、交接单、执行器、空间快照、体检、待审批单、可审批操作目录。
- `dispatch`（15 个工具，本地 `stdio` 默认）：包含 `read`，额外支持 `studio_dispatch_task`、`studio_dispatch_followup`、`studio_propose_operation`（仅提交到 Studio/飞书人工审批队列，不直接执行高危写操作）。
- `ops`（18 个工具）：包含 `dispatch`，额外支持 `studio_project_lifecycle`（启停/重启）、`studio_ticket_action`（重试/停止工单）、`studio_scan_storage`（触发空间扫描）。

### 本机 stdio 模式

适合 Cursor、Claude Desktop、Antigravity、Codex 等本机 MCP 宿主，无需额外开放端口：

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

可按需追加 `"--scope", "read"`、`"--scope", "ops"` 或 `"--allow-write"`。

### 远程 Streamable HTTP 模式（`POST /mcp`）

Studio 内置无状态 `POST /mcp` 端点，使用独立的分权 Bearer 令牌（`ssm_...`，磁盘仅存 SHA-256 摘要，创建时仅显示一次明文）：

```sh
superagent-studio token create --label "cursor-remote" --scope dispatch
superagent-studio token list
superagent-studio token revoke <tok_id>
```

远程客户端可直接连接 `http://<Studio地址>/mcp`（附带 `Authorization: Bearer ssm_...`），也可通过本地 `stdio` 代理接入（无需本地 WSL 或运行根）：

```json
{
  "mcpServers": {
    "superagent-studio-remote": {
      "command": "superagent-studio",
      "args": ["mcp", "--url", "http://10.1.102.48:3091"],
      "env": {
        "SUPERAGENT_STUDIO_TOKEN": "ssm_your_scoped_token"
      }
    }
  }
}
```

> [!WARNING]
> `/mcp` 已拒绝跨源浏览器 `Origin` 请求，且分权令牌无法访问 `/api/mcp/tokens` 或管理台 Cookie 接口。跨公网或不可信网络部署时，请配合反向代理 TLS 与防火墙限制来源。

## 打包与发布

根目录 GitHub Actions 使用项目固定的 `pnpm@10.33.2`。先执行随包运行包隔离测试，再只调用一次 `pnpm --filter @superagent-studio/studio pack`，由 Studio `prepack` 自动构建 Studio、依赖工作区和内置运行包。不要预先重复构建，也不要在发布阶段再次打包。

打包后核对外层 tgz 的包名、版本、CLI、服务端入口、网页资产、自更新协议与运行包文件，并针对解包目录验证内置运行包：

```sh
python3 packages/studio/scripts/install-bundled-superagent.py --package <解包后的 package 目录> --verify
```

隔离测试命令为 `python3 packages/studio/tests/bundled-runtime.test.py`，只操作测试临时目录，不访问实际运行根。校验器使用 POSIX `fcntl`，请在 Linux、WSL 或 macOS 的 `python3` 下运行，不能直接使用 Windows Python。

CI 为唯一 tgz 生成并核验 `SHA256SUMS.txt`，在 `prepack` 已生成 workspace 声明文件后执行类型检查；任一检查失败都不能发布。npm 直接发布已验证的同一 tgz，并用 `--ignore-scripts` 禁止发布时再次运行生命周期脚本；GitHub Release 附加该 tgz 和校验文件。正式标签保留 `superagent-studio@vX.Y.Z`；用于 GitHub 下载的 `job.to` 只能是纯版本号 `X.Y.Z`。独立 AgentHost 继续由自己的标签及现有工作流发布。完整流程见[发版指南](../../../docs/releasing.md)。
