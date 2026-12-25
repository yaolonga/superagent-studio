# SuperAgent Studio 产品与架构蓝图

> **现行方向** · 用一个 Studio 管理多个独立 DSH Profile。沿用 DeepSeek 的 SuperAgent 插件架构和项目页面，让一项工作从收到请求、授权、执行、跟进一直到验收和回告都有据可查。
>
> **读法** · 第 1–3 节记录方向和现状，第 4–6 节列出差距及目标行为，第 7–9 节供排期、验证和新需求评审使用。第 7 节区分 P0、P1 和 P2 已完成的本地验证与仍需实机验收的指标。

## 1. 这个产品解决谁的什么问题

面向在本机或自托管环境管理多个代码项目的个人维护者。维护者同时负责几套仓库、机器人身份、模型和执行机，日常最需要知道三件事。

- **现在谁需要我？** 打开工作台就能定位要补材料、要做决定、要验收或需要恢复的项目和工单，知道等待多久、下一步由谁处理。
- **这件事有没有按最新要求完成？** 从原始请求进入工单，看到授权范围、选择执行器的理由、最新补充是否被读取、逐项证据和实际送达情况。
- **多个项目能否放心一起跑？** 项目各自维护会话、任务和代码位置。复用同一执行机时能解释排队原因，停止一个项目时能核对其它项目仍在推进。

主线是让维护者用更少的人工追问，持续收到可核验的工作结果。工作台的首要价值是减少逐个打开项目、反复核实进度的次数。对请求者，入口和结果都在原来的仓库讨论或消息线程中。

### 与公开原型的关系

DeepSeek 公开的是面向单一 GitHub 仓库的 DSH bundle，支持 GitHub 和可选的飞书输入。它用主会话处理接单和分派，每张工单有自己的执行上下文，并向原对话回复。上游明确说明公开研究原型与内部版本、设计文章存在差异。本项目以公开原型的行为作为对照，设计文章里的探索按实际需求评估。[官方 README](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/README.md) · [官方领域模型](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/001-domain.md) · [官方授权模型](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/002-authorization.md)

| 设计问题 | 继承的基础 | Studio 这条产品线增加的价值 |
| --- | --- | --- |
| 谁来运行 | DSH 加载插件、提供会话、工具、模型、工作区和页面 | 统一创建与守护多个项目，管理共享资源和版本 |
| 哪件事该做 | 来源准入、线程订阅、评估、授权范围和工单 | 将不同渠道的项目策略配好，让维护者能追溯一次接单 |
| 谁去做 | 总管协调，Worker 在工单上下文中执行 | 可选内置、本机托管、远端托管执行，保留工单归属 |
| 怎样算交付 | 原线程答复，必要时提交 PR 或询问人 | 需求覆盖、报告版本、审查证据、回执与异常跟进 |

**宿主决策** · DSH 是长期复用的 Agent Harness。每个项目承担一个 Profile 的服务、端口和基础资源开销，换取现成的会话、工具、插件、面板和独立生命周期。独立运行时重构退出当前路线图。资源开销优先通过测量、按需加载页面、减少重复查询和限制并发来改善。[DSH 插件与 Profile](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md) · [上游执行设计](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/003-execution.md)

## 2. 组件各自负责什么

图中箭头表示运行时调用或通信。源码依赖和发布边界另见[仓库结构与包边界](repository-structure.md)。

~~~mermaid
flowchart TB
  Human[维护者] --> Studio[Studio 控制台与 API]
  Studio -->|创建、管理、汇总| A
  Studio -->|创建、管理、汇总| B[项目 B · 独立 DSH Profile]
  Studio -->|嵌入与导航| Panel
  Source[仓库与消息渠道] -->|事件与追问| Plugin
  subgraph PA[项目 A · 独立 DSH Profile]
    A[DSH 服务] -->|加载| Plugin[SuperAgent 插件]
    A --> Panel[DSH 主会话与插件面板]
    Plugin --> Core[Core · Engine 与工单规则]
    Plugin --> DB[(项目 SQLite 与执行记录)]
    Plugin --> Worker[内置 Worker 或本机托管执行器]
  end
  Plugin -->|按原渠道交付| Source
  Plugin <-->|项目通道| Hub[Studio 内的 Execution Hub]
  B <-->|独立项目通道| Hub
  Hub <-->|注册及中继| Host[共享 AgentHost 执行节点]
  Plugin <-->|可选直连| Host
  Host --> Providers[执行机上的 CLI 与 ACP 适配器]
