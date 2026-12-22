# 执行器 Hub

SuperAgent Studio 的执行器 Hub 让多个 SuperAgent / Profile 同时复用同一个 AgentHost。SuperAgent Studio 负责客户端认证、节点发现、独立的 WebSocket 通道和在线节点生命周期指令。工单授权、执行器路由、订阅后续消息、审查和向 IM 交付仍由各 SuperAgent 负责。

| 接入方式 | 谁监听 | 谁主动连接 |
| --- | --- | --- |
| 直连，SuperAgent 作为服务端 | SuperAgent 的 `/ws/nodes` | AgentHost 的 `servers[]`，可配置多个 |
| 直连，AgentHost 作为服务端 | AgentHost 的 `listen`，路径 `/ws/nodes` | SuperAgent 启用 `remoteServer.clientEnabled`，在 `remoteServer.clients[]` 中配置 `url` 和 `token` |
| SuperAgent Studio Hub | SuperAgent Studio 与管理页共用同一 HTTP/WebSocket 端口 | AgentHost 和 SuperAgent 都作为客户端连接 SuperAgent Studio |

三种方式可分别启用。直连无需 SuperAgent Studio 中继。同一 Profile 访问同一执行节点时只保留一条有效路由。已有直连在线时，插件会跳过该节点的 Hub 附着。切换接入方式见下文的归属迁移。

## 保存服务器配置后怎样启动

1. 在「服务器」页面填写本机可绑定的 IP 或主机名，去掉协议、端口和路径。端口范围为 `1024–65535`。Windows 下先连接目标 WSL 发行版。保存写入所选运行根的 `config/server.json`，当前进程继续按「当前监听」服务。
2. 页面如显示「待重启生效」，先点「复制启动命令」，在原终端用 `Ctrl+C` 停止整个 SuperAgent Studio，再执行复制的命令。重启 Profile 或 AgentHost 无法切换 SuperAgent Studio 的监听端口。
3. 地址和端口分别读取，优先级从高到低为 `--host` / `--port`（`-p`）、`HOST` / `PORT`、服务器保存值、默认值 `127.0.0.1:3090`。例如只指定 `--port` 仍可沿用保存的地址。要采用保存值，移除对应的启动参数和环境变量。重启后确认「当前监听」，再复制新连接配置到两端。

Hub 连接地址取自运行中的监听。`127.0.0.1` 仅供本机。绑定 `0.0.0.0` 时页面按网卡列出可用 IPv4 地址，绑定 `::` 时枚举可用 IPv4 / IPv6 地址，过滤内部、回环、链路本地、未指定及多播地址。通配地址只用于监听。按两端各自的网络选择可达地址，IPv6 URL 使用方括号。网卡枚举无法保证跨网段、WSL 或代理可达。使用 TLS 反向代理时，请使用对端能访问的 `wss://` 地址，保留根路径 `/api/execution-hub/`、`/ws/execution-hub/` 和 WebSocket Upgrade、子协议头。页面识别 HTTPS 后生成 `wss`，代理的外部域名和端口仍需核对。

## 客户端接入与核对

在「执行器 Hub」中分别添加「远程执行器」和「SuperAgent」客户端。每条记录有稳定的客户端 UUID 和独立 Token。Token 可随机生成或自填，长度为 16–512 个字符，只接受 WebSocket 子协议允许的 ASCII 字符。建议用字母、数字、`-` 和 `_`。含空格、`/`、`=` 的值会被拒绝。已撤销记录的 Token 也不能重复使用。管理页可回看 Token，状态文件 `execution-hub.json` 存储原值，请限制状态目录的访问权限。面板登录凭据、两个 Hub 角色的 Token 和直连 Token 分开使用。

在远程执行器的「查看连接配置」中复制适合该机器的配置。已有节点保留原 `stateDir`、`nodeId` 及其他连接。以下为 AgentHost 的示例片段，令牌为占位值。

```json
{
  "hub": {
    "endpointUrl": "wss://studio.example/ws/execution-hub/node",
    "token": "REPLACE_WITH_EXECUTOR_TOKEN"
  }
}
```

