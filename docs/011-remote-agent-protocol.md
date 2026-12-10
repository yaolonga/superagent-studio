# 011 · 远程执行器 WebSocket 通信协议（Draft）

本文档定义控制面（`dsh-superagent` / `RemoteExecutionGateway`）与远端执行宿主（`RemoteAgentHost`）之间的 WebSocket 通信协议（`protocolVersion: 1`）。

协议在语义上完全对齐 [src/execution/contracts/hosted.ts](../src/execution/contracts/hosted.ts) 中已定义的 `ExecutionGateway`、`ExecutionCommand`、`ExecutionEvent`、`RecoveryObservation` 与 `ControlRequest` 契约，目标是让 `HostedAgentDriver` 无需感知执行器位于本机还是远端节点。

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

### 核心设计原则
1. **契约同构**：所有命令、事件、对账结果与工具控制请求直接复用 `hosted.ts` 数据模型，不引入第二套状态机。
2. **双工单连接**：同一条 WebSocket 连接同时承载控制面下行命令（RPC）、远端上行事件推送（Push）以及远端向控制面发起的工具/审批回调（反向 RPC）。
3. **凭据不离控制面**：IM Bot Token、Gitea/GitHub 高权限凭据及 `ControlToolService` 鉴权策略始终保留在控制面节点。
4. **保守并发安全**：任何断连、重启或超时导致状态不可确认时，均保持 `ownedWork: 'unknown'`，禁止在同一工作区并发启动第二个写入者。
5. **推拉结合，断点续传**：正常在线时由远端主动推送事件以保证低延迟；重连或出现序号空洞时通过 `readEvents(afterSeq)` 游标补拉，保证事件不丢、不重、有序。

---

## 2. 连接建立、方向与安全认证

### 2.1 连接拓扑（一期优先模式 B，模式 A 后续扩展）
协议帧本身不绑定建连方向，按已确认的一期落地策略：
- **模式 B（一期主推：反向注册 / `dsh-superagent` 为 WS Server）**：
  - `dsh-superagent` 控制面作为 WebSocket 服务端，暴露注册端点（如 `wss://<control-plane>/ws/nodes`），维护**在线节点注册表与服务发现**。
  - 远端执行机器上的客户端（`RemoteAgentHost`）主动发起连接并通过 `node.hello` 注册 `nodeId`、节点能力与可用执行器，控制面即可在节点发现列表中动态感知上线/下线并向其派发任务。
  - 该模式天然穿透 NAT / 办公内网 / WSL，远端执行机器无需暴露公网或内网监听端口。
  - **多 Server 与多 Profile 兼容**：`RemoteAgentHost` 客户端支持配置多个服务端连接（`servers: [...]`），同时兼容直连单个 `dsh-superagent` Profile 或接入 `manager` / 共享 Node Hub 的统一端口；当同一台远端主机服务多个 Profile 时，本地工作区与 SQLite 账本按 `ref.scope.profileId`（及连接来源）分目录隔离。
- **模式 A（后续扩展：正向直连）**：控制面作为 WS Client 主动拨号连接远端 WS Server，留待后续版本按同一帧协议接入。

> 建连并完成握手后，逻辑角色严格分为 **Control（控制面，即服务端）** 与 **Host（远端执行端，即客户端）**。

### 2.2 传输安全与鉴权
1. **传输加密**：生产环境强制使用 `wss://`（TLS 1.2+），或运行在可信 SSH 隧道 / WireGuard 专网内。
2. **身份认证**：
   - 建连 HTTP Upgrade 请求头携带 `Authorization: Bearer <node-shared-token>`（或双向 TLS 客户端证书）。
   - 未通过认证的连接直接返回 HTTP `401 Unauthorized` 拒绝升级。
3. **节点绑定**：控制面配置中为每个节点绑定唯一的 `nodeId` 与允许运行的 `providerId` 列表；握手阶段校验 `hello.nodeId` 与 Token 归属一致，否则以关闭码 `4003` 断开。

---

## 3. 帧结构（JSON-RPC 2.0 Message Envelope）

所有 WebSocket 文本帧均为遵循 **JSON-RPC 2.0** 规范的 UTF-8 JSON（与 MCP Bridge 保持同一协议格式），最大单帧限制默认 `4 MiB`（超限由发送方按分页/分块拆包，否则接收方以 `4009 Message Too Big` 断开）。

协议包含三类标准 JSON-RPC 2.0 消息：

### 3.1 请求（Request）
```json
{
  "jsonrpc": "2.0",
  "id": "req-01J9X...",
  "method": "gateway.dispatch",
  "params": { }
}
```
- `id`：调用方生成的唯一请求 ID（字符串或整数），用于关联响应。
- `method`：RPC 方法名，见第 5、6 节。
- **调用超时**：由发送方在本地维护（如默认 `30000 ms`，或依据 `ControlRequest.deadline` 计算）；超时后本地返回 `REQUEST_TIMEOUT`（可重试或按未知处理）。

