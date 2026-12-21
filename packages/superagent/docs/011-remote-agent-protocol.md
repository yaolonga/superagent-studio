# 011 · 远程执行器 WebSocket 通信协议

控制面 `dsh-superagent` 与远端执行宿主 AgentHost 使用执行协议 **v1**。两端也可以连接 SuperAgent Studio，通过 **Hub v2** 注册和配对。两套版本分别协商，Hub 建好通道后仍传输 `node.hello` 和 `gateway.*` 等 v1 业务消息。

协议在语义上完全对齐 [src/execution/contracts/hosted.ts](../../contracts/src/hosted.ts) 中已定义的 `ExecutionGateway`、`ExecutionCommand`、`ExecutionEvent`、`RecoveryObservation` 与 `ControlRequest` 契约，目标是让 `HostedAgentDriver` 无需感知执行器位于本机还是远端节点。

---

## 1. 设计目标与架构定位

```
控制面节点 (dsh-superagent)                      远端执行节点 (RemoteAgentHost)
┌──────────────────────────────────┐            ┌──────────────────────────────────┐
│ HostedAgentDriver                │            │ WebSocket Server / Client        │
│   └─ RemoteExecutionGateway      │◄═══ WS ═══►│   └─ AgentHost (Local Ledger)    │
│ ControlToolService (凭证留在控制面)│            │       ├─ CodexAdapter / Claude   │
│ Ticket / Assignment / Guard      │            │       ├─ Local MCP Bridge        │
└──────────────────────────────────┘            │       └─ Local Worktree / CLI    │
                                                └──────────────────────────────────┘
```

控制面保留工单、授权、线程订阅、审查和外部交付。执行端在本机准备工作区、调用智能体、记录执行事件并上传产物。命令、工具回调和产物共用双向业务通道。控制面用 `gateway.readEvents` 按游标读取事件。远端进程结束仍须经过原工单的验收流程。

每次运行以完整 `AttemptRef` 定位。`scope` 包含 `controllerId`、`profileId`、`nodeId`、`ticketId` 和 `assignmentId`，另有 `runId`、`attemptId`、`attemptNumber` 和 `fence`。通道标识与智能体原生会话 ID 均不能替代这些字段。断线后继续使用原归属核对任务，保留工作区保护直到确认旧写入者停止。

---

## 2. 连接建立、方向与安全认证

### 2.1 三种接入方式

| 拓扑 | SuperAgent 的 `executor.remoteServer` | AgentHost 配置 | 网络方向 |
| --- | --- | --- | --- |
| SuperAgent 监听 | `serverEnabled: true`，设置 `host`、`port`、`tokens` 或 `nodeCredentials` | `serversEnabled: true`，`servers[]` 中设置 `url`、`token` | AgentHost → 多个 SuperAgent `/ws/nodes` |
| AgentHost 监听 | `clientEnabled: true`，`clients[]` 中分别设置 `url`、`token`、`enabled` | `listen.enabled: true`，`listen` 中设置 `host`、`port`、`token` | SuperAgent → 多个 AgentHost `/ws/nodes` |
| SuperAgent Studio Hub | `hub.enabled: true`，设置 `hub.endpointUrl` 和 SuperAgent 令牌 | `hub.enabled: true`，`hub.endpointUrl` 和执行器令牌 | 两端分别主动连接 SuperAgent Studio |

三种接入开关可并存，业务握手始终由 AgentHost 发起。使用新配置时显式给出 `serverEnabled` 和 `clientEnabled`。如果两个字段均省略，插件按旧的 `enabled`、`mode` 和 `hub.enabled` 决定一种接入方式，旧配置启用 Hub 还需要 `enabled: true`。同一节点已有可用直连时，插件跳过该节点的 Hub 附着。多 Profile 共享一个 AgentHost 建议通过 Hub 实现。直连的每个配置端点只绑定一个归属。

**插件多直连。** `clients` 缺省时读取旧的 `endpointUrl` 和 `clientToken`。显式 `clients: []` 会停止全部主动直连。每个元素的 `enabled` 缺省为 `true`，只使用本项的 Token。地址按 WebSocket URL 规范化，主机名大小写和默认端口不区分，拒绝重复地址、内嵌用户名密码和 `#` 片段。调整顺序保留连接，更新 Token 只重连该项。各项断线后独立等待 1、2、5、10、30 秒重连，之后每 30 秒一次，稳定在线 45 秒后重置等待时间。