~~~

| 归属 | 权威信息或职责 | 开发入口 |
| --- | --- | --- |
| Studio | 项目档案、期望运行状态、端口与配置同步、全局资源、跨项目视图和更新 | [项目服务](../../packages/studio/src/server/services/profile.ts) · [页面导航](../../packages/studio/src/web/app/navigation.ts) |
| DSH | Profile 的宿主进程、会话与持久化服务、工具、模型调用和 UI 扩展点 | [项目模板](../../packages/studio/templates/bin/new-project) · [宿主注入](../../packages/superagent/src/index.ts) |
| SuperAgent | 项目内接入来源、装配 Engine、维护策略和存储、驱动总管与执行器、审查和回告 | [运行入口](../../packages/superagent/src/app/runtime.ts) · [项目存储](../../packages/superagent/src/app/store.ts) |
| Core | 工单、授权、委派、订阅、输入、报告、回复的领域规则和状态变更 | [Engine](../../packages/core/src/engine.ts) · [领域模型](../../packages/core/src/model.ts) |
| Execution Hub | 节点与客户端身份、在线库存、项目数据通道、转发和在线管理指令 | [Hub 接入与恢复](../../packages/studio/docs/execution-hub.md) |
| AgentHost | 执行机上的 Provider 探测、进程与工作区、命令账本、事件、停止确认。插件也复用其执行库 | [AgentHost](../../packages/agent-host/README.md) · [远端协议](../../packages/superagent/docs/011-remote-agent-protocol.md) |
| Contracts | 跨包执行事件、远程通信、面板消息和配置的数据格式 | [契约包](../../packages/contracts/README.md) |

Core 与 Contracts 保持宿主无关，目的是让不同执行路径共用业务规则，便于单测和协议兼容。一个 Profile 内的 SuperAgent 对本项目负责。Studio 可以汇总任务并将操作送到对应项目，工单状态按该项目的应用服务与领域规则提交。

### 项目隔离与资源复用

- **项目**是用户管理和授权的单位。默认一个受管项目对应一个 DSH Profile，独立服务、端口、配置、状态目录、会话、来源游标和项目库。创建前检查仓库、clone 目录、端口、聊天范围等冲突。端口承担寻址，跨端归属用稳定身份核对。
- **工作区**是代码位置。一个项目可包含主 clone、工单 worktree 和远端检出。一个可写检出只允许一个已确认的活动写入者。Profile 提供进程与状态分隔，系统账号、文件访问权限及执行器沙箱决定实际访问范围。
- **共享资源**由 Studio 管理模型、身份、插件、技能、MCP 和模板，按项目显式引用或同步。同步要能解释目标项目、覆盖项和生效时机。身份可复用，接单策略和工单授权仍逐项目判定。
- **共享节点**按 `controllerId + profileId` 核对归属，再关联节点、执行尝试和 `fence`（执行代次标记）。允许多个项目复用一个节点。相同项目和节点保留一条有效路径，已有直连时优先沿用。Hub 注册、当前项目绑定、Provider 可用是三个独立事实。

## 3. 页面保留在哪里

| 维护者要做的事 | 页面归属 | 实施约定 |
| --- | --- | --- |
| 看全局待办、项目健康、跨项目监控 | Studio 工作台与项目列表 | 摘要标明项目、更新时间和采集状态，点击进入原项目详情 |
| 新建、启停、归档、查启动日志、管理共享资源 | Studio 项目概览、配置、环境与资源页 | Profile 服务停机时仍能诊断与操作档案 |
| 进入主会话、打开完整运行面板 | 复用 DSH 页面 | Studio 负责项目切换、导航和外观联动 |
| 查来源、线程、评估、工单、工作区、流转，处理审查与执行设置 | 复用 SuperAgent 插件面板 | 项目业务改在插件内，Studio 用深链打开具体对象 |
| 管理执行机上的 Provider 和环境 | AgentHost 本机管理页或已授权的管理预览 | 节点判定当前连接能执行的管理操作，项目设置维护项目接入与选路 |

`ProjectFrame` 使用 iframe 嵌入项目，按来源窗口与 origin 校验消息，保留少量最近访问的页面。新项目页优先扩展面板协议和路由映射。验收覆盖“全局待办 → 项目工单 → 返回待办”、刷新恢复定位、快速切换项目、目标停机和旧版面板能力不足时的明确提示。[嵌入实现](../../packages/studio/src/web/app/ProjectFrame.tsx) · [面板导航](../../packages/studio/src/web/app/panel-navigation.ts) · [工作区与界面性能记录](../acceptance/studio-workspaces-ui-performance.md)

