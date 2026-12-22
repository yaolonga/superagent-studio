# SuperAgent 多项目运行时与 Studio 集成方案

> 状态：提议，供重构分支评审；不是已发布能力。现状取自 Studio 0.4.0 / AgentHost 0.3.0 同一提交 `cd78e17`。下文未注明“现有”的类型、接口、目录和性能门槛均为设计建议。本文不要求修改正在运行的项目。

## 1. 先定产品体验

可以按工作区切换项目。建议把 **项目** 作为管理、授权和恢复单位，把 **工作区** 作为项目的代码位置。用户新建一个项目，选仓库、消息来源、执行器与评估策略，不必再选 DSH Profile 或管理端口。项目内可以同时有本地 clone、多个工单 worktree 和远端工作区。删除其中一个工作区不会删除项目、工单或授权记录。

比如两个项目“商城”和“运营台”都可以有一个名为 `frontend` 的工作区，都能使用同一台 AgentHost 上的 Codex。用户在 Studio 总览看到两个项目的等待项；点进商城的工单，能看见它为何派给 Codex。此时改商城的默认执行器，群内对旧工单的追问仍交给原 Worker。停止商城也不能关闭运营台、共享节点或整个宿主。

推荐 **一个 Studio 入口 + 每个运行环境一个独立的 SuperAgent 宿主进程 + 每项目一份独立状态**。先做 Studio 原生监控和配置，再把编排从 DSH 中抽出。只有使用原生宿主的项目才取消独立 DSH Web 端口；需要 DSH 的项目能继续使用兼容模式。目标是安装、创建并运行一个原生项目时完全不需要 DSH。

## 2. 为什么今天不能往一个 DSH 实例里塞多个工作区

以下行号按文首基线；相对链接指向本仓库源码。

| 环节 | 已核实的行为 | 重构含义 |
| --- | --- | --- |
| 创建 | [new-project](../../packages/studio/templates/bin/new-project) 84、109–124、143–154、206–239：从 DSH 模板建 Profile，分配 Web 端口、state/sessions/storages，生成服务脚本；workspace.json 把工作区关联到主会话 | DSH 工作区是目录与会话的映射，不能替代项目的策略、监听、恢复和凭据范围 |
| 进程与控制 | [profile.ts](../../packages/studio/src/server/services/profile.ts) 1122–1192、1392–1401、1497–1511；[生命周期](../../packages/studio/src/server/services/profile/lifecycle/runtime.ts) 26–40；[dsh-client](../../packages/studio/src/server/infra/dsh-client.ts) 314、388、461：端口参与唯一性、服务身份、停止确认、面板认证和 API 寻址 | 只取消端口输入框会破坏启停、删除与健康检查；新接口不能用端口当项目键 |
| 运行时 | [入口](../../packages/superagent/src/index.ts) 8–22 注入 DSH 的会话、工作区、工具、模型、子进程与 Web 服务；[Runtime](../../packages/superagent/src/app/runtime.ts) 153–172、530–540、733–762 锁 stateDir、开 SQLite、装配 Engine、建立主会话、恢复任务、启动周期检查 | 选了远端 Worker 仍需启动 DSH 总管；不能只换 Worker 适配器 |
| 进程共享 | [Setup](../../packages/superagent/src/app/setup.ts) 102–105、[environment](../../packages/superagent/src/infra/environment.ts) 232–238 在进程上改环境变量与 PATH；[Sessions](../../packages/superagent/src/app/sessions.ts) 118–176、284–316 挂宿主事件、预设、工具和技能 | 同进程 A、B 交错运行时，A 的恢复回调可能覆盖 B 的环境。独立目录无法隔离这些副作用 |
| 领域 | [Intake](../../packages/core/src/intake.ts) 18–60、[Evals](../../packages/core/src/evals.ts) 163–181、[Tickets](../../packages/core/src/tickets.ts) 52–60、290 已有去重、订阅直通、受理校验、路由保存、恢复授权 | 保留 Engine；Studio 不再实现一套接单、分派或验收逻辑 |
| 执行 | [ExecutionService](../../packages/superagent/src/execution/application/execution-service.ts) 23、91–146 仍要求内置驱动；[路由](../../packages/superagent/src/execution/application/route-policy.ts) 39–65、79–111 使用 DSH 默认模型与 LLM | 外置 Worker 只解决执行这一层，主会话、评估、工具与来源都需要宿主替代能力 |
| 监控 | [执行面板](../../packages/superagent/src/client/execution-monitor.tsx) 1464 每两秒拉一次；[视图](../../packages/superagent/src/app/views/execution-monitor.ts) 159、216、355 组合执行信息；[活动](../../packages/superagent/src/app/monitor-activity.ts) 20–31 只留内存中最近 96 个信号 | 能先做 Studio 总览；轮询快照不能当作可重放的完整事件历史 |
| 管理 | [HTTP](../../packages/superagent/src/app/http.ts) 277–284、319–329、380–402 已提供状态、监控、派单预览、默认值和分块设置；[Settings](../../packages/superagent/src/app/settings.ts) 153–215 已处理版本冲突、策略通知与重启 | 把用户入口和跨项目查询搬到 Studio，写入仍经项目应用服务 |

