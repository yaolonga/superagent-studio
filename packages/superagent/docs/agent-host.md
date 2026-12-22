# AgentHost 本机管理

`agent-host` 是独立于 SuperAgent 插件的执行节点进程。它可以作为服务端等 SuperAgent 连接，也可以主动连接多个 SuperAgent，还可以连接 SuperAgent Studio 执行器 Hub。三种方式可以同时启用。

## 构建与启动

在 Windows 与 WSL 环境下开发时，参见 [Windows 与 WSL 本地开发](windows-wsl.md)。

在 `superagent-studio` monorepo 根目录构建 AgentHost：

```sh
pnpm agent-host:build
```

默认配置文件位于 `~/.superagent-studio/agent-host/agent-host.config.json`。在执行机上运行以下命令启动 AgentHost 和本机管理页。

```sh
node packages/agent-host/lib/cli.js start
```

终端会打印管理页地址，默认是 `http://127.0.0.1:19831`。尚未配置连接时，直接在管理页填写并保存，再点「启动」接入。页面可管理 state 文件夹、节点 ID、SuperAgent `servers` 列表、SuperAgent Studio `hub` 地址和 Token，以及可选的 AgentHost 直连监听配置。管理页只监听本机回环地址。

在「本机执行器」中重新检测并展开某个 CLI，可查看程序路径、版本和检测结果。安装、登录、切换节点与常见问题见[本机和远程 CLI Worker](integrations/cli-workers.md)。只在远端执行时，插件所在电脑无需安装同一个 CLI。

管理页中的「作为服务端」「作为客户端」「连接 SuperAgent Studio Hub」分别对应 `listen.enabled`、`serversEnabled`、`hub.enabled`。关闭开关会保留已填写的配置。旧文件省略开关时，已配置的路径仍会启用。执行节点至少需要启用一种连接方式。已接入的节点修改配置后可在管理页点「重启」重新加载连接。点击「停止」会同时关闭执行节点和管理页。

## CLI 命令

```sh
node packages/agent-host/lib/cli.js --help         # 只显示命令帮助
node packages/agent-host/lib/cli.js providers      # 在当前环境检测 CLI 并输出 JSON，无需启动节点
node packages/agent-host/lib/cli.js start          # 前台启动 AgentHost 和管理页
node packages/agent-host/lib/cli.js start -d       # 后台启动 AgentHost 和管理页
node packages/agent-host/lib/cli.js restart        # 前台重启并保持当前终端
node packages/agent-host/lib/cli.js restart -d     # 后台重启
node packages/agent-host/lib/cli.js stop           # 停止执行节点、托管执行进程和管理页
node packages/agent-host/lib/cli.js status         # 查看运行状态、PID 和管理页地址
node packages/agent-host/lib/cli.js routes         # 列出控制器和 Profile 的已有路由绑定
```

上述命令都支持 `--config <路径>`，可为不同节点指定独立配置和 PID 文件。

```sh
node packages/agent-host/lib/cli.js start -d --config ./agent-host.config.json
node packages/agent-host/lib/cli.js restart -d --config ./agent-host.config.json
node packages/agent-host/lib/cli.js stop --config ./agent-host.config.json
```

在同一份配置文件加入 `ui.host` 和 `ui.port`，就可以为每个节点固定管理页地址。例如 `"ui": { "host": "127.0.0.1", "port": 19831 }`。管理页只接受 `localhost`、`127.x.x.x` 或 `::1`，省略的字段使用默认值 `127.0.0.1` 和 `19831`。

`start` 和 CLI `restart` 会读取这两个字段，`--ui-host` 和 `--ui-port` 可以临时覆盖。未设置 `ui` 时，`restart` 沿用当前实例的管理页地址。修改管理页地址后用 CLI `restart` 生效。网页上的「重启」只重新加载执行连接。

同目录下的 `a.json` 和 `b.json` 分别使用 `a.json.pid` 和 `b.json.pid`。每个运行实例独占一条由配置文件实际路径确定的本机控制通道。`status`、`stop` 和 `restart` 会通过该通道核对 PID 和本次启动的实例标识。实例不匹配、未就绪或超时时，命令会报错并保留现场。`stop` 会等待当前节点关闭执行会话和数据库，确认完成后才允许重启。