### 3.2 响应（Response）
成功时：
```json
{
  "jsonrpc": "2.0",
  "id": "req-01J9X...",
  "result": { }
}
```
失败时：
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
- `error.data` 完整承载 [hosted.ts](../src/execution/contracts/hosted.ts) 中的 `ExecutionError` 结构（`code`、`message`、`phase`、`retryable`、`providerCode?`），供上层直接映射业务错误语义。

### 3.3 通知 / 单向推送（Notification，不带 `id`）
```json
{
  "jsonrpc": "2.0",
  "method": "events.batch",
  "params": { }
}
```
- 不含 `id` 字段，接收方**不回发 Response**；用于事件流实时推送、节点状态变更通知以及应用层心跳。

---

## 4. 握手、能力协商与心跳保活

### 4.1 握手与节点注册发现（`node.hello`）
WebSocket 建连后的**第一条业务请求**必须是 `node.hello`（未完成握手前不处理任何业务方法，否则返回 `HANDSHAKE_REQUIRED`）：
- **方向**：执行端客户端连上后立即主动发送 JSON-RPC Request（`method: "node.hello"`），控制面服务端校验并登记到节点注册表后在 `result` 中返回握手确认。
- **动态服务发现**：支持两种注册方式——（1）管理员在控制面预配 `nodeId` + Token 后接入；（2）使用全局/项目级注册 Token 接入时，控制面根据 `node.hello` 携带的 `nodeId` 与 `providers` 清单自动完成节点注册与状态上线；节点断线后自动转为 `offline`（保留历史与运行中 Attempt 索引，待重连后恢复）。

Host 发送 `node.hello` 参数：
```json
{
  "protocolVersion": 1,
  "minSupportedVersion": 1,
  "nodeId": "gpu-box-01",
  "nodeIncarnation": "inc-8f2a9c40-1b3d-4e7a",
  "hostname": "dev-wsl-01",
  "platform": "linux",
  "arch": "x64",
  "agentHostVersion": "0.1.0",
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
  "activeAttempts": [
    {
      "ref": { "scope": { "profileId": "default", "ticketId": "t1", "assignmentId": "a1" }, "runId": "r1", "attemptId": "att-1", "attemptNumber": 1, "fence": 1 },
      "state": "running",
      "lastEventSeq": 42,
      "ownedWork": "active"
    }
  ]
}
```

Control 校验版本兼容与 `nodeId` 后返回：
```json
{
  "accepted": true,
  "negotiatedVersion": 1,
  "controlPlaneIncarnation": "cp-4d91a0",
  "serverTime": "2026-12-10T07:00:00.120Z",
  "heartbeatIntervalMs": 15000,
  "heartbeatTimeoutMs": 45000
}
```
若版本不兼容，返回 `{ "accepted": false, "error": { "code": "PROTOCOL_INCOMPATIBLE", ... } }` 并关闭连接（关闭码 `4002`）。

### 4.2 `nodeIncarnation` 与重连对账触发
- `RemoteAgentHost` 每次进程重启必须生成全新的 `nodeIncarnation`。
- 控制面记录每个 `nodeId` 最近一次观察到的 `nodeIncarnation`：
  - 若**连接闪断重连且 `nodeIncarnation` 未变**：远端进程仍在运行，控制面针对已活跃 Attempt 按 `lastEventSeq` 补拉缺失事件即可恢复监听。
  - 若 **`nodeIncarnation` 发生变化**（或 `activeAttempts` 中存在控制面未知的运行态）：控制面立即对相关 Ticket/Attempt 触发 `gateway.reconcile`，根据返回的 `disposition` 与 `ownedWork` 决定接管、重试或报错锁定。

### 4.3 心跳与断线状态
- 控制面每 `heartbeatIntervalMs`（默认 15s）发送 WebSocket 控制帧 `PING`（或 JSON-RPC Notification `method: "heartbeat"`）。
- 超过 `heartbeatTimeoutMs`（默认 45s）未收到对端响应或任何帧，判定连接断开：
  - 控制面将节点状态置为 `disconnected`，开启指数退避重连（`1s -> 2s -> 5s -> 10s -> 30s`）。
  - 节点离线期间，所有发往该节点的非幂等启动请求快速拒绝（`NODE_UNAVAILABLE`, `retryable: true`）；已运行的 Attempt 不标记为失败，等待重连后 `reconcile`。

---

## 5. 控制面下行 RPC（Control → Host）

除 `gateway.*` 外，补充 `runtime.probe` 与 `workspace.*` 用于远端环境发现与工作区准备。