## 3. 四种方案的代价

| 方案 | 管理端口和空闲开销 | 主要代价 | 判断 |
| --- | --- | --- | --- |
| 每项目 DSH，Studio 统一代理 | 面板统一，但依旧 N 个进程和端口 | 读接口分散，空闲成本不变 | 适合第一阶段兼容 |
| 一个 DSH，多 workspace | 可以共用监听；会话还能复用 DSH | 必须同时隔离插件实例、默认模型、事件钩子、环境、账号和状态锁；仍依赖 DSH | 不选为迁移中间层 |
| 全放进 Studio HTTP 进程 | 进程最少 | 关控制台会中断编排；Windows 上 Studio 与 WSL 运行环境也不相同 | 不作为默认 |
| 独立共享 SuperAgent 宿主 | 每个信任域一个宿主，原生项目无独立管理端口 | 多一条本机通信链路，需处理公平调度及宿主崩溃的影响面 | **推荐** |

现状粗算：1 个 Studio 端口（含 Hub）+ N 个 DSH Web 端口 + 显式启用的直连监听、转发及执行期临时监听。迁移 K 个项目后仅 DSH Web 一项减至 N−K。例如同一环境 10 个项目全迁后可少 10 个 DSH Web 监听，仍可能有 AgentHost、直连和临时 MCP 监听。共享能摊薄 Node、插件和面板加载开销；数据库、来源连接、模型上下文与活跃 Worker 仍按需占资源。内存节省须测量。

## 4. 目标边界与身份

```mermaid
flowchart TB
  UI[Studio Web / CLI] --> API[Studio 项目服务]
  API -->|兼容客户端| DSH[既有 DSH 项目]
  API -->|本机 IPC| Host[SuperAgent 共享宿主]
  Host --> A[项目 A: Engine / DB / 主会话]
  Host --> B[项目 B: Engine / DB / 主会话]
  A -->|按需| Local[本机 Worker]
  A --> Hub[Studio Hub]
  B --> Hub
  B -->|可选直连| Node[独立 AgentHost]
  Hub --> Node
```

**运行环境**由运行根、OS 身份、WSL 发行版及用户、信任域共同限定。一台机器允许多个宿主，但不能仅按路径前缀把不同身份合并。新宿主是 Studio 随包交付的一个独立进程，入口放在 `packages/superagent`，不额外发布守护服务包。首版保留现有 Linux/WSL 运行边界；[Windows 上的 Studio](../../packages/studio/src/server/infra/runtime.ts) 通过受控的 `wsl.exe -d … -u … --exec …` 长连接 stdio 桥访问运行根内的 Unix socket。原生 Linux 直接连接 socket。后续原生 Windows 可用具备用户 ACL 的命名管道。每个环境复用连接，不为每次刷新启动 WSL 命令。