从使用共享 `agent-host.pid` 的旧版本升级时，请先在原启动终端关闭旧进程并确认已退出，再用新版本启动。新版无法通过旧 PID 文件识别或停止旧进程。

构建后若将仓库作为 npm 包安装，`bin` 入口名为 `agent-host`；在源码工作区中可直接使用上面的 `node packages/agent-host/lib/cli.js` 命令。

## 核验旧执行进程是否已停止

执行机异常退出后，如果工单显示 `ownedWork: unknown`，旧进程可能仍能写入工作区。先让节点重新连接并完成取消与对账。若仍无法确认停止，请到实际执行机器上核验。单纯断网时应恢复连接，避免把离线当作停止。

**远端执行器**使用该节点原有配置。先停止 AgentHost，再列出该节点尚未确认停止的执行记录。

```sh
node packages/agent-host/lib/cli.js stop --config ./agent-host.config.json
node packages/agent-host/lib/cli.js unconfirmed --config ./agent-host.config.json
```

**插件本机执行器**需要先停止对应的 SuperAgent 插件实例，再指定该实例的 `stateDir`。这里仅能核验插件本机执行的任务，控制面保存的远程执行记录需要在对应 AgentHost 上核验。

```sh
node packages/agent-host/lib/cli.js unconfirmed --local-state-dir /srv/superagent/state
```

逐条核对 `nodeId`、`controllerId`、`profileId`、`ticketId` 和执行机工作区 `workspace`。检查进程树及工作区占用，确认原 Worker 和派生进程都已停止。**命令只记录人工核验结果，不会自动结束进程。** 若 `workspace` 为 `null`，路径缺失或无法确定归属，命令会拒绝确认。请核对原机器、配置与目录保留情况，不要用新建的空目录替代旧工作区。

确认后，按执行模式选择下面一条命令。将示例中的工单 ID、Attempt ID、fence 和绝对路径全部替换为 `unconfirmed` 输出的同一条记录，证据填写实际核查过程。`--evidence` 去除首尾空白后须为 1 到 1000 个字符。命令行可能保留在终端历史中，请勿写入凭据或对话正文。

```sh
node packages/agent-host/lib/cli.js confirm-stopped --config ./agent-host.config.json --ticket ticket-a --attempt att-1 --fence 3 --workspace "/实际执行机工作区绝对路径" --evidence "已核对进程树，旧任务及派生进程均已退出，工作区无人写入"
node packages/agent-host/lib/cli.js confirm-stopped --local-state-dir /srv/superagent/state --ticket ticket-b --attempt att-2 --fence 1 --workspace "/实际本机工作区绝对路径" --evidence "已核对进程树和目录占用，旧任务已停止"
```

两个命令都要求显式指定 `--config` 或 `--local-state-dir`，且状态目录必须可独占。确认结果写入本机账本，包含操作系统用户名、时间、核验依据和原状态。命令不回显审计内容。重复确认、任务身份不匹配或 `ownedWork` 已变更时，原记录会保留。

成功后该次执行保留为失败，错误码为 `STOP_MANUALLY_CONFIRMED`。重新启动原 AgentHost 或插件，让控制面完成对账，再按工单状态决定是否重试。该命令不直接启动任务或变更工单验收结果。

## 配置示例

连接 SuperAgent Studio Hub：

```json
{
  "nodeId": "worker-windows-01",
  "stateDir": "~/.superagent-studio/agent-host",
  "servers": [],
  "hub": {
    "endpointUrl": "ws://studio.example.test:3090/ws/execution-hub/node",
    "token": "由 SuperAgent Studio 为远程执行器生成的 Token"
  }
}
```

直连一个或多个 SuperAgent 服务端时，将端点放在 `servers` 数组中。直连服务端和 Hub 可同时配置，节点会分别建立连接：