## 4. 一张工单从请求到回告

以“按附件修复登录、补回归测试、把截图发回群里”为贯穿场景。执行中用户补充“还要覆盖空密码”，随后远端网络中断。维护者应能沿同一张工单回答下面的问题。

| 环节 | 当前机制 | 本场景的目标与核对依据 |
| --- | --- | --- |
| 收到什么 | Source 将仓库、飞书或钉钉事件归一为 Trigger，按 Thread 关联和去重 | 保留原消息引用及附件解析结果。重投相同事件只受理一次 |
| 是否已有归属 | Intake 按订阅扇出，符合条件的人工跟进直达原工单，其余按规则进入 Eval | “空密码”先到原 Worker。仅供参考的订阅提供上下文，超出授权范围的请求交回评估 |
| 能做什么 | 确定性准入检查与总管评估形成 Decision，受理时创建带 Mandate 的 Ticket | 能解释请求人、来源、策略版本、授权强度和范围。主动接单遵守 `off / observe / auto` 模式和启用规则 |
| 由谁执行 | 按规则、自然语言策略或默认目标选路，固化执行路由，再由 Assignment 委派 | 记录候选、排除理由、最终目标和回退原因。新默认值只影响新选路，原工单继续使用已绑定目标 |
| 如何跟进 | 一张 Ticket 可有多次 Assignment。执行尝试记录命令、事件和输入消费证据 | 区分收到、排队、投递、读到和处置。补充到达时暂扣可能过时的结果，接手后重新报告 |
| 如何恢复 | 托管执行保留原命令号、attempt、代次和事件序号 | 失联后先找原节点核对进程与账本，旧写入者停止情况不明时保留占用 |
| 如何验收 | Worker 报告、需求清单、报告版本和可配置审核门 | 登录修复、测试、截图及已接手的补充要求逐项核对。审查绑定当前报告和相应证据 |
| 是否送到 | 向绑定的 Channel 发送正文和产物，跟踪交付结果 | 正文成功、截图失败时展示部分送达，补发只针对缺失项。PR、报告、审查和回执分别留事实 |

实现入口见 [Intake](../../packages/core/src/intake.ts)、[Evals](../../packages/core/src/evals.ts)、[Tickets](../../packages/core/src/tickets.ts)、[Assignments](../../packages/core/src/assignments.ts)、[选路](../../packages/superagent/src/execution/application/route-policy.ts)和[验收与跟进规则](../../packages/superagent/docs/integrations/watchdog.md)。

### 五种容易混淆的结果

1. **评估接受**表示允许在指定范围开始工作。异步选路前固定评估批次，提交前再次核对批次、策略与有效期。
2. **已投递**表示消息已送往执行器。消费证据说明执行器已读到，后续还要记录接手、独立答复或交回评估等处置。
3. **Worker 报告 ready**表示提交了一版结果。缺少已登记要求的完成证据时应阻止就绪。自由文本中未登记的要求需对照原文复核。
4. **审查通过**只对应当时的报告、输入和证据。启用审核门时，主会话或人可以按权限处理。应将审查主体、结果和时间展示给维护者。
5. **交付完成**按请求的渠道和必需交付项核实。涉及 PR 时另行跟踪关联线程及合并状态。工单结束、人工停止、审核通过和外部送达各有独立条件。

## 5. 最需要修正的偏移和待补能力

下表中“现状”来自源码和专题文档。“目标”用于安排开发，性能与故障频率需要测量。