**配置读写。** 面板的 `GET settings` 使用 `blocks.executor.directTokenIndices` 标记已保存直连 Token 的行，省略实际的直连 Token。通过 `PUT settings/executor` 保存时，省略 `token` 表示复用相同规范化地址的凭据，显式传入空串表示清除。更换地址不继承旧地址的凭据。模型读取执行设置时不返回 `remoteServer`，该项由管理面板维护。

**状态和身份。** `GET execution/direct-clients` 只返回已启用且正在维护的连接。`index` 从 0 开始，指向已保存的完整列表，停用的行仍占序号。每条记录还包含 `state` 和已知时的 `nodeId`，不含地址或 Token。`connecting` 表示正在建立 WebSocket，`handshaking` 表示已连接、正在确认身份。支持 `directBindingVersion: 1` 的节点在持久化归属并发出 `node.bound` 后才进入 `online`。`retrying` 表示等待重连，`conflict` 表示节点 ID 或地址与另一条绑定冲突，冲突连接按退避策略重试。每台执行机的 `nodeId` 应唯一，禁止使用 `self` 和首尾空白。执行路由始终按 `nodeId` 选择，列表顺序不参与工单调度。

**同名处理。** `node.hello` 通过后，等待确认的连接暂时占用该节点 ID，未确认就断开会释放占用。主动直连首次确认后，插件将节点 ID 和规范化地址的摘要保存在 Profile 的 KV 中。绑定期间，其他地址不能接管该 ID，原地址也不能改报另一个 ID。断线、更换 Token 或 Profile 重启都保留绑定。Hub 目录将同名节点标为 `direct`，跳过自动附着。停用或移除该地址会释放插件端绑定。AgentHost 侧的执行归属仍按下文的迁移流程处理。

SuperAgent Studio 的「服务器」保存监听地址和端口后，使用页面的「复制启动命令」重启整个 SuperAgent Studio。地址和端口分别按命令行 `--host` / `--port`、环境变量 `HOST` / `PORT`、`config/server.json`、默认 `127.0.0.1:3090` 的顺序生效。端口范围 `1024–65535`。`0.0.0.0` 和 `::` 用于监听，客户端从 SuperAgent Studio 提供的网卡地址中选可达的 IP。`0.0.0.0` 只列 IPv4。跨主机时注意本机和 WSL 的回环地址可能指向不同环境。

### 2.2 凭据与地址

直连服务端和 SuperAgent Studio 接受 Upgrade 的 `Authorization: Bearer <token>` 或 `bearer.<token>` 子协议。内置 WebSocket 客户端发送 `dsh-agent-v1` 和可选的 `bearer.<token>`。凭据不匹配时拒绝升级，返回 HTTP 401。SuperAgent 在回环地址外监听需要配置 Token。若存在 `nodeCredentials`，仅接受其中的凭据，`node.hello` 的 `nodeId` 也必须匹配该凭据绑定的节点。

Hub 分别发放 `executor` 和 `superagent` 两种角色的 Token，独立于 SuperAgent Studio 面板登录。Token 需全局唯一，长度 16–512 个字符，字符须符合 WebSocket 子协议要求。建议随机生成，避免空格、`/` 和 `=`。HTTP 发现请求使用 SuperAgent 角色的 Bearer Token。使用 `ws://` 或 `wss://` 地址，TLS 反向代理应转发根路径 `/ws/execution-hub/` 和 `/api/execution-hub/`，并保留 Upgrade 和子协议头。

### 2.3 Hub v2 注册和通道建立

```mermaid
sequenceDiagram
    participant C as SuperAgent
    participant H as SuperAgent Studio Hub
    participant A as AgentHost
    A->>H: /node · hub.register(version=2, nodeId, nodeIncarnation, providers)
    H-->>A: version=2
    C->>H: GET /api/execution-hub/nodes
    H-->>C: nodeConnected, relayVersion=2
    C->>H: /controller?nodeId=… · hub.ready(version=2)
    H->>A: hub.attach(channelId, clientId)
    A->>H: /channel?nodeId=…&channelId=…
    A->>C: 转发 node.hello(protocolVersion=1)
    C-->>A: accepted, owner, controlPlaneIncarnation
    A->>C: 持久化归属后转发 hub.bound
```