```json
{
  "nodeId": "worker-linux-01",
  "stateDir": "/var/lib/agent-host",
  "servers": [
    { "url": "ws://superagent-a:19830/ws/nodes", "token": "节点授权令牌" },
    { "url": "wss://superagent-b.example/ws/nodes", "token": "另一节点授权令牌" }
  ]
}
```

`stateDir` 保存节点身份、执行账本、SQLite 数据库、工作区和产物。迁移此目录前应停止 AgentHost，并完整复制目录；不要让两个运行中的节点共用同一 state 文件夹。

## 智能体执行默认值

在本机管理页展开已检测到的 Codex，点击「配置执行默认值」，可以编辑模型、思考程度和沙箱权限。选择「沿用默认」会移除该字段的节点值。默认值按节点和智能体保存在 `stateDir` 下。保存后即用于该节点新建的执行会话，无需重启。现有会话的后续消息和原生恢复继续使用启动时保存的选项。选择沿用 CLI 自身的模型或思考程度时，由执行机上的原生配置决定。

需要通过 SuperAgent Studio 查看或编辑时，在「连接 SuperAgent Studio Hub」下将「Hub 的智能体配置权限」设为「只读」或「允许读写」，保存后在管理页点「重启」。这个开关默认为关闭。两个页面读写同一份配置。仅使用直连时可继续通过 AgentHost 本机页面管理。

支持节点默认值的插件只让 Profile 中显式填写的值覆盖节点默认值。旧插件沿用原有的启动参数。需要明确限制沙箱权限时，可在 AgentHost 配置文件加入 `"providerPolicies": { "codex": { "sandbox": ["read-only"] } }`，同时将节点默认值设为 `read-only`。这项本地限制会检查所有新启动和原生会话恢复，超出范围的请求会被拒绝。更改权限上限后需要重启 AgentHost。智能体的登录仍在执行机上由运行 AgentHost 的系统用户完成。

若从备份回滚 `agent-host.sqlite`，请停机回滚，并在重新启动之前运行 `agent-host rekey-config-store --config <配置文件>`。命令会保留恢复后的默认值，更新配置版本的存储身份。SuperAgent Studio 和本机页面需重新读取配置后再保存。

已连接 SuperAgent Studio Hub 的 AgentHost 可接受已登录的 SuperAgent Studio 发起一次模型测试。测试由节点上已安装的智能体执行，沿用节点的认证和模型配置。可在 AgentHost 管理页关闭「允许 SuperAgent Studio 发起模型测试」，或设置 `hub.agentModelTestEnabled` 为 `false`。保存后重启节点生效。该设置独立于「Hub 的智能体配置权限」。

## 迁移已有连接

同一个 SuperAgent Studio 的 SuperAgent 客户端只换 Hub 地址或端口时，保留客户端 ID、控制器 ID 和 Profile，更新两端的 Hub 地址，重启 AgentHost 即可。换成另一种接入方式或在 SuperAgent Studio 中删除、重建 SuperAgent 客户端时，需要在执行机上显式迁移该归属。客户端 ID 可在 SuperAgent Studio 的 SuperAgent 节点「查看连接配置」里找到。

先让该归属下的任务正常结束，在本机管理页保存目标配置并保留原 `stateDir` 和节点 ID。保存后用 CLI 停机，再运行 `routes` 核对 `controllerId`、`profileId` 和旧地址，复制对应的 `routeId`。以下示例将旧路由切换到 Hub，请换成实际的路由 ID 和 SuperAgent 客户端 ID。

```sh
node packages/agent-host/lib/cli.js stop --config ./agent-host.config.json
node packages/agent-host/lib/cli.js routes --config ./agent-host.config.json
node packages/agent-host/lib/cli.js rebind --from <routeId> --to hub --client <SuperAgent客户端ID> --config ./agent-host.config.json
node packages/agent-host/lib/cli.js start -d --config ./agent-host.config.json
```