| 优先级与主题 | 现状与影响 | 目标与负责位置 |
| --- | --- | --- |
| P0 · 授权一致性 | Core 按原始接单依据和当前策略判定允许、待复核或已撤销。策略、来源配置变化和启动恢复时重查，暂停的委派须显式重试 | 插件复用判定，另查仓库、节点及运行代次。允许原执行者取消，禁止过期执行者继续派工。[领域判定](../../packages/core/src/authorization.ts) · [远端命令](../../packages/superagent/src/app/remote-execution-authorization.ts) · [交付守卫](../../packages/superagent/src/app/delivery/authorization.ts) |
| P0 · 必需附件 | 飞书、钉钉和 Studio 的可识别附件逐项记录准备结果。必需项失败阻塞该次输入，可选项缺失写入提示。工单详情分开展示输入材料和输出回执 | 内置与托管 Worker 共用[输入准备](../../packages/superagent/src/execution/application/attachments.ts)。[来源下载](../../packages/superagent/src/sources/inbound-media.ts)负责限次重试；[工单详情](../../packages/superagent/src/app/views/tickets.ts)按报告版本和正文关联产物 |
| P0 · 工单写入 | 工作区分支绑定改由 Engine 在事务内读取最新工单、核验当前委派和运行身份。交付服务不再用旧快照覆盖整张工单 | [工作区身份](../../packages/superagent/src/execution/application/workspace-identity.ts)提供当前代次、围栏和目录校验；[Engine](../../packages/core/src/engine.ts)只合入允许的绑定；[交付服务](../../packages/superagent/src/app/delivery/service.ts)复核最新事实 |
| P1 · 长任务追问 | 订阅消息直达原工单。工单页按消息展示收到、待投递原因、送达、读取轮次和处置，旧记录缺证据时明确标注 | 内置 DSH 支持 steer；托管执行器仍按实际能力在轮次间接收补充。送达不代表已读，已读不代表已采纳。[输入展示](../../packages/superagent/src/client/ticket.tsx) · [托管驱动](../../packages/superagent/src/execution/application/hosted-driver.ts) |
| P1 · 总管与审查 | 默认沿用原验收策略。可开启 `manualReviewOnly`，由工单面板验收；主会话负责派工和通过后的回告，Worker 只能提交报告 | 宿主绑定审查入口，Core 在提交时复核权限与报告版本。远端 PR、已发布产物按需复核证据。入口标识不代表实名身份，也没有额外启动审查模型。[主会话工具](../../packages/superagent/src/app/tools/main.ts) · [审查证据](../../packages/superagent/src/app/review-evidence.ts) |
| P1 · 批量选路 | 同一主会话的派单与评估工具共享 4 个选路名额。独立任务可先完成，关联同一触发、线程或目标工单的决策保序，返回值按输入顺序对应 | 每项独立复核和提交。派工记录分开显示工具排队时间、选路时间及其中的模型耗时。[队列](../../packages/superagent/src/app/tools/route-queue.ts) · [路由策略](../../packages/superagent/src/execution/application/route-policy.ts) |
| P1 · 节点容量 | 独立 AgentHost 按节点账本统一受理两种直连和 Hub 的启动与下一轮输入。Studio 和项目页面展示心跳负载，旧节点缺上限时不推算空位 | 项目 `WorkerSlots` 与节点上限分别生效。满载时保留原命令排队，上一轮未结束或回执不明时继续保护工作区。[节点账本](../../packages/agent-host/src/ledger.ts) · [控制面等待](../../packages/superagent/src/execution/application/hosted/capacity.ts) |
| P2 · 历史增长 | 恢复时按当前委派和未读输入筛选本地事件；对用到的执行尝试按序号增量建索引。远端事件仍走重连回放 | 首次扫描只涉及目标尝试，索引丢失可重建。长线程工单本身、决策及会话详情的增长仍需测量。[托管恢复](../../packages/superagent/src/execution/application/hosted/recovery.ts) · [执行器对齐清单](../../packages/superagent/docs/010-executor-parity-checklist.md) |
| P2 · 总览采集 | 一次总览共用一次面板日志扫描，健康状态仍向各项目实时查询。旧凭据被拒绝后下次刷新重新发现 | 记录冷读、热读和请求数。模拟项目不能替代真实 DSH 进程及 WSL 开销。[基准与验收](../acceptance/runtime-recovery-performance.md) |

### 授权判定与操作边界

| 触发条件 | 原工单与后续动作 | 应留记录 |
| --- | --- | --- |
| 正常跟进，当前策略仍允许原范围 | 交给原 Worker，继续复用原授权、订阅和路由 | 原 Mandate、当次策略版本、已读输入与归属 |
| 新要求扩大范围 | 独立诉求交回 Eval，受理后新建授权。相关旧工作按原范围推进 | 原因、关联触发和新旧工单关系 |
| 策略变更后授权无法确认 | 暂停受影响的执行或外发，提示谁能重授权。对已发出的操作先核实回执 | 受影响动作、判定理由、旧授权与现策略 |
| 明确撤销或人工停止 | 立即阻止新动作，向原执行尝试发取消指令，待确认停止后释放工作区 | 撤销人、取消回执、占用状态和终止原因 |
| 旧工单恢复、失败重试或重连 | 按当前策略、仓库归属、原委派、节点身份和代次复核，先确认在途效果 | 允许、等待重授权或已撤销的决定与原因 |