图中三个 WebSocket 路径均以 `/ws/execution-hub` 开头。注册连接 `/node` 负责发现、保活和 `node.lifecycle`。同一凭据重新注册同一节点时旧注册和所属业务通道会断开。其他凭据无法抢占在线同名节点。插件默认每 5 秒发现一次，只有 `relayVersion: 2` 的在线节点才尝试附着。

SuperAgent Studio 为每条 `/controller` 连接分配独立 `channelId`，通过注册连接下发 `hub.attach`。其中 `clientId` 来自已认证的 SuperAgent 客户端。AgentHost 使用同一执行器凭据另建 `/channel`，与该控制面配对。节点离线时升级请求返回 404，通道不匹配或重复配对时返回 409。每个 Profile 可使用同一 SuperAgent 客户端建立独立通道。关闭一个通道不影响其他 Profile。

`nodeConnected` 只表示执行器已向 SuperAgent Studio 注册。`controllerConnected` 可由其他 Profile 的连接产生。插件先保留候选节点，收到 `hub.bound` 并核对 `nodeId`、`nodeIncarnation` 和 `controlPlaneIncarnation` 后，才将节点加入可派发的 Registry 并显示 `connected-here`。还需检查具体 Provider 探测结果和工单路由。

### 2.4 归属、换址和迁移

控制面以持久化的主会话 ID 作为 `controllerId`，`profileId` 取自部署的 `machine.profileId`。Hub 握手和远程派发需要非空的稳定身份。AgentHost 在 `agent-host.sqlite` 中将该二元组固定到一条路由。Hub 路由还包含 Hub 地址和 SuperAgent 客户端 UUID。旧通道和其他归属无法读取或接管当前 Attempt。回调和附件按账本中的归属查找对应连接，离线时不会改投另一个 Profile。

同一客户端 UUID 和归属仅更换 Hub 地址或端口，更新两端地址后重连即可。只记录原始 Hub URL 的旧版绑定可先在原地址完成升级。变更客户端 UUID 或切换直连与 Hub 时，先让该归属的任务结束，停掉执行机上的 AgentHost，保留节点 ID 和状态目录并保存目标配置。使用本机 `routes` 核对旧 `routeId`，再运行 `rebind --from <routeId> --to hub --client <SuperAgent客户端UUID>`，或选择 `--to server:1`、`--to listen`。命令拒绝状态目录占用、旧记录变化、目标冲突和未确认任务。完整操作步骤见 `docs/agent-host.md`。

---

## 3. 帧结构（JSON-RPC 2.0 Message Envelope）

所有 WebSocket 文本帧均为遵循 **JSON-RPC 2.0** 规范的 UTF-8 JSON（与 MCP Bridge 保持同一协议格式），最大单帧限制默认 `4 MiB`（超限由发送方按分页/分块拆包，否则接收方以 `4009 Message Too Big` 断开）。

协议包含请求、响应和通知三类消息。

### 3.1 请求（Request）
```json
{
  "jsonrpc": "2.0",
  "id": "req-01J9X...",
  "method": "gateway.dispatch",
  "params": { }
}
```

调用方生成唯一的 `id`，用于关联响应。`method` 标识 RPC 方法，见第 5、6 节。默认请求超时为 30 秒，超时后本地返回 `REQUEST_TIMEOUT`。按第 4.2 节处理执行状态。

### 3.2 响应（Response）
成功响应通过 `result` 返回结果。

```json
{
  "jsonrpc": "2.0",
  "id": "req-01J9X...",
  "result": { }
}
```

失败响应通过 `error` 返回错误详情。

