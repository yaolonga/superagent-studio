# AgentHost 本机管理

`dsh-agent-host` 是独立于 SuperAgent 插件的执行节点进程。它连接一个或多个 SuperAgent 直连服务端，也可以连接 Manager 执行器 Hub；配置和状态保存在本机，不依赖 Manager 页面才能启动。

## 构建与启动

在原型仓库根目录构建一次：

```sh
pnpm build
```

默认配置文件位于 `~/.dsh-agent-host/agent-host.config.json`。首次启动前，先打开本机管理页填写连接参数：

```sh
node lib/agent-host.js ui
```

终端会打印管理页地址，默认是 `http://127.0.0.1:19831`。页面可管理 state 文件夹、节点 ID、SuperAgent `servers` 列表、Manager `hub` 地址和 Token，以及可选的 AgentHost 直连监听配置。管理页只绑定 loopback 地址，不会对局域网开放。

保存后在运行中的 AgentHost 上执行 `restart`，新配置才会加载。管理页提供 Start、Restart、Stop 操作。

## CLI 命令

```sh
node lib/agent-host.js start          # 前台启动
node lib/agent-host.js start -d       # 后台启动
node lib/agent-host.js restart        # 前台重启并保持当前终端
node lib/agent-host.js restart -d     # 后台重启
node lib/agent-host.js stop           # 停止 AgentHost 及其托管执行进程
node lib/agent-host.js status         # 查看运行状态和 PID
node lib/agent-host.js routes         # 列出控制器和 Profile 的已有路由绑定
node lib/agent-host.js ui             # 启动本机配置页面
```

上述命令都支持 `--config <路径>`，可为不同节点指定独立配置和 PID 文件。

```sh
node lib/agent-host.js ui --config ./agent-host.config.json
node lib/agent-host.js start -d --config ./agent-host.config.json
node lib/agent-host.js restart -d --config ./agent-host.config.json
node lib/agent-host.js stop --config ./agent-host.config.json
```

同目录下的 `a.json` 和 `b.json` 分别使用 `a.json.pid` 和 `b.json.pid`。每个运行实例独占一条由配置文件实际路径确定的本机控制通道。`status`、`stop` 和 `restart` 会通过该通道核对 PID 和本次启动的实例标识。实例不匹配、未就绪或超时时，命令会报错并保留现场。`stop` 会等待当前节点关闭执行会话和数据库，确认完成后才允许重启。

从使用共享 `agent-host.pid` 的旧版本升级时，请先在原启动终端关闭旧进程并确认已退出，再用新版本启动。新版无法通过旧 PID 文件识别或停止旧进程。

构建后若将仓库作为 npm 包安装，`bin` 入口名为 `dsh-agent-host`；在源码工作区中可直接使用上面的 `node lib/agent-host.js` 命令。

## 核验旧执行进程是否已停止

执行机异常退出后，如果工单显示 `ownedWork: unknown`，旧进程可能仍能写入工作区。先让节点重新连接并完成取消与对账。若仍无法确认停止，请到实际执行机器上核验。单纯断网时应恢复连接，避免把离线当作停止。

**远端执行器**使用该节点原有配置。先停止 AgentHost，再列出该节点尚未确认停止的执行记录。

```sh
node lib/agent-host.js stop --config ./agent-host.config.json
node lib/agent-host.js unconfirmed --config ./agent-host.config.json
```

**插件本机执行器**需要先停止对应的 SuperAgent 插件实例，再指定该实例的 `stateDir`。这里仅能核验插件本机执行的任务，控制面保存的远程执行记录需要在对应 AgentHost 上核验。

```sh
node lib/agent-host.js unconfirmed --local-state-dir /srv/superagent/state
```

逐条核对 `nodeId`、`controllerId`、`profileId`、`ticketId` 和执行机工作区 `workspace`。检查进程树及工作区占用，确认原 Worker 和派生进程都已停止。**命令只记录人工核验结果，不会自动结束进程。** 若 `workspace` 为 `null`，路径缺失或无法确定归属，命令会拒绝确认。请核对原机器、配置与目录保留情况，不要用新建的空目录替代旧工作区。

确认后，按执行模式选择下面一条命令。将示例中的工单 ID、Attempt ID、fence 和绝对路径全部替换为 `unconfirmed` 输出的同一条记录，证据填写实际核查过程。`--evidence` 去除首尾空白后须为 1 到 1000 个字符。命令行可能保留在终端历史中，请勿写入凭据或对话正文。

```sh
node lib/agent-host.js confirm-stopped --config ./agent-host.config.json --ticket ticket-a --attempt att-1 --fence 3 --workspace "/实际执行机工作区绝对路径" --evidence "已核对进程树，旧任务及派生进程均已退出，工作区无人写入"
node lib/agent-host.js confirm-stopped --local-state-dir /srv/superagent/state --ticket ticket-b --attempt att-2 --fence 1 --workspace "/实际本机工作区绝对路径" --evidence "已核对进程树和目录占用，旧任务已停止"
```