### 5.1 `gateway.dispatch`
发送 `ExecutionCommand`（`start` / `submit` / `cancel`），返回 `CommandReceipt`（`durably-accepted` 或 `rejected`）。
- **幂等语义**：
  - Host 以 `(attemptId, commandId)` 为幂等键持久化到远端本地 SQLite Ledger。
  - 同一 `commandId` 且 `requestDigest` 一致：直接返回原 `CommandReceipt`，不重复执行。
  - 同一 `commandId` 但 `requestDigest` 不同：拒绝并报错 `COMMAND_CONFLICT`。
  - `ordinal` 乱序或 `fence` 落后于当前已知最大 `fence`：拒绝并返回 `STALE_FENCE`。
- **异步语义**：`start` / `submit` 在命令落盘后即可返回 `durably-accepted`，后续执行进度通过事件流回传。

### 5.2 `gateway.inspect`
- 参数：`{ "ref": AttemptRef }`
- 返回：`AttemptObservation`（包含 `nodeIncarnation`、`state`、`lastEventSeq`、`ownedWork`、`conversation`、`exit`）。

### 5.3 `gateway.readEvents`
- 参数：`{ "ref": AttemptRef, "afterSeq": number, "limit": number }`
- 返回：`EventPage`（`firstAvailableSeq`、`throughSeq`、`hasMore`、`events`）。
- 用于冷启动、重连断档补拉以及反压兜底。

### 5.4 `gateway.reconcile`
- 参数：`{ "ref": AttemptRef }`
- 返回：`RecoveryObservation`（`disposition`、`observation`、`evidence`）。
- Host 只读检查本地 Ledger 与真实 OS 进程树（PID / Job Object / PGID / 原生会话文件），**不产生副作用**。

### 5.5 `gateway.readTranscript`
- 参数：`{ "ref": AttemptRef, "cursor"?: string }`
- 返回：`TranscriptPage`。
- 说明：若控制面已将 `readEvents` 完整同步到本地账本，也可直接本地投影；保留该 RPC 作为远端直读兜底。

### 5.6 `runtime.probe`
- 参数：`{ "providerId"?: string, "refresh"?: boolean }`
- 返回：远端节点指定或全部 Provider 的 `RuntimeProbe` 与模型目录（`defaultModel`、`models`），供控制面设置页展示及 `TargetResolver` 校验 `configRevision`。

### 5.7 `workspace.prepare` / `workspace.cleanup`
- 远端智能体在远端本地磁盘编辑代码，控制面只下发仓库标识（`RepositoryIdentity`）、目标分支/基础提交及 worktree 名称，不传输代码库。
- 若仓库需要短时效 Git 鉴权（如私有 Gitea HTTP Pull/Push），控制面在 `workspace.prepare` 中下发**仅限当前仓库与当前 Attempt 有效期的短时效凭据**（或由远端 Git credential helper 通过反向 `control.call` 向控制面实时换取），避免将长期 PAT 写入远端节点配置。

---

## 6. 远端上行请求与事件推送（Host → Control）

### 6.1 实时事件批推送：Notification `method: "events.batch"`
Host 在 `AgentHost` 落盘事件后，立即打包推送（建议按 50ms 或最多 50 条做微批合并，避免高频流式 delta 刷爆帧队列）：
```json
{
  "jsonrpc": "2.0",
  "method": "events.batch",
  "params": {
    "ref": { "scope": { "profileId": "default", "ticketId": "t1", "assignmentId": "a1" }, "runId": "r1", "attemptId": "att-1", "attemptNumber": 1, "fence": 1 },
    "throughSeq": 45,
    "events": [ ]
  }
}
```
- 控制面收到后写入本地关联缓存，检查 `seq` 是否连续：
  - 若连续（`event.seq === expectedSeq`），直接唤醒 `HostedAttemptWatcher`；
  - 若发现跳号（`event.seq > expectedSeq`），立即调用 `gateway.readEvents(ref, expectedSeq - 1, 200)` 补齐空洞后再推进。
- 可选确认：控制面定期发送 Notification（`method: "events.ack", params: { attemptId, ackedSeq }`），供远端决定何时允许裁剪旧事件内存缓冲（远端 SQLite 仍保留完整记录直到过期清理）。

### 6.2 工具与审批反向调用：Request `method: "control.call"`
当远端 CLI（Codex / Claude Code）调用本地 MCP Bridge 暴露的工具（如 `orchestrator_report`、`gitea-api`、`devlog_recall`、`skill_env`）或触发审批请求时：
1. 远端 MCP Bridge 阻塞等待 `RemoteAgentHost`。
2. `RemoteAgentHost` 封装 `ControlRequest`（带 `callId`、`ref`、`turnId?`、`deadline`）通过 JSON-RPC Request（`method: "control.call"`）发往控制面。
3. 控制面路由给 `ControlToolService.invoke(...)` 执行：
   - 校验 `ref.attemptId` 与 `ref.fence` 是否仍为当前有效代次；
   - 校验 `ToolBinding` 白名单与 Guard 策略；
   - 按 `callId` 去重，避免网络重传导致重复上报（如重复发送 IM 消息或重复绑定 PR）。