```json
{
  "jsonrpc": "2.0",
  "id": "req-01J9X...",
  "error": {
    "code": -32005,
    "message": "Attempt fence 2 is superseded by fence 3",
    "data": {
      "code": "STALE_FENCE",
      "message": "Attempt fence 2 is superseded by fence 3",
      "phase": "observe",
      "retryable": false
    }
  }
}
```
- `error.code` 使用 JSON-RPC 2.0 标准错误码或自定义服务段（`-32000` ~ `-32099`）。
- `error.data` 完整承载 [hosted.ts](../../contracts/src/hosted.ts) 中的 `ExecutionError` 结构（`code`、`message`、`phase`、`retryable`、`providerCode?`），供上层直接映射业务错误语义。

### 3.3 通知 / 单向推送（Notification，不带 `id`）
```json
{
  "jsonrpc": "2.0",
  "method": "events.batch",
  "params": { }
}
```

通知不含 `id` 字段，接收方不回复。应用层心跳和可选的批量事件通知使用这种消息。

---

## 4. 握手、能力协商与心跳保活

### 4.1 业务握手 `node.hello`

直连建立或 Hub 数据通道配对后，AgentHost 发起 `node.hello`。控制面核对节点身份、协议版本和连接凭据。业务握手可以携带执行器快照和可选的文件传输能力。

两个直连方向都由新版 AgentHost 声明 `directBindingVersion: 1`。执行机保存控制面与 Profile 归属并准备好回调通道后，在原连接上发送 `node.bound`。控制面核对 `nodeId`、`nodeIncarnation`、`controlPlaneIncarnation` 后才发布在线状态并允许派单。25 秒内没有完成握手的连接将关闭。旧节点未声明该能力时仍按 `node.hello` 登记，建议两端同步升级。Hub 通道继续使用第 2.3 节的 `hub.bound`。

以下为 `node.hello` 参数示例。`activeAttempts` 为空不代表工作区无人使用。
```json
{
  "protocolVersion": 1,
  "minSupportedVersion": 1,
  "nodeId": "gpu-box-01",
  "nodeIncarnation": "inc-8f2a9c40-1b3d-4e7a",
  "hostname": "dev-wsl-01",
  "platform": "linux",
  "arch": "x64",
  "agentHostVersion": "0.2.0",
  "directBindingVersion": 1,
  "artifactUploadVersion": 1,
  "artifactDownloadVersion": 1,
  "providers": [
    {
      "providerId": "codex",
      "adapterVersion": "1.0.0",
      "probe": {
        "runtimeId": "codex-default",
        "state": "available",
        "binaryVersion": "codex-cli 0.x",
        "authentication": "known-valid",
        "checkedAt": "2026-12-10T07:00:00.000Z"
      }
    }
  ],
  "activeAttempts": [],
  "runningCount": 2
}
```

以下应答包含稳定的归属和本次控制面进程标识。
```json
{
  "accepted": true,
  "negotiatedVersion": 1,
  "owner": { "controllerId": "orchestrator-a", "profileId": "team-a" },
  "artifactUploadVersion": 1,
  "artifactDownloadVersion": 1,
  "controlPlaneIncarnation": "cp-4d91a0",
  "serverTime": "2026-12-10T07:00:00.120Z",
  "heartbeatIntervalMs": 15000,
  "heartbeatTimeoutMs": 45000
}
```
若版本不兼容，返回 `{ "accepted": false, "error": { "code": "PROTOCOL_INCOMPATIBLE", ... } }` 并关闭连接（关闭码 `4002`）。

### 4.2 断线与重启对账

AgentHost 每次启动生成新的 `nodeIncarnation`。网络重连后继续按原 Attempt 的 `lastEventSeq` 补拉事件。进程标识变化说明宿主已重启，仍需核对原命令和工作区。`gateway.reconcile` 读取当前会话和账本，缺少活跃会话句柄时，历史运行记录不能证明进程树已停止。