迁移到直连时将 `--to hub --client <SuperAgent客户端ID>` 替换为 `--to listen`（AgentHost 监听）或 `--to server:1`（AgentHost 主动连接 `servers` 的第 1 项，序号从 1 开始）。目标必须已在当前配置中。`--client` 填 SuperAgent Studio 分配给 SuperAgent 的 UUID，勿填 Token。

`rebind` 只更新选定归属的连接地址和客户端绑定，保留工单、执行账本及其他归属。状态目录仍在使用、旧路由已变更、目标被占用、任务未确认停止或命令尚未结算时，命令会拒绝迁移。请通过原连接核对任务状态。旧版 AgentHost 没有状态目录锁，升级前须先停止旧进程。迁移后如需切回，保留原配置，重新运行 `routes`，使用最新的 `routeId` 迁回原目标。

## AgentHost 作为服务端

在每台执行机上打开管理页，开启「作为服务端」，填写监听地址、端口和 Token。各台机器使用不同的节点 ID。以下示例同时允许这台执行机主动连接另一个 SuperAgent。只需要监听时将 `serversEnabled` 改为 `false` 即可。

```json
{
  "nodeId": "worker-windows-01",
  "stateDir": "~/.superagent-studio/agent-host",
  "serversEnabled": true,
  "servers": [
    { "url": "ws://superagent-b:19830/ws/nodes", "token": "controller-b-token" }
  ],
  "ui": { "host": "127.0.0.1", "port": 19831 },
  "listen": {
    "enabled": true,
    "host": "0.0.0.0",
    "port": 19840,
    "token": "worker-01-token"
  }
}
```

`listen.host` 和 `listen.port` 供插件直连。`127.0.0.1` 仅用于本机。监听 `0.0.0.0` 或 `::` 时，管理页列出对应协议族的网卡地址。选择从插件所在网络能访问的地址，跨机器或 WSL 时尤其要注意这一点。

## 一个 SuperAgent 直连多台执行机

1. 打开插件「执行 → 远程节点接入与发现」，开启「主动直连 AgentHost」。
2. 每台执行机点一次「添加连接」，填入管理页展示的 `ws://机器地址:端口/ws/nodes` 和该机的监听 Token。使用 TLS 代理时可以填 `wss://`。
3. 保存后直接生效。确认每一行显示「在线」和预期的节点 ID，再按工单路由或执行设置选择具体节点。多连接只扩展可用节点，不会自动搬迁已绑定的工单。

下面是插件 `executor.remoteServer` 的等价配置。示例中的 Token 需要替换成各自执行机的实际值。

```json
{
  "serverEnabled": false,
  "clientEnabled": true,
  "clients": [
    { "url": "ws://worker-01.example.test:19840/ws/nodes", "token": "worker-01-token", "enabled": true },
    { "url": "ws://worker-02.example.test:19840/ws/nodes", "token": "worker-02-token", "enabled": true }
  ]
}
```

旧版单地址配置会按一行显示，保存后转为列表。面板不会回显直连 Token。地址不变时留空可保留原值，勾选清除可移除原值，改地址后请重新填写。单条停用、删除或修改 Token 不会中断其他节点。关闭「主动直连 AgentHost」可保留列表并停止所有主动直连。

若显示「正在重试」，检查地址、端口、Token 和执行机是否已加载保存的配置。若显示「节点 ID 冲突」，检查是否重复添加了同一台机器、两台执行机复用了节点 ID，或原地址对应的节点 ID 已改变。每台机器请设置唯一且稳定的 ID，不能使用本机保留名 `self`。

插件会记住首次确认的节点 ID 和地址。短暂掉线、更换 Token、调整顺序或重启 Profile 都会保留绑定。此时即使 Hub 发现同名节点，也不会接管工单。确需改绑时，先确认该节点上的工作已结束，停用或删除原地址并保存，再启用新连接。请避免同时启用多个同名节点。

一个 AgentHost 的一个监听入口仅绑定一个控制器和 Profile 组合。要让同一执行机服务多个 Profile，可让它主动连接不同的 SuperAgent 地址，或经 Hub 接入。切换同一归属的接入方向前，按上文「迁移已有连接」处理。