策略版本变化触发复核，能看见一条消息与能据此做新工作分别判断。旧工单缺少来源或范围时，只从与原请求人匹配的起始 Trigger 补证，不能借用新的追问。受影响的委派保留在工单历史中；恢复权限后由维护者重试。人工停单后需重新接单。已经发出的操作仍须对账，取消请求本身不能证明远端进程已停止。

### 验收分工与证据

- **Worker** 将明确的验收条件和新接手的要求登记到清单，按修订号更新状态，提供测试结果、提交、截图或文本依据。对未登记的自由文本要求，建议在审查时逐条对照原始输入。
- **Reviewer** 用当前报告版本核对范围与独立证据。纯文本看结论和依据，代码任务核对仓库、分支、提交、差异与检查，产物核对内容和可取性。本机与远端按交付类型采用一致要求。证据变化时重新审查。
- **维护者** 处理范围变化、授权冲突和显式要求人工确认的验收。工作台说明“为什么需要我、有哪些证据、做决定会发生什么”。

## 6. 长期运行与恢复

| 症状 | 谁判断 | 处理规则 |
| --- | --- | --- |
| Profile 进程消失 | Studio 服务守护 | 依据期望状态、停止标记、进程与端口核对后有限恢复。人工停止优先 |
| 进程存在但调度停滞 | Studio 读取插件 `lastPassAt` | 保留现场并提示。恢复按同一进程连续两次新鲜、递增的成功调度确认 |
| 某张工单无进展 | 插件 Watchdog | 检查评估、输入、报告、覆盖清单、审查、提问和发件箱。记录异常，分级提醒总管。语义诊断作为建议 |
| 节点启动超时、掉线或取消未确认 | 执行驱动与 AgentHost | 结果未知时保留占用，按原 `commandId` 和事件序号对账。确认 `terminal` 与 `confirmed-stopped` 后才允许替换写入者 |
| Studio 服务退出或 Hub 中断 | Studio 与各 Profile 分别核对 | Studio 巡检和 Hub 中继随服务退出而中断。项目按实际进程状态判断。恢复连接后重核绑定和在途工作 |
| 一个项目采集超时 | Studio 聚合视图 | 目标是其它项目照常展示，注明缺失范围、最近采集时间和失败原因，保留进入项目诊断的入口 |

服务监控、工单巡检、远端执行分别维护各自的事实。Watchdog 可以提醒总管，重试、审批、对外回复仍需遵守原操作权限。详见 [Profile 恢复](../../packages/studio/docs/profile-recovery.md)、[工单巡检](../../packages/superagent/docs/integrations/watchdog.md)和[Hub 断线处理](../../packages/studio/docs/execution-hub.md)。

**交付与更新** · Studio 和匹配的 `dsh-superagent` 运行包作为一个发布单元准备、校验、切换与回滚。AgentHost 独立发布。升级前核对运行意图，按现行流程由用户停止相关 Profile，保存兼容快照。升级验证应覆盖旧项目、旧会话、旧工单、面板握手和不同版本执行节点。若已经产生新的外部结果，恢复前先对账。[版本规则](../versioning.md) · [发版指南](../releasing.md)

## 7. 接下来按什么顺序做

| 阶段 | 交付给维护者的结果 | 进入下一阶段的验收条件 |
| --- | --- | --- |
| P0 · 正确完成一张工单 | 解释每个关键操作依据哪次授权，哪些材料缺失，哪一项已交付。同步收口工单写入 | 同一输入重放只受理一次。必需附件缺失可见且阻塞。策略撤销后停止新增动作。分支绑定与追问交错时两项记录都保留 |
| P1 · 多个项目一起工作 | 待办能直达处置位置，跟进状态真实，审查主体可辨，选路与排队可解释，共享节点有容量约束 | 慢选路时其它线程能推进。两个项目争用最后一个名额时只有一个启动，另一个后续可获得名额。断线与重连无重复写入，旧报告无法覆盖新要求 |
| P2 · 长期运行与升级 | 数量增长后仍能定位慢在哪一步，存量项目可验证恢复 | 记录同机多项目资源、调度和恢复基线。增量与全量回放的业务结果一致。升级失败可恢复匹配运行包与可读数据 |