| 场景 | 命令与工作区处理 |
| --- | --- |
| `start` 已发送或可能已被受理，遇到 `REQUEST_TIMEOUT`、`NODE_UNAVAILABLE`、`INTERNAL_ERROR` 或丢失回执 | 控制面将启动命令记为 `unknown`，保留原 `starting` / `ownedWork: active` 和待投递输入。重发复用原命令。收到匹配的受理回执或原 Attempt 的首批有效事件后，仅确认原始输入已投递。重发被明确拒绝时报告失败并保留 `ownedWork: unknown` |
| `submit` 追加消息或提交自动重试，回执不明 | 持久化原 `commandId`、序号、轮次、输入和事件游标。重启后按原命令重发，后到的订阅消息留到下一轮。取消时封存待重发的启动和追加命令，迟到的回执不能重新激活它们 |
| 执行出现可重试的临时错误，已确认上一轮停止写入 | 默认等待 15、30、60 秒，最多自动重试三次。控制面重启保留已用次数，按原截止时间继续等待。此上限针对模型或启动失败后的再次执行，丢失回执时重发同一命令不计入其中 |
| 观察结果归属不符，或事件序号不连续 | 核对完整 Attempt 身份、嵌套观察结果与分页游标。异常时保留原游标重新读取。新消息的已读状态需要 `consumed` 证据，命令受理只能确认已投递 |
| `reconcile` 离线、RPC 失败或没有本地记录 | 查询结果为 `unknown`，不能推定已停止。`orphaned` 或 `ownedWork: unknown` 时继续保护工作区 |
| 仍有可用会话 | 继续观察原 Attempt。`idle` 且 `confirmed-stopped` 表示本轮不再写入，后续订阅消息仍按原工单绑定投递 |
| 取消请求已受理 | 继续 `inspect`，只有 `terminal` 且 `confirmed-stopped` 才确认取消。可重试错误保留取消任务。授权失败或明确无法确认时报告异常并保留工作区保护 |
| 独立 AgentHost 重启 | 节点独占状态目录后、接收连接前，按节点和归属核查中断命令。已完成的轮次保留结果。无法证明进程已停止时封存旧命令，补发失败事件并保留 `ownedWork: unknown`，不自动重放 |
| 新派单发现历史写入者 | 控制面向原执行节点逐一对账，核对控制面、Profile、节点、工单、Assignment、Run、Attempt 及 fence。历史占用未明时，仅接受身份一致的 `terminal` 且 `confirmed-stopped` 观察结果。任一旧写入者未核实都阻止新写入 |
| 人工核实进程树已经停止 | 在原执行机停止宿主后，按 `docs/agent-host.md` 的说明使用 `unconfirmed` 和 `confirm-stopped`。原执行以 `STOP_MANUALLY_CONFIRMED` 失败结束，人工证据只保存在本机，不进入 RPC。重启并对账后，通过重试工单创建新的 Assignment |

RPC 超时只说明调用端未按时收到响应。断连、心跳超时、`accepted` 回执、退出码和设备重启均不能直接作为 `confirmed-stopped` 的证据。也不能据此换节点或重复启动新写入者。

### 4.3 心跳、生命周期与退避

| 连接 | 默认机制 | 失败处理 |
| --- | --- | --- |
| Hub WebSocket | SuperAgent Studio 每 20 秒发 Ping | 下一轮仍未收到 Pong 时终止连接 |
| Hub 注册 | AgentHost 等待 `hub.register` 回复 10 秒。注册后每 15 秒发 `hub.ping`，等待 10 秒 | 关闭注册和该节点的所有数据通道，按 1、2、5、10、30 秒退避重新注册 |
| Hub 附着 | 插件等待握手 25 秒，SuperAgent Studio 最多保留待配对通道 30 秒 | 关闭对应通道，插件在后续发现周期按退避时间重试，其他通道继续使用 |
| 执行业务连接 | AgentHost 按 `heartbeatIntervalMs` 默认每 15 秒发送 `heartbeat`。控制面默认按 45 秒阈值周期扫描 | 清理失联连接并标记 `offline`。直连由主动拨号端重连，Hub 通道由插件重新发现并附着 |

业务握手 `node.hello` 和后续 `heartbeat` 可携带 `runningCount`。它统计该 AgentHost 进程为所有控制面执行中的轮次，不计等待下一轮输入的空闲会话。直连和 Hub 数据通道都只传汇总数，不附带其他控制面的工单或会话标识。控制面仅采信当前连接提供的非负安全整数。旧版节点未提供、值无效或连接断开时，节点总负载为未知。负载快照用于新工单路由参考，不能用来判断工作区是否可回收。