两个命令都要求显式指定 `--config` 或 `--local-state-dir`，且状态目录必须可独占。确认结果写入本机账本，包含操作系统用户名、时间、核验依据和原状态。命令不回显审计内容。重复确认、任务身份不匹配或 `ownedWork` 已变更时，原记录会保留。

成功后该次执行保留为失败，错误码为 `STOP_MANUALLY_CONFIRMED`。重新启动原 AgentHost 或插件，让控制面完成对账，再按工单状态决定是否重试。该命令不直接启动任务或变更工单验收结果。

## 配置示例

连接 Manager Hub：

```json
{
  "nodeId": "worker-windows-01",
  "stateDir": "~/.dsh-agent-host",
  "servers": [],
  "hub": {
    "endpointUrl": "ws://192.168.1.20:3090/ws/execution-hub/node",
    "token": "由 Manager 为远程执行器生成的 Token"
  }
}
```

直连一个或多个 SuperAgent 服务端时，将端点放在 `servers` 数组中。直连服务端和 Hub 可同时配置，节点会分别建立连接：

```json
{
  "nodeId": "worker-linux-01",
  "stateDir": "/var/lib/dsh-agent-host",
  "servers": [
    { "url": "ws://superagent-a:19830/ws/nodes", "token": "节点授权令牌" },
    { "url": "wss://superagent-b.example/ws/nodes", "token": "另一节点授权令牌" }
  ]
}
```

`stateDir` 保存节点身份、执行账本、SQLite 数据库、工作区和产物。迁移此目录前应停止 AgentHost，并完整复制目录；不要让两个运行中的节点共用同一 state 文件夹。

## 迁移已有连接

同一个 Manager 的 SuperAgent 客户端只换 Hub 地址或端口时，保留客户端 ID、控制器 ID 和 Profile，更新两端的 Hub 地址，重启 AgentHost 即可。换成另一种接入方式或在 Manager 中删除、重建 SuperAgent 客户端时，需要在执行机上显式迁移该归属。客户端 ID 可在 Manager 的 SuperAgent 节点「查看连接配置」里找到。

先让该归属下的任务正常结束，再停机。在本机管理页保存目标配置，保留原 `stateDir` 和节点 ID。运行 `routes` 核对 `controllerId`、`profileId` 和旧地址，复制对应的 `routeId`。以下示例将旧路由切换到 Hub，请换成实际的路由 ID 和 SuperAgent 客户端 ID。

```sh
node lib/agent-host.js stop --config ./agent-host.config.json
node lib/agent-host.js routes --config ./agent-host.config.json
node lib/agent-host.js rebind --from <routeId> --to hub --client <SuperAgent客户端ID> --config ./agent-host.config.json
node lib/agent-host.js start -d --config ./agent-host.config.json
```

迁移到直连时将 `--to hub --client <SuperAgent客户端ID>` 替换为 `--to listen`（AgentHost 监听）或 `--to server:1`（AgentHost 主动连接 `servers` 的第 1 项，序号从 1 开始）。目标必须已在当前配置中。`--client` 填 Manager 分配给 SuperAgent 的 UUID，勿填 Token。

`rebind` 只更新选定归属的连接地址和客户端绑定，保留工单、执行账本及其他归属。状态目录仍在使用、旧路由已变更、目标被占用、任务未确认停止或命令尚未结算时，命令会拒绝迁移。请通过原连接核对任务状态。旧版 AgentHost 没有状态目录锁，升级前须先停止旧进程。迁移后如需切回，保留原配置，重新运行 `routes`，使用最新的 `routeId` 迁回原目标。

## AgentHost 作为服务端

在 AgentHost 管理页的“高级：AgentHost 直连服务端模式”填写监听地址、端口和 Token，保存后启动 AgentHost。等价配置如下：

```json
{
  "nodeId": "worker-windows-01",
  "stateDir": "~/.dsh-agent-host",
  "servers": [],
  "listen": {
    "host": "0.0.0.0",
    "port": 19840,
    "token": "与 SuperAgent 执行设置中相同的 Token"
  }
}
```

此模式下 AgentHost 监听 `ws://<listen.host>:<listen.port>/ws/nodes`，并校验 Token。然后在 SuperAgent 的“执行 → 远程节点接入与发现 → AgentHost 服务端”模式中填写该地址和相同 Token。只需 AgentHost 一侧开放监听端口；不需要再配置 Hub。若使用 Manager Hub，则两侧分别连接 Hub，不要同时把 Hub 模式和直连模式当成同一条连接。