### 首轮 P0 实现与验收记录

| 验收场景 | 本地回归检查 | 测试入口 |
| --- | --- | --- |
| 授权在执行期间变化 | 关闭来源、改绑项目、移除请求人或停用规则后，受影响的工作不能继续使用旧授权。过期尝试不能再启动或追加输入 | [领域](../../packages/core/tests/core-engine.spec.ts) · [策略](../../packages/superagent/tests/policy.spec.ts) · [远端授权](../../packages/superagent/tests/execution-runtime-remote-authorization.spec.ts) |
| 附件只拿到一部分 | 瞬态错误最多尝试三次，缺标识、超限、无权限等明确失败直接提示。必需附件失败保留待处理输入；补齐后重试。Studio 交接审批绑定原始用户消息和附件摘要，附件被替换则重新审批 | [入站附件](../../packages/superagent/tests/inbound-media.spec.ts) · [审批](../../packages/studio/tests/assistant.test.ts) · [交接落盘](../../packages/superagent/tests/studio-source.spec.ts) |
| 绑定工作区时并发追问、换委派或停止 | 重复绑定同一身份幂等，冲突或已过期的绑定被拒绝；并发输入、清单及停止记录不被旧快照覆盖 | [工作区](../../packages/superagent/tests/execution-workspace-identity.spec.ts) · [托管恢复](../../packages/superagent/tests/execution-hosted-resilience.spec.ts) · [仓库交付](../../packages/superagent/tests/repo-delivery.spec.ts) |
| 正文先成功、附件迟到或 Studio 重连 | 结构化产物逐项确认。会话、通知和回执持久化后才推进游标。重复、旧请求、其他报告的产物不能凑齐本轮结果。损坏的队列保留原文件，修复后续传 | [发件箱](../../packages/superagent/tests/outbox.spec.ts) · [工单面板](../../packages/superagent/tests/panel-ticket-review.spec.tsx) · [断线重放](../../packages/studio/tests/studio-stream-recovery.test.ts) |

**回执读法**：项目端的 Studio “已入队”只表示事件已保存。Studio 按交接单、请求、工单、报告版本及正文核对清单；空清单表示纯文本，缺少清单的旧事件只展示。收到全部产物引用后才显示“Studio 已收齐结果”。下载文件仍需对应项目可用。全局助手向 IM 转发的是文本通知，跳过、失败和渠道确认分开记录。发送中断后可能重试，外部渠道的实际收件情况需另行核对。飞书、钉钉旧 Markdown 附件与正文共用回执，部分发送失败时整条待核对，避免自动重复发送正文。

**验证边界**：以上为 Windows 本地领域、存储、模拟渠道和页面组件测试。真实 IM 群收件、远端节点掉线重连和多项目并发仍需环境联调。Studio 附件交接的数量与大小见[共享契约](../../packages/contracts/src/studio-handoff.ts)，不支持的格式会在受理前提示。

**升级与回退**：新增字段可选，附件状态使用项目 KV，旧工单无需批量改写。升级前暂停写入，保存项目 SQLite 一致性快照、`studio-attachments/`、`studio-events.json`，以及 Studio 助手会话、交接单、通知队列和游标的同批快照。回退时一并恢复匹配的 Studio、内置运行包和数据。外发过的消息、PR 和远端执行须先对账；旧运行包不具备新增的授权和附件检查，不要带着待复核委派直接恢复执行。

### P1 实现与验收记录