本机连接需校验操作系统用户权限和受限目录内的宿主身份，握手核对协议版本、运行根标识、宿主代次与能力。消息要有限长、请求号、截止时间、取消与背压。浏览器只访问已认证的 Studio 接口；CLI 走同一项目服务契约，可在 Studio Web 退出时本机连接宿主。前端不得指定文件路径、运行根命令、任意目标 URL 或捏造操作身份。

| 对象 | 持有者与标识 | 存续规则 |
| --- | --- | --- |
| 项目目录项 | Studio 项目注册表：`projectId`、显示名、环境引用、宿主类型、状态定位引用 | ID 持久随机生成；兼容模式可有 Profile 定位信息。改名、迁目录、换端口不换 ID；同名重建必须换 ID |
| 项目运行单元 | 宿主内的 `ProjectRuntime`：每项目独立 Engine、SQLite、来源游标、总管收件箱、工单、工件目录和配置 | 一项目一写者、一个活动代次。停止释放资源，授权事实仍在项目库 |
| 工作区 | `projectId + workspaceId`：绑定规范仓库来源，按工单分配本机或远端检出 | 允许不同工作区名称相同。一个可写检出只给一个有效租约；不依据目录名判权 |
| 任务与执行 | 项目内 Ticket 记长期事实，Mandate 记授权，Assignment 记委派；attempt 与 fence 限制单次运行 | 主会话 ID、外部 thread ID、远端 run ID 都不能取代工单 ID。所有跨项目查询使用复合键 |

迁移最易遗漏的是连接身份。[当前 Runtime](../../packages/superagent/src/app/runtime.ts) 167、331–339 以 `masterId` 作为 `controllerId`，另取 `machine.profileId`；[AgentHost](../../packages/agent-host/src/remote/endpoint-ownership.ts) 15、47–68 持久绑定归属。迁移保留旧二元组、Hub 客户端 UUID 和路由；新项目另生成稳定归属，不能把整个宿主当成一个 controller。总管重建不改变远端身份。`runEpoch` 只隔离迟到的宿主命令，不能取代执行 attempt/fence、远端归属或监控游标。连接、工作区及管理权限继续按 [Hub 归属规则](../../packages/studio/docs/execution-hub.md) 校验。

## 5. Studio 先统一管理，再换运行方式

第一步新增一个项目客户端边界。Studio 自己管理项目目录和用户访问；运行时负责检查业务条件、保存设置和发出领域效果。以下是语义示意，类型由 `packages/contracts` 中的可序列化结构定义，不暴露 DSH 对象、数据库连接或 Node 句柄。

```ts
interface ProjectRuntimeClient {
  describe(): Promise<RuntimeCapabilities>
  snapshot(scope: MonitorScope): Promise<MonitorSnapshot>
  watch(cursor: Cursor, signal: AbortSignal): AsyncIterable<MonitorDelta>
  readBlock(block: BlockId): Promise<RedactedBlock>
  saveBlock(edit: BlockEdit, expectedRevision: number): Promise<SaveOutcome>
  previewDispatch(sample: DispatchSample): Promise<RouteExplanation>
  lifecycle(command: ProjectCommand): Promise<CommandReceipt>
}
```

服务端按已授权的 `projectId` 创建客户端并绑定调用者；读、改配置、控制运行、查看原始记录分别授权，订阅时和权限变化时重新检查。每次写入带 `requestId` 和观察到的运行代次，运行时拒绝旧代次。兼容客户端映射到旧面板 API 和现有 Profile 生命周期服务，原生客户端走本机 IPC。能力声明区分快照、增量、可写块、预览与生命周期支持；不能把不支持、离线或权限不足显示成空数据。旧版缺少幂等回执的动作若超时，先查当前状态，不自动重发。

### 5.1 具体放到 Studio 的页面