`node.lifecycle` 通过 Hub 注册连接发给在线节点。SuperAgent Studio 等待接受回执 10 秒。`start` 只能确认在线节点在运行。`restart` 需核实新进程标识和各 Profile 的通道重新上线。`stop` 后需在执行机本地启动。生命周期指令影响整个节点上的所有 Profile。

---

## 5. 控制面下行 RPC（Control → Host）

`gateway.*` 操作执行命令及观察记录。`runtime.probe` 刷新执行器快照。

### 5.1 `gateway.dispatch`

发送 `ExecutionCommand`（`start` / `submit` / `cancel`），返回 `CommandReceipt`（`durably-accepted` 或 `rejected`）。`start` / `submit` 在命令落盘后即可返回 `durably-accepted`，后续执行进度通过事件流回传。

- Host 在 SQLite 账本中使用 `commandId` 作为主键，并核对完整 Attempt 身份。
- 对相同的 `commandId` 和 `requestDigest`，Host 返回原 `CommandReceipt`。
- 同一 `commandId` 的载荷摘要发生变化时返回 `COMMAND_CONFLICT`。同一取消意图可复用已记录的取消回执。
- 非取消命令的 `ordinal` 未递增会触发 `ORDINAL_CONFLICT`。旧 `fence` 触发 `STALE_FENCE`。

### 5.2 `gateway.inspect`

传入 `{ "ref": AttemptRef }`，返回 `AttemptObservation`，包含 `nodeIncarnation`、`state`、`lastEventSeq`、`ownedWork`、`conversation`、`exit`。

### 5.3 `gateway.readEvents`

传入 `{ "ref": AttemptRef, "afterSeq": number, "limit": number }`，返回 `EventPage`，包含 `firstAvailableSeq`、`throughSeq`、`hasMore`、`events`，用于正常读取和重连补拉。

### 5.4 `gateway.reconcile`

传入 `{ "ref": AttemptRef }`，返回 `RecoveryObservation`，包含 `disposition`、`observation`、`evidence`。Host 只读检查活跃会话、适配器提供的恢复证据或本地账本，不在对账时启动进程、提交输入或调用工具。

### 5.5 `gateway.readTranscript`

传入 `{ "ref": AttemptRef, "cursor"?: string }`，返回根据远端账本事件和观察记录生成的 `TranscriptPage`。

### 5.6 `runtime.probe`

参数类型为 `{ "providerId"?: string, "refresh"?: boolean }`。当前 AgentHost 返回本机探测到的 Provider 快照、`probe` 和可用的模型目录。Hub 的注册快照与当前业务通道刷新的结果可能不同。

### 5.7 `gateway.getCommand` 与工作区准备

`gateway.getCommand` 按 `commandId` 查询该归属的持久化命令。没有可见记录时返回 `null`。`start` 命令受理后，AgentHost 在本机处理工作区准备和附件下载。当前协议未提供独立 `workspace.prepare`、`workspace.cleanup` 或 Git 凭据签发接口。

执行机需具有目标仓库的 Git 访问能力。仓库镜像位于 `repos-by-owner`，工作区位于 `work-by-owner`。两者按控制器和 Profile 的摘要隔离，工作区再按工单分目录。复用旧工作区前校验 Git 公共目录和镜像 `origin`。遇到 `REMOTE_WORKSPACE_ORIGIN_MISMATCH` 时核对目标仓库和镜像。旧版 `work/<profile>/...` 无法确认归属时返回 `REMOTE_WORKSPACE_LEGACY_OWNER_UNKNOWN`，须先核实本机未交付改动。

---

## 6. 远端上行请求与事件推送（Host → Control）

### 6.1 事件读取与可选通知 `events.batch`

当前 `HostedAttemptWatcher` 通过 `gateway.readEvents(ref, afterSeq, 100)` 读取本机或远端账本，按 Attempt 的序号推进。传输层支持以下 `events.batch` 通知格式，独立 AgentHost 的默认执行路径仍以拉取为准。
```json
{
  "jsonrpc": "2.0",
  "method": "events.batch",
  "params": {
    "ref": { "scope": { "controllerId": "orchestrator-a", "profileId": "team-a", "nodeId": "gpu-box-01", "ticketId": "t1", "assignmentId": "a1" }, "runId": "r1", "attemptId": "att-1", "attemptNumber": 1, "fence": 1 },
    "throughSeq": 45,
    "events": [ ]
  }
}
```