在执行机上运行 `agent-host start -d`，打开终端显示的本机管理页，默认地址是 `http://127.0.0.1:19831`。节点尚未配置连接时，保存配置后在页面点「启动」。已经接入的节点保存配置后可在页面点「重启」，也可以运行 `agent-host restart -d`。`agent-host stop` 会同时停止执行节点和管理页。使用非默认配置文件时，请给每个命令附加同一个 `--config <路径>`。管理页只监听本机回环地址。

在插件「执行 → 远程节点接入与发现」中启用 SuperAgent Studio Hub，填入 SuperAgent 客户端配置中的 `/ws/execution-hub/controller` 地址和对应的 SuperAgent Token。Profile 的 `machine.profileId` 必须稳定且非空。SuperAgent Studio 按项目名称补齐受管配置中缺失的值，保留显式配置。Hub 页面不配置 Profile，也无需手填 `channelId`。保存后检查以下三层状态。

| 看到的状态 | 已确认的事实 | 下一步 |
| --- | --- | --- |
| SuperAgent Studio 显示执行器在线 | AgentHost 已向该 SuperAgent Studio 注册 | 查看插件的 Hub 发现列表。若认证失败，核对 SuperAgent 角色的 Token、地址和代理 |
| 插件发现节点 | 当前控制面可以读取库存。`controllerConnected` 可来自另一个 Profile | 等待「本 SuperAgent 已接入」。若显示归属不匹配，核对当前 Profile、控制器和客户端 ID |
| 本 SuperAgent 已接入 | 本 Profile 的通道已完成归属确认 | 在接入节点中检查 Provider 探测结果，并在工单路由策略中选择目标。库存快照不保证执行器已登录或可运行 |

## 注册、转发和身份

1. AgentHost 使用执行器 Token 连接 `/ws/execution-hub/node`。首个请求 `hub.register` 使用 `version: 2`，包含 `nodeId`、本次进程的 `nodeIncarnation`、`hostname`、`platform`、`arch`、`agentHostVersion` 和 `providers` 数组，可选 `stateDir`。同一凭据重连且通过校验后，Hub 才会替换旧注册。其他凭据不能抢占在线同名节点。
2. SuperAgent 通常每 5 秒通过 `GET /api/execution-hub/nodes` 发现 `relayVersion: 2` 节点，再连接 `/ws/execution-hub/controller?nodeId=...`，发送 `hub.ready`。SuperAgent Studio 给这次附着分配独立 `channelId`，经注册连接发送 `hub.attach`，携带由认证确定的 SuperAgent `clientId`。
3. AgentHost 用原执行器 Token 另连 `/ws/execution-hub/channel?nodeId=...&channelId=...`。每个通道只配对一次。AgentHost 经通道发送执行协议 `node.hello`，其 `protocolVersion` 仍为 `1`。插件返回 `owner`，AgentHost 核对并持久化归属后发出 `hub.bound`。插件验证节点、节点进程和控制面进程身份后才开放派单。
4. 每个 Profile 有独立数据通道，支持共用一个 SuperAgent 客户端。命令、回调和产物按通道双向转发。某个 Profile 断线不影响其他通道。注册连接断开会移除该节点及其所有通道。Hub 不离线排队。单消息上限 4 MiB，目标待发数据加新消息超过 4 MiB 时关闭该通道。大文件由两端的分块传输协议处理。

节点按 `providerId` 唯一标识智能体，未发现可用智能体时上报空数组。每项包含适配器版本 `adapterVersion` 和探测结果 `probe`。探测结果包括认证状态、能力和探测时间。CLI 路径、默认模型、模型目录和推理强度仅在执行机上报时展示。重复标识、旧版字符串列表或不符合当前格式的快照会导致注册被拒绝。

Hub 只保留注册时的智能体快照，重新注册后更新。执行中的任务数随 `node.hello` 和 `heartbeat` 经独立通道送达各 SuperAgent。Studio 节点列表不显示实时任务数，打开管理页预览可按需读取。

## 通过已有连接预览 AgentHost