| 操作 | 应看到的结果 | 本地回归入口 |
| --- | --- | --- |
| 在执行中的订阅线程补充要求，随后断开再连接原节点 | 原工单保留补充要求，能区分等待下一轮、节点满载、断线、暂停、授权和材料问题。展开「输入记录」可查看有证据的投递、读取及处置时间，读取标记可查看对应轮次。历史缺失不补造事实 | [工单面板](../../packages/superagent/tests/panel-ticket-review.spec.tsx) · [托管执行](../../packages/superagent/tests/execution-hosted-resilience.spec.ts) |
| 在项目执行器的「运行保护与 CI」开启「仅限人工验收」 | 自动开启「交付前验收」。主会话可以接单，不能关闭人工限制、通过或打回报告。可操作的待审报告进入 Studio 待办，点开定位原项目工单。新追问暂扣旧报告；通过后通知主会话继续回告，打回必须写明原因。历史补审不重复回告 | [审查权限和证据](../../packages/superagent/tests/review-evidence.spec.ts) · [追问与审查](../../packages/superagent/tests/review-gate.spec.ts) · [待办定位](../../packages/studio/tests/workbench/activity.test.ts) |
| 同批提交慢模型选路、独立规则匹配和同线程操作 | 独立任务无需等最慢项就能派工；同线程、同目标工单依赖不越序。每批 1–20 项，评估工具保留单项调用。工具排队从进入选路队列开始计时，模型时间已包含在选路时间中，不重复相加 | [并发与顺序](../../packages/superagent/tests/route-batch.spec.ts) · [派工记录](../../packages/superagent/tests/execution-routing.spec.ts) |
| 在 AgentHost「运行与连接」把共享并发上限设为 1，重启该节点后用两个项目同时派工 | 仅一个任务获准启动。满载的项目保留原命令、让出项目名额；取消未获准启动的任务无需等远端进程。已接单的任务断线不释放名额，确认空闲或停止后其他项目可继续 | [配置说明](../../packages/agent-host/README.md) · [节点多通道争用](../../packages/agent-host/tests/execution-node-capacity.spec.ts) · [Hub 负载](../../packages/studio/tests/execution-hub.test.ts) |

**运行边界**：默认关闭「仅限人工验收」。关闭它不会连带关闭「交付前验收」。验收历史记录入口、报告版本和核验过的证据指纹（若有）；未注明入口的旧记录显示未知。输入读取依据当前执行器的消费证据或既有轮次完成判定，不能据此推断模型理解了需求，也不保证每个 CLI 都能在轮中插话。

**排队与恢复**：独立节点未设置 `maxConcurrentAttempts` 时默认 4。准备工作区、正在执行、未确认停止均占位。`NODE_CAPACITY_EXHAUSTED` 表示没有新名额；`ATTEMPT_BUSY` 表示上一轮尚未确认结束，仍需保护原工作区。明确拒绝时按原编号错峰重试，初期每次等待约 3–6 秒，一分钟后约 10–20 秒，不保证跨项目严格先来先服务。回执丢失时按未确认处理，不能据后续满载回执认定旧进程已停。心跳仅用于展示和选路参考，以节点实际受理为准。验证使用本地临时数据库、模拟执行器和回环连接，真实多机吞吐、长时间公平性和真实渠道送达仍需环境验收。

**升级与回退**：先暂停新增派工，核对在途命令、工作区写入者和交付回执。除 P0 快照外，保存 AgentHost 配置、节点状态目录及账本的一致性快照。先更新各控制端的 Studio 和随包运行时，确认项目已加载新运行时，再独立更新共享 AgentHost；旧控制端可能把满载当成执行失败。回退前再次对账，避免重放已执行的命令；恢复与旧版本匹配的配置和数据，特别是旧版严格配置校验可能不接受的新字段。人工验收仍有待办或停止未确认时，不要用旧版本直接恢复派工。

### P2 首轮实现与验收记录

[工单恢复、多项目总览与调度基准](../acceptance/runtime-recovery-performance.md)记录了 1、5、20 个隔离项目的全量对照、首次恢复和新增事件回放，以及总览读写次数和派单并发。恢复的扫描位置与业务已读状态分开：只有 Engine 能把原始消费证据记入工单。索引只保存序号和类型，丢失可重建，旧版本按原格式追加后仍可补读。

已在临时数据库和模拟运行包上分开验证索引故障、更新失败回退及迁移失败回滚。真实 DSH 进程资源、跨机网络和升级前的整套数据快照恢复仍需实机验收。运行包回滚不等于项目数据库回滚，仍按上文的快照要求操作。

### P2 第二轮：历史读取与长期运行

[长会话、工作区分页与巡检基准](../acceptance/runtime-history-performance.md)覆盖 50 万条事件的单次执行、3,000 个工作区、历史工单翻页和跨天消息统计。会话的派生位置只在节点内存里保留，历史消息统计使用可重建的项目库索引；二者都不能代替授权、消息已读或交付事实。后台项目监控暂停请求，主会话告警随实际恢复状态解除。

下一步优先在隔离环境验证真实进程树的内存与 CPU、网络重连、长时间切换项目和更新回退。首次打开超长会话仍需分批扫完对应尝试，工作区分类仍随工作区数量增长，不把本地热读时间当作端到端时延。

## 8. 如何验证产品在变好

### 每轮回归的代表场景