| 入口 | 用户能看见或操作什么 | 谁作最终决定 |
| --- | --- | --- |
| 总览 → 实时监控 | 按项目统计待评估、运行中、等用户、待审查、阻塞、失联；下钻到 Ticket → 委派 → 执行轮次、路由理由、工具摘要及证据 | Studio 汇总；真实状态取自每个项目，节点在线不等于运行健康 |
| 项目 → 执行器 | 默认目标、显式规则、自然语言策略、本机或远端、具体智能体和能力、可选模型与限制；用样例查看命中、淘汰与回退原因 | 项目执行器设置与路由器；预览只在用户触发时运行，提示可能调用模型，不创建 Ticket |
| 项目 → 评估与接单 | 主动模式、来源范围、评估模型、判定记录、待人工处理项；显示显式请求与普通讨论的差异 | 项目策略、总管和 Engine。不能在 Studio 收到消息时再评估一遍 |
| 项目 → 运行与恢复 | 期望状态、真实状态、最后心跳、总管积压、工单超时原因；分开暂停、停止、恢复及重试 | 项目生命周期服务和对应 Watchdog；UI 不自行重派 |
| 全局 → 智能体与节点 | CLI 安装、账号、模型目录、执行默认模板、Hub 注册与授权 | Studio 或执行机管理各自的实际安装和登录；与项目路由、接单策略分开 |

### 5.2 配置只有一个写入点

1. 项目保存 `executor`、`eval`、`policy`、`source:*` 与 `pause` 等块。沿用 [默认值导入](../../packages/studio/src/server/services/profile/agent-defaults.ts) 31–90：新建可复制模板，已有项目只在预览差异、显式同步后改变，保留项目覆盖。项目的 listener、连接开关和凭据仍只有原 Orchestrator 配置，Studio 不再保存第二份。Hub 注册凭据与项目连接配置各有职责。
2. 读返回脱敏值、字段可用性和块 revision；保存采用有类型的变更，区分不变、显式清除和更换。兼容客户端遵循 [executor 编辑规则](../../packages/superagent/src/app/executor-settings.ts) 15–66，不把脱敏占位符作为值回写。只有受信的交互入口能改面板限定字段，工具请求不能通过转发获得面板权限。
3. 同块写入按 revision 比较，异步校验返回后再检查，冲突给 409 与新版本，重新加载差异；不同块按最新状态合并。兼容期跨块不承诺原子更新。返回新版本、涉及工单、上下文通知和是否需重载；仅重载目标项目。离线只展示上次读取时间，不积压待重放写操作。
4. 默认值与路由变更影响新受理；存量工单保持路由，策略收紧时仍按当前授权复核、必要时阻塞。受理时区分设置块 revision、领域 `policyVersion` 和路由选择版本。若模型选择期间设置改变，重新检查决策前提，不能让旧结果越过新策略。

### 5.3 实时监控从快照演进到事件

- **兼容阶段**：按项目合并 `GET overview` 请求。[现有概览](../../packages/superagent/src/app/views/overview.ts) 41 起的 `flow.evaluating` 是正在评估的线程数，`person` 是待人工处理项，不能分别当成排队数和待审查数。首屏取明确可用的指标，剔除消息预览；选中详情才取 `GET execution/monitor` 和对应工单。全量待评估、待审查汇总需补充轻量投影，旧版本缺失时展示“未提供”。多标签页共享服务端采样，按需轮询、并发有上限、失败退避、无订阅停止采样。显示 `observedAt`、延迟、部分不可用和最后已知值。两个刷新周期之间的瞬时变化可能看不到，断连不能把“运行中”改报成“已结束”。
- **原生阶段**：宿主在项目一致读边界生成快照和游标 `{projectId, streamEpoch, seq}`。先登记有界订阅，再取水位与快照，从水位之后补发，避免读取窗口丢变更。只发布提交后的投影变化，可用 [Store](../../packages/superagent/src/app/store.ts) 154–179 的事务后钩子。每项目独立递增，重复序号忽略；缓存越界、代次变化或缺号时只重取该项目快照。跨项目没有虚假的总顺序。
- **浏览器**：一条同源 SSE 流复用已授权项目，按项目维护游标；控制操作仍走有请求号的 HTTP。慢客户端只合并可替代的统计项，超出队列预算发送重置指示或断开重连，不反压工单执行。项目下线、移除和权限撤销需清除相应订阅与缓存。
- **审计**：瞬时信号与可持久查询的工单、评估、报告、交付和操作记录分离。浏览器收到的是脱敏摘要，原文、工具参数、凭据、日志和图片不进汇总流；详情重新鉴权。远端历史缺失返回“该轮次记录不可用”，不能用没有活动信号推断没有执行。消息交付继续使用 [持久效果队列](../../packages/superagent/src/app/effects.ts) 56–74，不依赖 SSE。