在 Studio 的远程执行器卡片或项目面板的在线节点列表点击「访问管理页」。当前站点提供页面和终端静态资源，数据与操作走已绑定的 WebSocket，无需为 AgentHost 再开放 Web 端口。页面可见时每 15 秒更新概览。查看列表只读取最近一次检测结果；有权限时点「重新检测」才会在执行机重新探测。

| 入口 | 通道 | AgentHost 配置字段 | 工作区范围 |
| --- | --- | --- | --- |
| SuperAgent 监听，AgentHost 主动连接 | 每个客户端地址的直连 WebSocket | `servers[i].managementAccess` | 当前控制器和项目 |
| AgentHost 监听，SuperAgent 主动连接 | 已绑定的直连 WebSocket | `listen.managementAccess` | 当前控制器和项目 |
| 登录 Studio 后的执行器页 | Hub 注册 WebSocket | `hub.managementAccess` | 该 Hub 已绑定的项目，不含直连和其他 Hub |
| SuperAgent 通过 Hub 连接 | 项目专属通道 | `hub.projectManagementAccess` | 当前控制器和项目，仅发现但未附着时不可访问 |

在执行机本机的 AgentHost「运行与连接」中选择对应权限并保存。已有配置默认 `read`（只读预览）；`none`（禁止访问）不提供入口。`agents`（智能体管理）可按适配器能力重新检测、安装或更新 CLI、设置执行默认值、登录、配置模型 Provider、拉取模型和测试。`full`（完整管理）另外允许卸载托管的 CLI，并逐个确认清理归属明确、已确认停止且干净的工作区；不接受任意路径、强制或批量删除。节点连接、令牌和监听配置仍在执行机本机管理。

工作区按项目隔离，智能体配置和登录态由节点共享。「经 Hub 接入的项目管理页权限」对该 Hub 已绑定的所有项目生效。如果只允许 Studio 管理，设置「Studio 管理页权限」为「智能体管理」，项目保持「只读预览」。管理页权限与原有 Hub 卡片接口分别授权；原配置接口显式设为「只读」时，管理页也禁止修改默认值。关闭 Hub 模型测试后，两个 Hub 页面入口都不能发起测试。

CLI 登录和模型 Provider 要求浏览器通过本机地址或直接 TLS 访问，节点主动连接使用 `wss://` 或本机回环，AgentHost 作为服务端时须监听在回环地址。经 Hub 转发还需 Hub 确认项目连接同样受保护。普通跨机 `ws://`、无法确认来源的反向代理和不支持确认第二段连接的旧 Hub 不开放这些敏感操作。已保存密钥不回显，修改 Provider 地址或协议需重新填入密钥。登录终端绑定当前连接和智能体，断线回收，不会在重连后接续输入。

双方在 `hub.register` 或 `node.hello` 协商 `managementPreviewVersion: 1`。项目还须确认 `node.bound` 或 `hub.bound`。每次连接分配新的 `previewConnectionId`；它只标识连接，不能代替页面认证。旧节点未声明管理权限时保持只读，更早的节点没有入口。仅更新连接权限时会重建对应通道；旧页面失效后需从列表重新打开。断线时未能确认的操作应先刷新核实，不会在新连接自动重放。

同源页面携带 `x-orchestrator-request: 1`，在原地址附加 `resource=status|providers|workspaces` 读取数据。`node.management.read({resource, cursor?})` 每页最多 48 KiB，游标按连接和资源绑定、一次有效，30 秒过期。一次读取总限时 30 秒，最多展示最近 200 个已核实的工作区。提交操作时使用同一路径的 JSON POST，映射为 `node.management.act({action, providerId?, body?})`，单次请求和响应各限 48 KiB。节点依据当前连接决定权限和工作区范围，不转发任意 HTTP、命令或本机配置文件。

## 归属迁移与升级

AgentHost 在本机账本绑定 `(controllerId, profileId)` 与接入路由。相同归属和相同 SuperAgent 客户端 UUID 仅换 Hub 地址或端口，更新地址并重连即可。旧版只记录 Hub 原始地址的绑定，首次升级应先在原地址完成握手。重建 SuperAgent 客户端会得到新的 UUID。撤销 SuperAgent 立即关闭其数据通道，撤销执行器会断开其节点及下属通道。撤销操作保留 AgentHost 本机绑定和工单历史。