连接中断后依靠原游标继续读取。事件排序依赖 `seq`。当前实现没有依赖 `events.ack` 裁剪远端账本的流程。

### 6.2 工具与审批反向调用 `control.call`

远端 CLI（Codex / Claude Code）通过本机 MCP Bridge 调用授权的控制面工具，例如 `orchestrator_report`。下列步骤描述常规控制面调用，`publish_artifact` 的文件传输见第 6.3 节。

1. 远端 MCP Bridge 将请求交给 AgentHost。
2. `RemoteAgentHost` 封装 `ControlRequest`（带 `callId`、`ref`、`turnId?`、`deadline`）通过 JSON-RPC Request（`method: "control.call"`）发往控制面。
3. 控制面核对当前 Attempt、`fence`、`ToolBinding` 和 Guard 策略，按 `callId` 去重后执行授权操作。
4. 控制面通过 JSON-RPC Response 在 `result` 中返回 `ControlResponse`（`ok` / `denied` / `error` / `cancelled` / `unknown`）。

`control.call` 携带 `deadline`。远端等待控制面回复的默认超时为 60 秒。超时或断线时，Host 向远端 CLI 返回错误。若控制面已完成调用但回包丢失，重连时应按同一 `callId` 核对已记录结果。

### 6.3 二进制产物与入站附件

`node.hello` 中独立协商 `artifactUploadVersion: 1` 和 `artifactDownloadVersion: 1`。文件复用当前 WebSocket。JSON-RPC 处理授权、协商和确认，二进制消息只传一个数据块。每条二进制消息最多 256 KiB。块头依次为 ASCII `DSH`、一字节版本、16 字节传输 UUID、8 字节大端偏移，再接数据。

- 远端 Worker 通过节点本地工具 `publish_artifact` 提交 worktree 内的相对路径。节点计算 SHA-256 和确定性上传键。`artifact.begin` 返回上传 ID 和已经持久化的字节偏移。每写一块后用 `artifact.checkpoint` 确认，接收端先同步文件，再提交 SQLite 检查点。`artifact.finish` 检查大小、摘要和当前 Attempt 授权，成功才返回 `artifactId`。重新连接或重复发布同一文件版本时复用原有检查点。
- `artifact.status`、`artifact.pause`、`artifact.resume`、`artifact.cancel` 接受上传 ID。实际连接和完整 Attempt 引用共同约束这些操作。每条连接同时只发送一个待确认的块。接收目录按部署隔离，当前单件上限 512 MiB，部署总量上限 4 GiB，单节点在该 Profile 下的未完成上传上限 1 GiB。新的传输申请会触发过期暂存清理。
- `artifact.fetchBinary` 在节点主动申请入站附件后沿反方向使用相同的分块协议，节点只接收当前申请的传输。控制面校验当前 Attempt 和工单入站附件目录，落盘位置由节点决定。此版本申请仍使用控制面入站路径作为定位字段，后续可升级为稳定的附件 ID。旧节点继续使用 `artifact.fetch`，其内联 Base64 限 2 MiB。
- `orchestrator_report` 的 `artifact_ids` 只接受当前 Attempt 已完成的产物。主 Session 通过 `ticket/<id>/artifacts` 发现产物，并使用 `orchestrator_artifact_image` 将选中图片作为 Session 附件读取。审批提交准确的 `report_version`。已批准的结构化附件由控制面 Outbox 发送，正文和各附件独立记录，节点离线后仍可投递。
- 纯文本 `ready` 与含附件报告都按版本交付。`orchestrator_reply` 发送 `result` 或本次报告 `answer_to` 对应的 `answer` 时，须携带同一 `report_version` 并通过该版本的验收。结果发往工单来源，答疑发往原提问处，结构化附件只跟随结果。每个版本的首次正文为准，新版本可使用相同文案。排队后报告更新或停止时，尚未发送的旧消息记为 `reportSuperseded`。独立答疑和无版本的历史报告沿用原有调用方式。

---

## 7. 标准错误码映射

业务错误使用 `ExecutionError` 结构。JSON-RPC 数字错误码与 `error.data.code` 按各自的协议层解读。