| 场景 | 真实通过条件 | 可复用的测试入口 |
| --- | --- | --- |
| A、B 项目有相同工单号，切换和返回详情 | 正文、操作、日志和回复都归属正确。停止 A 时 B 继续推进 | [Studio 工作台](../../packages/studio/tests/workbench/) · [生命周期](../../packages/studio/tests/profile-lifecycle/) |
| 同线程追问与新需求、规则变更同时发生 | 追问只按原范围处置，扩展范围重新评估，迟到决策无法重复开单 | [领域测试](../../packages/core/tests/core-engine.spec.ts) · [跟进](../../packages/superagent/tests/followups.spec.ts) · [选路](../../packages/superagent/tests/execution-routing.spec.ts) |
| 长任务中改需求，旧结果已排队 | 更新前的结果暂扣。下一轮失败时消息仍待处理，Worker 处理后出现新证据 | [托管执行](../../packages/superagent/tests/execution-hosted-codex.spec.ts) · [审核门](../../packages/superagent/tests/review-gate.spec.ts) |
| PR 最新提交变化或附件部分失败 | 旧批准失效或触发复核，正文与各附件可独立确认 | [审查证据](../../packages/superagent/tests/review-evidence.spec.ts) · [交付](../../packages/superagent/tests/delivery.spec.ts) |
| 启动回执丢失，节点中断并重连 | 复用原命令核对，只有一个活动写入者，停止可证明，事件连续 | [远端生命周期](../../packages/superagent/tests/execution-remote-lifecycle.spec.ts) · [节点恢复](../../packages/superagent/tests/execution-agent-host-recovery.spec.ts) |
| 主循环停止推进与单工单卡住 | 告警能定位到对应层，人工停止后保持停止，重复巡检抑制同级提醒 | [总管守护](../../packages/superagent/tests/master-session-watchdog.spec.ts) · [工单巡检](../../packages/superagent/tests/watchdog.spec.ts) |

这些入口用于扩展回归。涉及真实外部渠道、不同操作系统、CLI 或共享节点的结果，按验证环境另行记录。

### 建议记录的指标

| 问题 | 统计口径 | 怎么使用 |
| --- | --- | --- |
| 结果能否放心使用 | 按受理批次统计满足最新要求、通过所需审查且必需项送达的工单数，除以该批可交付工单数。单列人工撤销、仍进行中和超期项 | 按来源和执行器定位缺材料、缺证据或缺回执的环节 |
| 人花了多少精力 | 每百张受理工单中人工纠错、重复催办和故障恢复的次数，单列必要的人工决策 | 先人工抽样复盘，避免通过隐藏必要确认来降低数字 |
| 追问何时真正生效 | 从收到输入到出现消费证据、再到 Worker 处置的 P50/P95，单列仍在等待的数量与最长等待 | 分开看内置、本机托管、远端托管和网络失联 |
| 调度是否被拖慢 | 评估排队、选路、节点等位、启动确认逐段计时，模型调用单列 | 对照独立线程和同线程，判断是否需要并发优化 |
| 项目增长的成本 | 固定机器、仓库样本和模拟负载，分别运行 1、5、20 个 Profile，记录空闲及负载下进程树内存、CPU、监听数、总览延迟和恢复时长 | 区分 Windows、WSL 和执行机开销，固定事件量再比较版本 |

首轮先建立基线。回归套件对跨项目误投、重复写入、撤销后新增外发、缺必需证据仍通过的容忍数为零。性能目标根据实际基线制定。

## 9. 新需求放在哪里

- 涉及所有项目的发现、配置、汇总和运维，进入 Studio。涉及单张工单的行为，先定位插件和 Core 的规则。
- 涉及会话与工具的通用能力，先查 DSH 扩展点。涉及项目详情和设置，先查现有插件面板。只有跨边界的数据形状进入 Contracts。
- 涉及节点连接和中继，进入 Execution Hub。涉及执行能力、进程、容量和停止证明，进入 AgentHost 或对应驱动。
- 排期前给出一条维护者或请求者遇到的场景，指出权威状态由谁写入、失败后怎样恢复、怎样验证结果。优先解决会误接、误做、漏做、误报完成或需要反复催办的问题。

当前产品范围为单用户自托管的多项目协作。多租户运营、跨项目统一业务库、整套重写项目面板和多项目合并到同一 DSH 进程均在本轮规划之外。若测量表明现有架构遇到持续瓶颈，先记录具体受影响的场景、数据和兼容成本，再单独评审架构决策。