换客户端 UUID、直连改 Hub 或 Hub 改直连时，先让相关任务结束，在执行机的管理页保存新目标配置并保留原状态目录。保存后用 CLI 停止节点，再核对 `routes` 输出的 `controllerId`、`profileId` 和旧 `routeId`。将下面的占位符换成实际值。`--client` 填 SuperAgent Studio 的「SuperAgent → 查看连接配置」里的客户端 UUID。

```sh
agent-host stop --config ./agent-host.config.json
agent-host routes --config ./agent-host.config.json
agent-host rebind --from <routeId> --to hub --client <SuperAgent客户端UUID> --config ./agent-host.config.json
agent-host start -d --config ./agent-host.config.json
```

切到直连时，目标参数改为 `--to listen` 或 `--to server:1`，后者指 `servers` 第一项，去掉 `--client`。状态目录仍在使用、旧绑定变化、目标被占用、工作未确认停止或命令未结算时拒绝迁移。先在原连接核对任务，保留账本和工作区。

## 现行升级边界

Hub v2 兼容升级时，先由用户停止所有正在运行或有自动恢复意图的 Profile；更新器不得代为停止或改写恢复意图。正式 Studio 更新以 `@superagent-studio/studio` 整包为单位，包内的 `dsh-superagent` 运行包随 Studio 一起切换；AgentHost CLI 由 Studio 的 npm 运行时依赖提供。仅在新版 Studio 与匹配运行包都完成就绪检查后提交，启动失败时两者一起回滚；不再单独更新 Profile 插件、切换插件分支或回滚插件。

执行机上的独立 `@superagent-studio/agent-host` 仍按自己的产品流程升级。保留原 `stateDir`、节点身份和 Hub 连接配置，按现有 AgentHost 管理页或 CLI 完成独立节点切换。旧版共享 `agent-host.pid` 的进程不能由新版配置级控制通道接管；需要先在原启动终端停止旧进程，再启动新版并核对监听、节点注册、各 Profile 的 `connected-here` 状态和 Provider 探测结果。

源码开发或 DSH 兼容性验证才使用 monorepo 的显式构建入口 `pnpm build` 或 `pnpm studio:build`；仅更新工作区源码或刷新浏览器不会替换正式运行包。

## 生命周期和断线处理

SuperAgent Studio 每 20 秒向 Hub WebSocket 发送 Ping，下一轮仍没收到 Pong 时断开。AgentHost 注册完成后每 15 秒发一次 `hub.ping`，10 秒未获回复即关闭注册连接并退避重连。业务通道另有 15 秒心跳，控制面按默认 45 秒阈值清理失联节点。注册恢复后各 Profile 自行重建通道，Hub 不自动改派原工单。

SuperAgent Studio 只能向在线节点请求 `start`、`restart`、`stop`。返回 `accepted: true` 表示节点接受指令。重启后须确认节点以新 `nodeIncarnation` 上线。停止后需在执行机本地启动。请求被拒、确认前断线或 10 秒超时，操作结果需要通过本机 `status` 和节点重新注册情况核实。

工单启动 RPC 超时可能伴随远端已受理。此时控制面记录命令结果 `unknown`，保留已有 `ownedWork: active` 和工作区保护，按原 `commandId` 重试或对账。离线、RPC 失败或进程重启都不能证明原写入者已停。取消需确认 `terminal` 且 `confirmed-stopped`，未确认前禁止另起写入者。

## 远程智能体配置

若使用 Studio 节点卡片上的「配置」按钮，在执行机的「连接 Studio Hub」中把「Hub 智能体配置接口」设为「只读」或「允许读写」并保存。若使用「访问管理页」中的「配置执行默认值」，按上表授权即可。关闭卡片接口不会关闭已明确授权的管理页。旧节点和未授权的节点仍可发现与使用，卡片仅展示已上报的能力。