## 6. 把 DSH 变成可选宿主，不重写 SuperAgent

### 6.1 三条业务路径必须保持

1. **线程追问**：先按项目、来源和线程做去重与订阅分发。已有负责工单的后续输入交原委派处理。仅作上下文的订阅不授予行动权；没有负责者的消息仍按原规则进入评估。项目切换、总管重建、默认模型改变都不重选旧 Worker。
2. **新请求**：来源校验与策略准入 → 显式请求交总管；推断候选按 `off / observe / auto` 处理 → 限定范围、需要时澄清或拆分 → 规则优先、可选语义选择 → Engine 复核评估 ID、受理键及策略版本，持久保存委派和路由。Router 只选可用目标，不拆需求、不授予权限。普通群聊还要看来源是否接收全量、来源范围和准入表；默认 `observe` 只记录推断提案，不能因接入 Studio 而自动执行。
3. **执行回报**：校验当前项目、Mandate、Assignment、attempt 与证据版本，再走审查和交付。进程正常退出不是验收。Worker 没有总管权限，模型文本不能直接修改策略或创建授权。审查期间报告更新须重取证据；聊天回执、PR 等外部效果先核对是否已送达再决定重试。

参见 [评估交付](../../packages/superagent/src/app/assessment.ts) 91–115、[策略](../../packages/superagent/src/policy.ts) 58–62、86–89、227–230、277–315 与 [审查接口](../../packages/superagent/src/app/http.ts) 350–375。总管实际收到候选卡后才开始评估时限；排队等待另记延迟，不能因宿主忙误判模型超时。

### 6.2 从调用点切出最小能力

| 边界 | 现有适配 | 原生宿主的最小实现 |
| --- | --- | --- |
| 总管 `Coordinator` | [Sessions](../../packages/superagent/src/app/sessions.ts) 与 DSH 主会话、工具、上下文通知 | 每项目独立的持久收件箱、结构化决策循环与受限工具；按需唤醒，不为每项目挂一条常驻模型进程 |
| 角色模型 `ModelPort` | [role-models](../../packages/superagent/src/app/role-models.ts)、[语义路由](../../packages/superagent/src/execution/application/route-policy.ts)、[诊断](../../packages/superagent/src/app/watchdog/diagnosis.ts) | 分角色解析模型和凭据引用，传入期限、取消和用量预算；保留原模型来源提示，未配置则明确不可用 |
| 消息与仓库 `SourceRunner` | [Repo](../../packages/superagent/src/sources/repo/index.ts) 328、[飞书](../../packages/superagent/src/sources/feishu/index.ts) 132、[钉钉](../../packages/superagent/src/sources/dingtalk/index.ts) 198 由 Cordis 注册和释放 | 把注册与生命周期移到项目容器，复用已有来源类型、事件循环、上下文、游标和去重。首批仅开验证过的来源 |
| 工具与工作区 | DSH 工具、Skill、执行环境、工作目录和后台任务 | 显式传项目根、授权、绝对工作目录、子进程环境、凭据引用、资源读取与 Job 生命周期；复用既有回调授权，不共享全局变量 |
| Worker 驱动 | 内置 DSH 与 [HostedDriver](../../packages/superagent/src/execution/application/hosted-driver.ts) | 驱动按能力注册而非必传内置驱动；先通已有本机/远端 hosted 路径。缺少所需驱动应阻塞，不能回退到另一个身份 |
| 对外管理 | DSH HTTP 路由和插件面板 | 抽取现有视图、命令和校验为项目应用服务，旧 HTTP 与新 IPC 都调它，Studio 不直接访问 SQLite |