| 错误码 | `phase` | `retryable` | 触发场景与处理语义 |
|---|---|---|---|
| `PROTOCOL_INCOMPATIBLE` | `configuration` | `false` | 握手协议版本不匹配，拒绝建连 |
| `UNAUTHORIZED` | `configuration` / `start` / `input` / `observe` / `stop` | `false` | 节点、归属或 Attempt 引用不匹配。HTTP 凭据失败在升级前返回 401 |
| `NODE_UNAVAILABLE` | `start` / `input` | `true` | 目标节点未连接或心跳超时 |
| `REQUEST_TIMEOUT` | `observe` | `true` | RPC 结果不明，保留原有工作区保护，按原命令核对或重试 |
| `STALE_FENCE` | `start` / `input` / `tool` | `false` | 携带过期 `fence`，已被新 Attempt 取代 |
| `COMMAND_CONFLICT` | `start` / `input` | `false` | 同一 `commandId` 对应不同 `requestDigest` |
| `ATTEMPT_CANCELLED` | `input` / `stop` | `false` | Attempt 已处于取消或终态 |
| `REMOTE_PROFILE_ID_REQUIRED` | `configuration` | `false` | Hub 握手缺少稳定的归属信息 |
| `CAPABILITY_UNSUPPORTED` | `configuration` | `false` | 适配器能力无法满足任务要求 |

---

## 8. 流控、升级与联调

Hub 通道按连接转发 JSON-RPC 和二进制消息，未配对时没有业务离线队列。单消息上限为 4 MiB。转发时目标缓冲区与新消息合计超过 4 MiB，Hub 会关闭来源连接。文件按第 6.3 节的检查点恢复。命令由执行账本核对，Hub 不保存重放记录。

升级到 Hub v2 时，正式 Studio 只通过 `superagent-studio` 整包更新；包内匹配的 `dsh-superagent` 运行包随 Studio 一起校验、切换和回滚，Studio 通过 npm 运行时依赖调用 AgentHost 公开 CLI。更新前用户必须停止所有正在运行或有自动恢复意图的 Profile；更新器不能自动停止或改写恢复意图。新版 Studio 与运行包都 ready 后才提交，启动失败时整体恢复，不存在独立插件升级、分支切换或插件回滚流程。

独立 `@superagent-studio/agent-host` 仍由自己的产品流程发布和升级。变更 Hub 地址、客户端 UUID 或直连路由时，保留状态目录并按本节的绑定迁移步骤操作；Studio 使用该包公开的 CLI 子路径，不会把 AgentHost CLI 复制到 SuperAgent runtime。源码/DSH 兼容性开发才从 monorepo 根目录显式运行 `pnpm build` 或 `pnpm studio:build`，不能把 `packages/superagent` 当独立发布仓库。

在 `superagent-studio` monorepo 根目录运行以下测试，验证直连、Hub 握手、归属迁移和启动超时处理。Windows 上创建临时 Git 镜像可能超过默认 5 秒。

```powershell
pnpm --filter dsh-superagent exec vitest run tests/execution-remote-protocol.spec.ts tests/execution-remote-start.spec.ts --testTimeout=30000
pnpm --filter agent-host exec vitest run tests/execution-hub-client.spec.ts tests/execution-agent-host-routes.spec.ts --testTimeout=30000
```

在 monorepo 根目录运行 `pnpm hub:test`，执行 SuperAgent Studio 与本仓库 AgentHost 源码的联调。需要外部 AgentHost checkout 时，可设置 `DSH_AGENT_HOST_SOURCE` 指向 `packages/agent-host` 根目录。使用支持 `node:sqlite` 的 Node，例如 22.20。缺少 SQLite 支持时用例会跳过；默认源码缺失会使测试失败。设置 `DSH_HUB_TEST_IDLE=1` 可额外观察 32 秒空闲注册连接。

跨仓联调使用真实回环 WebSocket 和内存账本。两个 Profile 共用一个客户端和节点，验证各自取消回执、反向工具调用、单通道断开与重连、节点进程代次变化、客户端冲突和撤销。测试使用模拟命令处理与生命周期回执，无需调用实际智能体。跨机器部署时另行核对真实网卡地址和代理转发。