4. 控制面通过 JSON-RPC Response 在 `result` 中返回 `ControlResponse`（`ok` / `denied` / `error` / `cancelled` / `unknown`）。

**超时与断线行为**：
- `control.call` 携带明确的 `deadline`（例如 60s）；超时或断线时，Host 向远端 CLI 返回可判定的拒绝/失败结果，不无限挂起远端进程；若控制面已完成副作用但回包丢失，重连重试同一 `callId` 时由控制面返回幂等去重结果。

### 6.3 附件/图片同步：Request `method: "artifact.fetch"`
当用户通过钉钉/飞书/GitHub 发送图片或附件时，控制面先把文件缓存在控制面本地工作目录或对象缓存，并在 `ExecutionTurn.inputs` 中附带摘要与资源引用（如 `uri: "control://attachments/<attId>/<name>"`）。
- 远端 `RemoteAgentHost` 在执行 `start` / `submit` 前，发现输入包含未缓存的远端附件引用时，通过 JSON-RPC Request（`method: "artifact.fetch", params: { ref, attachmentId, offset, limit }`）分块拉取到远端工作区隔离目录，再将其本地路径喂给远端 CLI（如 Codex `--image` 或 Claude `stream-json` base64 块）。
- 避免将附件整包塞入 `gateway.dispatch` 命令帧，防止触发 WebSocket 帧大小限制或阻塞事件循环。

---

## 7. 标准错误码映射

协议统一使用 `ExecutionError` 结构，关键错误码约定如下：

| 错误码 | `phase` | `retryable` | 触发场景与处理语义 |
|---|---|---|---|
| `PROTOCOL_INCOMPATIBLE` | `configuration` | `false` | 握手协议版本不匹配，拒绝建连 |
| `UNAUTHORIZED` | `configuration` | `false` | Token / 证书校验失败 |
| `NODE_UNAVAILABLE` | `start` / `input` | `true` | 目标节点未连接或心跳超时 |
| `REQUEST_TIMEOUT` | `observe` / `tool` | `true` | RPC 超时，需按情况走 `reconcile` 或重试 |
| `STALE_FENCE` | `start` / `input` / `tool` | `false` | 携带过期 `fence`，已被新 Attempt 取代 |
| `COMMAND_CONFLICT` | `start` / `input` | `false` | 同一 `commandId` 对应不同 `requestDigest` |
| `ATTEMPT_CANCELLED` | `input` / `stop` | `false` | Attempt 已处于取消或终态 |
| `WORKSPACE_LOCKED_UNKNOWN` | `start` | `false` | 上一 Attempt 的 `ownedWork === 'unknown'`，拒绝双写 |
| `UNSUPPORTED_CAPABILITY` | `configuration` / `start` | `false` | 节点能力或 `configRevision` 与 `TargetResolver` 不一致 |

---

## 8. 流控、容错与可观测性

1. **背压与大输出保护**：
   - 单条进度文本或工具输出超过单帧限制（如超过 `256 KiB`）时，远端在入库与推送前按尾截断并标注 `[truncated]`，完整日志留在远端工作区供按需读取。
   - 控制面未决 `control.call` 并发数按 Ticket 上限限制，防止恶意循环工具调用耗尽控制面资源。
2. **时钟偏差容忍**：
   - 事件排序完全依赖单调递增的 `seq`，**不依赖跨机器物理时钟**；`deadline` 检查允许小幅时钟漂移或优先使用相对 `timeoutMs` 与控制面 `serverTime` 校准偏移。
3. **测试与演进策略（推荐落地顺序）**：
   - **Phase 1（契约与回环）**：在 `src/execution/contracts/remote-protocol.ts` 定义帧与消息类型，用内存/Loopback WebSocket 实现 `RemoteExecutionGateway` 与 `RemoteAgentHost` 服务端，先用现有的 `HostedAgentDriver` 集成测试套件全量跑通。
   - **Phase 2（WSL 跨进程联调）**：将 `RemoteAgentHost` 作为独立 Node Daemon 在 WSL 中启动，验证真实断网重连、`nodeIncarnation` 变更对账、工具回调与图片拉取。
   - **Phase 3（节点管理面板）**：在设置页增加远端节点管理（连接配置、在线状态、远端 RuntimeProbe 与可用模型目录同步）。