总管接口只需要投递带稳定 ID 的候选、显式委托、通知和待审报告，以及读取进度、取消和恢复。先把现有 DSH 行为包进去；再用一个支持结构化输出的模型后端验证原生实现。收件箱以项目和消息 ID 去重，落盘应答与实际消费分开；决策携带原评估或报告版本，通过白名单动作调用 Engine。超时、格式错误、缺少上下文时保留人工处置，不默认批准。持久化必要事实与上下文引用，不跨项目共享聊天历史，不能把旧 DSH 会话文件当成新总管的记忆。

现有语义路由按 `eval.model ?? DSH 当前默认模型` 选择。兼容模式保留原逻辑；迁移预检要列出依赖隐式默认值的角色，要求先指定可用的原生模型，或明确改用规则路由。总管、接单评估、语义选路、Worker、语义 Watchdog 分开显示实际选择及来源；禁止用某个 CLI 的默认登录冒充总管凭据。首版不开放原生自动接单；仅当评估、审查、拒绝和人工恢复对照通过后再允许选择 `auto`。

包依赖限定为：`contracts` 放跨进程消息；`core` 继续保存领域逻辑与最小端口；`superagent` 分开无 DSH 的项目应用层、共享宿主入口和 DSH 适配入口；`studio` 只有客户端、跨项目视图、命令入口和打包；`agent-host` 仍是独立产品。先在现有包内隔离导入图，不先拆新 npm 包。构建检查原生入口及其传递依赖不能加载 DSH/Cordis，创建项目不能先执行 DSH 模板或要求 DSH 安装检查；仅在 DSH 模式启用旧入口。Studio 发行包可同时带兼容运行包。

## 7. 生命周期和故障处理

### 7.1 谁负责启动和停止

启动命令先原子登记期望状态。宿主按运行根单例加锁，项目按原状态目录另行加锁；在锁内递增持久 `runEpoch`，验证项目映射和配置，打开库并恢复收件箱、执行账本及待交付效果，完成核对后才允许新派单。兼容与原生必须竞争同一写者锁，不能仅靠内存表。每个项目命令串行；操作回执与“已经就绪”分开。配置不完整进入待配置，仍可诊断，不反复重启。

| 操作或故障 | 处理与确认条件 |
| --- | --- |
| 暂停业务 | 延续既有暂停语义，仍记录来源，暂停新评估、分派与渠道投递。已有执行单独显示，不等于停止进程 |
| 停止项目 | 先持久化停止意图，禁止新派单，关闭该项目来源和计时器，按现有语义取消/核对 Worker 与 Job，排空进行中的写入，关闭数据库后释放锁。未获远端确认记“停止未确认”，禁止自动重派、删除或迁移 |
| 删除项目 | 确认项目代次、停止意图、锁已释放、没有未结算委派或共享目录，分开确认删除数据；删除项目不能停止共享节点或删除其他工作区 |
| Studio 退出 | 已启动原生宿主独立存活；[现有 Hub](../../packages/studio/src/server/index.ts) 971、1022 随 Studio 关闭。依赖它的项目显示连接中断，重连重核归属与执行记录，不能据此判定远端已停。直连不走 Hub，但仍需检查实际网络依赖 |
| 宿主崩溃 | 由一个进程守护者按期望状态、身份和重试预算恢复。未配置系统守护时，由下次 Studio/CLI 启动触发核对，不承诺关机后自恢复。接管前须证明旧进程和锁已退出；重复崩溃的项目单独隔离 |
| 任务超时或断线 | 能确定未接收的瞬时故障才按原命令 ID 有限退避。结果未知先查账；已执行则补回执，仍运行则重新附着；授权变化、身份冲突和人工取消不可自动重试。必须重开时先结算旧 attempt，再发新 fence |