SuperAgent Studio 和 AgentHost 本机页使用同一份节点配置。保存模型、思考程度或沙箱权限后，新建会话立即生效。已有会话及原生恢复使用启动时的选项。启用该行为需要插件与 AgentHost 协商支持节点默认值，Profile 显式设置的值优先，并受执行机权限上限约束。

Studio 卡片在确认保存前断开时，弹窗会提示待确认。重连后可以查询原回执。回执保留七天。节点配置仍是原版本且查不到回执时，可以用原操作编号重试。两处同时编辑导致版本冲突时，先读取节点最新值再保存。远程管理页里的 CLI 登录进程在执行机运行，关闭登录窗口后重新检测认证状态。

## 智能体模型测试

在「执行器 → 本机智能体 → 管理」或「执行器 → 远程执行器 → 节点 → 智能体详情」打开「模型测试」。选一个题目开始测试。执行机会启动当前智能体，使用它已保存的认证和模型配置完成一轮调用。填写模型 ID 可以为本次测试临时选用其他模型。结果显示最终回复、耗时和失败原因。

本机入口需要支持模型测试的 SuperAgent 插件。Studio 节点卡片需要连接 Hub 的 AgentHost；管理页也支持两种直连。Hub 的「允许 SuperAgent Studio 发起模型测试」开关保存后随连接更新生效。测试使用执行机上的智能体，可能产生实际模型费用。

## API

| 请求 | 用途 |
| --- | --- |
| `GET /api/execution-hub` | 读取已注册客户端、连接状态和在线节点能力 |
| `GET /api/execution-hub/preview?nodeId=…&connection=…` | Studio 登录后打开节点管理页；项目端对应 `/orchestrator/preview`，经过 Studio 面板时保留 `/panel/<项目>/` 前缀 |
| `POST /api/execution-hub/preview?nodeId=…&connection=…` | 在当前连接内执行节点授权的管理操作；项目端同样向原管理页地址提交 |
| `POST /api/execution-hub/clients` | 新增执行器或 SuperAgent 客户端，可自定义或自动生成 Token |
| `POST /api/execution-hub/clients/:id/revoke` | 撤销指定客户端并断开它的连接 |
| `GET /api/execution-hub/nodes` | 使用 `Authorization: Bearer <controller-token>` 发现在线节点 |
| `POST /api/execution-hub/nodes/:nodeId/:action` | 向在线 AgentHost 发送 `start`、`restart` 或 `stop` 生命周期 RPC |
| `GET /api/execution-hub/nodes/:nodeId/agents/:providerId/config` | 实时读取节点上的字段定义、默认值和当前版本 |
| `PUT /api/execution-hub/nodes/:nodeId/agents/:providerId/config` | 提交单个智能体的默认值改动 |
| `GET /api/execution-hub/nodes/:nodeId/agents/:providerId/config/operations/:id` | 带 `baseRevision` 查询原操作回执 |

SuperAgent Studio 管理 API 由面板 Cookie/Token 认证。智能体配置路由还需要 `executorClientId`，对应节点在 Hub 的执行器身份。WebSocket 与节点发现 API 使用角色令牌。

## 联调验证

在 `superagent-studio` monorepo 根目录使用满足项目要求的 Node 22.20+（需支持 `node:sqlite`）。测试默认从本仓库的 `packages/agent-host/src` 加载源码；只有需要指向其他 AgentHost checkout 时，才设置 `SUPERAGENT_AGENT_HOST_SOURCE` 为该 package 根目录。

```powershell
pnpm hub:test
```

[联调测试](../tests/execution-hub-integration.test.ts) 使用临时状态文件、临时 SQLite 账本和回环 WebSocket，覆盖共享节点、预览范围、跨 Profile 访问拒绝、回调归属、单通道重连、节点进程重建、重复取消、归属冲突及令牌撤销。设置 `DSH_HUB_TEST_IDLE=1` 后再运行可额外观察 32 秒空闲连接。Node 不支持 `node:sqlite` 时用例会跳过；AgentHost 源码缺失则会直接报错。该测试使用模拟命令处理和生命周期回执，不调用付费智能体，也不验证实际跨网段网络或真实进程重启。