保持三层独立判断：[现有 Profile 守护](../../packages/studio/docs/profile-recovery.md) 仅管兼容进程，原生进程由唯一宿主守护者管；宿主内用 [Passes](../../packages/superagent/src/app/passes.ts) 成功推进时间与总管积压判断项目活性；[工单 Watchdog](../../packages/superagent/src/app/watchdog.ts) 才负责单个任务的超时、诊断和升级。访问监控、HTTP 200 或节点在线都不算主循环成功。恢复时重新验证 Mandate、[唯一仓库 origin](../../packages/superagent/src/execution/application/repository-origin.ts)、当前配置、[远端归属](../../packages/superagent/src/app/remote-execution-authorization.ts) 与执行代次。

### 7.2 共享资源但不共享权限

每个项目单独传入路径、Git 与模型环境、权限、日志、技能目录、凭据引用和取消信号；禁止依靠切换 `process.cwd()` 或先改 `process.env` 再恢复。禁止按宿主全局 session 名分发工具或事件。共享缓存必须明确加入身份和配置版本，无法确认可共享时保持项目私有。相同 IM 账号的同一订阅范围若可能引起双接单，首版拒绝重叠，后续再做单次接收、显式分发。

共享宿主采用总并发上限与项目配额，按项目轮转，限制单次数据库批量、模型预算和日志缓冲。优先合并现有每项目两秒检查的唤醒，空闲时按最早到期工作调度，保留兜底巡检。运行中的来源订阅、待交付、待审查、远端心跳和定时任务不能因为没有人看页面就被卸载。首版不做自动休眠。当前 [Store](../../packages/superagent/src/app/store.ts) 使用同步 SQLite，共享进程要量测慢查询造成的事件循环阻塞；必要时只将重型工作放到受限线程或独立进程。不能互信的项目使用独立 OS 身份与宿主，工作区目录和同进程对象都不是强隔离。

## 8. 迁移与回滚：先新增，再逐个迁移

- **兼容登记**：为存量项目一次性分配 ID，保存到受锁的注册表，关联原身份和运行根；重复导入幂等，歧义或重复映射需人工确认。存量默认仍用 DSH，原 CLI、连接方式与面板继续工作。新建原生项目不需要 DSH 端口、模板、tmux 或 DSH 会话目录，登录、来源和工作区按项目实际需要组装。
- **预检**：逐项目给出“可以迁移 / 仍依赖 DSH / 等待结算”的具体理由。拒绝自动迁移仍依赖内置 Worker 的可恢复工单、在途会话、无法映射的工具/技能/来源、未验证默认模型、待确认外部效果和归属冲突。历史已关闭工单允许只读查看；可能因线程追问恢复的旧工单不能据此直接改路由。
- **切换**：明确选择维护窗口，保存原期望状态并暂停自动恢复，停止旧写者、确认锁释放和来源消费断开。记录版本、项目 ID 映射、连接身份和游标，做一致性数据库备份（含 WAL 中的已提交数据）、配置、会话及工件索引快照并验证可恢复。备份按原权限保管，不把凭据发给 UI。先在副本运行只读检查，禁止接收来源、调模型、派发、发消息或创建 PR。
- **提交与恢复**：在互斥锁下记录迁移阶段、原子切换注册映射和写者代次；新宿主先禁止外发，验证工单数、订阅、仓库、节点身份与恢复计划后才按原意图开放。中断时依据迁移日志选择唯一写者。来源能回补则从游标续拉并去重；无法回补的来源须有可靠缓冲或明确停机窗口内可能漏消息，否则暂缓迁移。
- **回滚**：开放外部效果前失败可停新宿主、恢复匹配版本的旧状态与映射。开放后已产生新事实时不能直接覆盖数据库：冻结写入，保留最新快照，先对账 IM、PR、节点回执和游标，支持逆迁移才回退，否则保持停派并前向修复。Studio 更新仍整包切换、切换前做快照；不单独发布或回滚插件，不要求同步升级独立 AgentHost。

## 9. 分阶段交付与验收门槛

以下是建议的实施顺序和目标，没有把未运行的容量测试当作结果。

| 阶段 | 实现范围 | 通过条件 |
| --- | --- | --- |
| P0 基线和契约 | 相同环境测 1、5、20 个项目；冻结兼容行为样本，定义客户端细粒度能力 | 区分空闲与固定工作负载，记录总进程、监听数、内存、CPU、WSL 调用、主循环延迟、面板延迟及出错率，保留复测方法 |
| P1 Studio 原生管理 | 项目 ID、DSH 客户端、监控总览与工单详情，随后接执行器、评估与预览 | 同项目 3 个标签页仅 1 份服务端采样；单项目超时不拖住总览。并发写同块有冲突提示、密钥不回写、新路由不改变旧订阅 |
| P2 隔离宿主依赖 | 原 DSH 路径先套总管、模型、来源与环境接口；显式传递上下文，驱动按能力提供 | 原 DSH 工单创建、追问、取消、恢复、审查结果与基线一致。A/B 交错运行与停止无环境串用；原生入口导入检查无 DSH |
| P3 无 DSH 最小闭环 | 同一 Linux/WSL 宿主两个新项目；先一类来源、一个总管模型、一个 hosted 智能体，显式任务、观察模式、人工审查和事件流 | 干净环境不装 DSH 即可接单、执行、追问、审查、交付与重启恢复；同名工作区、同号工单零串读。停止 A 不影响 B，两个项目新增管理 TCP 监听为 0 |
| P4 故障、容量与迁移 | 扩展本机、两种直连和 Hub；来源、自动接单与诊断逐项开放；存量试点 | 注入宿主崩溃、重复输入、过期 fence、断线、取消未确认、跨版本迁移失败；不得重复派单或静默改归属。通过快照恢复演练和下述容量门槛后才考虑默认模式 |

建议容量试验：固定机器、同一组仓库与模拟来源，预热 5 分钟后连续采样 15 分钟，各跑 3 轮；同口径统计整个进程树，Linux 优先 PSS、Windows 与 WSL 分别记账，分开统计 Worker 峰值。20 个空闲原生项目相对兼容基线，目标总内存降低至少 30%、空闲 CPU 不上升、无逐项目 Web 端口。固定负载下监控变更到浏览器 P95 小于 2 秒（原生流），单项目高负载时其他项目调度延迟 P95 不超同负载独跑的 2 倍。采用假时钟和模拟模型控制对比，不把模型响应时间算进调度。若未达标，先定位同步 SQL、轮询和跨环境调用，再决定是否按信任域分片或拆线程。

回归从现有 [生命周期测试](../../packages/studio/tests/profile-lifecycle/)、[监控](../../packages/superagent/tests/execution-monitor.spec.ts)、[远程生命周期](../../packages/superagent/tests/execution-remote-lifecycle.spec.ts)、[节点恢复](../../packages/superagent/tests/execution-agent-host-recovery.spec.ts)、[总管守护](../../packages/superagent/tests/master-session-watchdog.spec.ts) 和 [工单巡检](../../packages/superagent/tests/watchdog.spec.ts) 扩展。额外覆盖两个项目同时修改设置、订阅流断点缺失、跨项越权、退出 Studio 后 Hub 重连、来源游标回补、停机迁移中断以及旧版本只读打开保护。

**建议第一笔开发提交**只做 Studio 端以项目为键的只读概览与 DSH 客户端适配，复用现有项目列表，展示运行意图、实际状态、正在评估、执行负载、待人工处理、最后采样时间和失联原因。先用同一套数据跑通多个项目和异常状态，再开放设置写入。此时尚不承诺节省端口；真正验证资源收益的是 P3 的双项目无 DSH 闭环。暂不引入分布式调度平台、共享业务数据库、独立消息中间件或全量会话转换。
