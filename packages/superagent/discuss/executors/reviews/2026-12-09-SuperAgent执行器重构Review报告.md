# SuperAgent 执行器重构 Review 报告

## 1. 结论与审查基线

本次重构方向正确：保留 DSH 控制面，通过 `ExecutionService → ExecutionDriver` 分离 Worker 执行路径，并为外部智能体建立 `HostedAgentDriver → ExecutionGateway → AgentHost → AgentAdapter`。不建议推倒重做。

当前主要缺口在执行所有权和消息事实的闭环，而非接口名称或类型数量。建议先修复取消、重启恢复、输入消费证据和控制调用幂等，再将当前 Codex 实现收敛为通用 Hosted 路径，最后接入第三个执行器或远程节点。

**审查意见：外部执行路径尚不宜按“生命周期与 DSH 全部等价、扩展只需新增 Adapter”验收。内置 DSH 的抽取方向可以保留。**

| 项目 | 基线 |
| --- | --- |
| 审查日期 | 2026-12-09，Asia/Shanghai |
| 唯一主要仓库 | `H:\projects\AI\dsh-superagent-prototype-verify` |
| 当前分支 | `feat/execution-driver-phase1` |
| 首轮审查 HEAD | `44d58d8` |
| 报告复核 HEAD | `b97a9834286c897202c791f8a5ba1aa7c3baf602` |
| 主要变更范围 | `c4b3e18..b97a983`，执行器抽取、本机 Codex、控制工具桥、执行记录与相关适配 |
| 最新修复 | `b97a983` 已补充回合结束后的 POSIX 进程组清理；本报告按该版本复核 |
| 现有未提交内容 | `package.json` 修改与 `.spec-workflow/` 未跟踪目录，均保留 |
| 本次操作 | 阅读代码、运行只读验证、编写本报告；不修改业务代码，不启动真实 Agent，不提交或合并 |

严重程度约定：P1 为应优先修复的正确性或执行权问题；P2 为扩展、诊断和工程维护问题。当前证据不足以认定存在无条件、普遍阻断系统的 P0，因此不沿用上一轮口头反馈中的 P0 标记。

报告中的“已确认”表示可由源码控制流直接推导，未必已用运行时测试复现；“待验证”必须补充场景验证，不能直接宣称已经发生数据损坏或越权。

## 2. 理论依据与使用限度

参考来源：

- [阿里 AI Agent Handbook：DeepSeek SuperAgent](https://aliyun.github.io/ai-agent-handbook/cases/personal-agent/deepseek-superagent.html)。本次审查已读取，使用其 Router/Worker、Thread 订阅、Ticket/Mandate、长期运行与传统系统工程等论述作为评估框架。
- [用户提供的官方文章入口](https://zhuanlan.zhihu.com/p/2099987320443237060)。首次访问返回 403，不能把未读到的正文作为具体结论的证据。
- 仓库既定方案：[执行器通用抽象与三路径架构设计](../执行器通用抽象与三路径架构设计.md)，特别是输入证据、执行所有权、恢复和同 Ticket 会话连续性规则。

本报告不新增 Codex CLI、SDK 或 ACP 的版本能力声明；涉及这些组件的事实以当前适配器代码为依据。外部产品接口兼容性仍需独立的版本验证。

| 理论原则 | 工程上应保持的事实 | 本次重构评价 |
| --- | --- | --- |
| Router/Worker 分离 | 控制面决定任务、授权、协调；执行面报告执行事实 | 分层方向正确，通用驱动仍含 Codex 专属知识 |
| Ticket 稳定、Session 可替换 | 任务与授权不能依赖进程或外部 thread 存活 | 已有 Run/Attempt 账本，恢复与停止确认仍不完整 |
| Thread 订阅直达 Worker | 后续输入有持久队列；排队、投递、消费分开记录 | next-turn 队列存在，read 证据被升级 |
| Mandate 是授权事实 | 恢复前依据当前策略、仓库与目标重新核验 | 已有仓库和运行归属校验，恢复授权链仍需专门验收 |
| 长期 Agent 回到系统工程 | 幂等、持久意图、事件回放、fencing 和未知状态 | 类型与表结构已有，部分运行语义尚未兑现 |
| 外部内容是数据 | 自由文本不能直接批准任务或授权副作用 | exit 0 未直接变为 ready，这一边界应继续保留 |

## 3. 已做对的设计

1. 保留 `core.Executor` 最小领域端口，应用层使用更完整的 `ExecutionDriver`，没有把外部 SDK 引入领域模型。
2. `EmbeddedDshDriver` 包装原 DSH 生命周期，有利于先保持既有行为，再逐步迁移内部实现。
3. `AgentHost.servicesFor` 从宿主绑定的 AttemptRef 重建调用身份，没有信任 Agent 在参数中自报的 Ticket 身份。
4. `ControlToolService` 在调用前后检查运行归属、fence、仓库与 deadline，并将撤销信号加入执行过程。下面的幂等问题不否定这部分基础。
5. 外部线程 ID 与 Ticket/Assignment/Run/Attempt 分开建模；CLI 一进程一轮，没有被错误等同于一 Ticket。
6. 使用明确 thread UUID 续轮，正常进程退出只形成候选结果或 waiting，不直接绕过报告、审查与交付规则。
7. `b97a983` 主动处理回合结束后遗留的进程组，说明实现已开始关注后台工作所有权，而非只关注父进程。

## 4. 需优先整改的问题

### R01 · P1 · 取消意图没有形成持久执行与停止确认闭环

**状态：已确认控制流缺口；真实遗留进程需场景复现。**

证据：[hosted-driver.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/application/hosted-driver.ts:282)，重点为 286—308 行；`cancelWorkers` 同文件 359 行起。

`stop` 在 afterCommit 回调中先中止 watcher、删除 runningTickets、释放槽位，然后忽略 cancel 派发异常。这里要区分两件事：领域的停止决定已经入库，但将决定落实到外部进程的取消命令，并没有通过可重放 effect 保证最终执行。`cancelWorkers` 会等待 dispatch 返回，但同样先释放运行统计，且没有以 ownedWork 确认为释放条件。

**触发场景：** 事务提交后进程崩溃，或 gateway 派发失败，或适配器返回终态但 ownedWork 为 unknown。此时宿主可能允许后续运行进入原工作区，而旧进程仍有文件写权限。

**影响：** fence 可以拒绝旧工具回调，无法阻止旧 shell、构建进程或 Git 命令改文件。进程终态、Ticket 终态和停止所有派生工作是三个不同事实。

**建议：** 将取消落实为持久 effect，使用稳定 commandId；先撤销工具，维持 stopping/unknown 的工作区占用，再根据 ownedWork 确认停止。超时需显式进入隔离或人工处理状态，不能吞掉异常。

**验收：** 在提交后、派发前故障注入并重启，取消仍会重放；取消失败时不能将同目录交给新运行；重复取消不增加副作用。

### R02 · P1 · 无本机句柄的重启恢复把未知旧进程直接转为可续跑

**状态：已确认。**

证据：[host.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/agent-host/host.ts:315) 315—318 行；[hosted-driver.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/application/hosted-driver.ts:337) 337—345 行。

新 AgentHost 没有旧 session 句柄时，持久状态为 starting/running/idle 的记录会被推断为 native-resumable 或 needs-context-rebuild，同时 ownedWork 被设为 unknown。驱动随后调用 assignmentInterrupted/start，却没有先确认旧执行者停止。

领域的 assignmentInterrupted 在需要时会结束旧 Assignment 并触发 stop，因此不能简单描述为“完全没有取消调用”。真正的缺口是：该 stop 仍是 R01 的异步路径；新 Host 又没有旧句柄，handleCancel 找不到 session 会直接返回，无法终止重启前遗留的外部进程。

**建议：** 持久化可核验的进程所有权证据与宿主 incarnation，避免仅凭 PID 误杀复用后的无关进程；无法证明旧 writer 已停时返回 orphaned/unknown 并阻止接管。原生会话可续跑只说明上下文可用，不说明旧执行权已释放。

**验收：** 强制结束宿主而保留其子进程，再启动宿主；同一 workspace 不得出现两个 writer。恢复应检查当前 Mandate、唯一仓库 origin、目标和配置，并记录检查结果。

### R03 · P1 · 轮次观察被升级成逐条消息已读

**状态：已确认，与既定设计直接冲突。**

证据：[adapter.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/providers/codex/adapter.ts:306) 在 turn.started 时生成整轮 turn-observed；[hosted-driver.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/application/hosted-driver.ts:773) 773—785 行将其映射为 inputsRead。既定设计第 138、189 行明确要求不升级低等级消费证据。

**触发场景：** CLI 已发出 turn.started，随后发生认证、网络、模型或上下文构建失败。宿主仍可能把本轮所有输入标为 read。

**影响：** readAt 参与消息退回评估、未读输入重排及已完成 Thread 的 Ticket 收敛；它不是单纯的界面标记。测试中断言这种转换，不能证明转换符合契约。

**建议：** 独立保留 queued/delivered/turn-observed/consumed。只有能证明该执行器已把输入纳入模型请求的证据，才映射领域 read；provider-accepted 也不能仅因名称更高级而自动算 read。缺少原生证据时需设计明确的宿主确认机制或降级语义，避免消息永久未读，也避免虚构已读。

**验收：** turn.started 后立即失败不会丢掉未消费的人类输入；重启回放保持同样规则；重复证据不会重复改变领域状态。

### R04 · P1 · 控制调用的 pending 去重没有阻止重复执行

**状态：已确认；比“随机 callId”更直接的幂等缺陷。**

证据：[ledger.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/application/ledger.ts:383) 383—397 行；[tool-service.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/agent-host/tool-service.ts:112) 112—116、164 行。

同 callId 第一次进入 pending 后，第二次 beginControlCall 也返回空对象；invoke 仅对 settled/revoked 返回，因此两个并发请求都可以进入 selected.execute。结果提交阶段的冲突检测不能撤销已经重复执行的外部副作用。

此外，begin 只按 callId 读取，不校验既有记录的 Attempt/fence、工具名及参数摘要；同 ID 不同请求可能获得旧结果，或先重复执行再在 complete 阶段被拒绝。

**建议：** begin 明确返回 acquired/in-flight/settled/conflict，绑定宿主身份和规范化请求摘要；只有 acquired 可执行。相同请求等待原调用结果或返回处理中；不同请求在执行前拒绝。崩溃遗留 pending 按 unknown 对账，不能盲目再执行。

**验收：** 并发发送 20 个同身份、同 callId 请求，副作用计数为 1；不同参数、工具或 Attempt 的同 ID 请求在 handler 执行前被拒绝。

### R05 · P1 · 最新清理修复仍把 unknown 覆盖为 confirmed-stopped

**状态：已确认；已考虑 b97a983。**

证据：[adapter.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/providers/codex/adapter.ts:361) 361—369 行。

进程退出回调调用 `await proc.terminate(500)` 后丢弃其返回值，随后无条件设置 ownedWork=confirmed-stopped、state=idle。ManagedProcess.terminate 的契约允许返回 unknown，因此适配器会将无法确认的清理结果上报为已停止。

Windows 还存在独立证据缺口：[process-tree.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/agent-host/process-tree.ts:105) 的 closed 路径在 Windows 直接确认停止；活动路径中父进程退出也可提前返回，未必执行 taskkill /T。父进程退出不代表独立子进程退出。POSIX 进程组清理已有改善，但自行脱离进程组的程序也不在其保证范围内。

**建议：** 忠实保留 terminate 的 ownedWork 结果；unknown 时禁止续轮或重用工作区。Windows 应选定可证明的进程树所有权机制，例如受支持的 Job Object 封装，或明确受限实现和降级行为；提示词禁止后台服务只能辅助，不能代替宿主约束。

**验收：** 模拟 terminate 返回 unknown，状态不能变为 confirmed-stopped；记录独立子进程 PID 并验证实际退出，不能只断言 observation.state=terminal。

### R06 · P1 · 启动失败终态被监视器当成 waiting

**状态：已确认。**

证据：[host.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/agent-host/host.ts:201) 的 ADAPTER_UNAVAILABLE，以及 238—242 行 START_FAILED；[hosted-driver.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/application/hosted-driver.ts:811) 811—842 行。

AgentHost 的启动错误通过 attempt.terminal携带 exit.kind=failure 和 error。watcher 对该事件仅设置 finished=true，没有提取错误；failedMsg 只来自 turn.ended。因此适配器缺失、open 失败等没有 turn.ended 的场景会落为 waiting，丢失应呈现的失败原因。

**建议：** 明确映射终态 exit 的 success/failure/cancelled，以及 ownedWork；保留错误 code/phase/retryable。CommandReceipt 的持久接纳不能代表启动成功。

**验收：** 分别模拟 runtime 缺失和 adapter.open 抛错，Ticket 展示失败原因；取消不得被误报为模型失败，waiting 只用于已结束但等待后续输入或报告的合适场景。

## 5. 扩展与可靠性改进

### R07 · P2 · 通用驱动仍依赖 Codex，能力声明没有形成协商

**状态：已确认的架构缺口。**

证据：[hosted-driver.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/application/hosted-driver.ts:416) 416—427 行固定 local-codex/self/codex；21 行直接导入 CODEX_CAPABILITIES；585—595 行固定需求、协商结果和十分钟预算。[runtime.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/app/runtime.ts:210) 210—233 行也固定解析 Codex。

requirements 中 allowInternalSubagents=false，而静态能力 subagents=uncontrolled，没有看到启动前的兼容性拒绝或隔离落实。声明了需求，并不等于该需求已受到执行环境保障。

**建议：** 保留当前分层，引入轻量 TargetResolver 和能力校验函数。Registry 提供 adapter/runtime 描述，按任务要求选择或拒绝，不把模型 provider 与执行器 provider 合并。Codex 专属参数留在 provider 或配置默认值。

**验收：** 用假 Adapter 注册一个非 Codex provider，完成 start/submit/cancel/read；不改 HostedAgentDriver、领域 Engine；不支持的必选能力在启动前清楚拒绝。远程阶段只预留 Gateway，不为此构建调度平台。

### R08 · P2 · 持久接纳命令缺少执行恢复状态

**状态：已确认崩溃窗口；生产触发频率待故障注入验证。**

证据：[host.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/agent-host/host.ts:181) 181—194 行；[ledger.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/application/ledger.ts:274) 274—319 行。

命令回执先入库，再执行 handleStart/Submit/Cancel；重复命令直接返回旧回执。若接纳后、handler 前崩溃，重传不会执行尚未开始的命令。执行中的 submit 抛错后，原 commandId 再传也可能只返回成功接纳回执。

**建议：** 区分 accepted、executing、settled、unknown，保存可恢复的命令内容或引用；从持久队列恢复尚未处理的命令。对已可能产生副作用的 unknown 先对账，不能靠重放承诺 exactly-once。命令 ordinal 也应有实际的顺序和冲突规则，不能仅存字段。

**验收：** 在每个命令阶段故障注入，重启后既不永久漏执行，也不盲目重复外部操作；旧回执与当前执行状态可分别查询。

### R09 · P2 · 回放旧事件缺少当前执行身份及轮次的充分过滤

**状态：已确认过滤不足，污染新状态的具体竞态待测试。**

证据：[hosted-driver.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/application/hosted-driver.ts:799) 799—845 行。watcher 在 await readEvents 后没有再检查 signal、当前 Attempt/fence 和 runningAssignment ID；终止事件也没有限定当前 turnId。report 接口仅收 ticketId，不能自动知道事件来自旧 Assignment。

**风险：** watcher 已被 abort 但正在等待的 readEvents 随后返回，仍可继续修改运行统计或报告；从头回放包含多轮的 Attempt 时，历史 turn.ended 也可能被当成本轮结束。

**建议：** 将消费游标与当前 turn 绑定；每次 await 后复核所有权和取消信号；历史事件只更新读投影。不要在接入远程延迟后才补这层防护。

**验收：** 延迟旧 watcher 的 readEvents，完成取消和新运行启动后再返回，旧事件不能清理新运行、覆盖新报告或结束新轮次。

### R10 · P2 · 配置事实与实际执行配置可能不一致

**状态：已确认记录方式存在不一致窗口。**

证据：[runtime.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/app/runtime.ts:210) 读取当前 codex 配置，却把 spec.target.configRevision 直接写为 runtime.configRevision；[hosted-driver.ts](H:/projects/AI/dsh-superagent-prototype-verify/src/execution/application/hosted-driver.ts:518) 启动时又从当前 settings 生成 target。

**影响：** 命令或 Run 声称使用修订 A，实际 options 可能已来自 B。当前都是 Codex 时也会影响 sandbox、model、reasoningEffort 的审计；未来多个 runtime/节点时会放大为静默目标变化。

**建议：** 明确固定目标与可热更新参数的边界；对真正执行的配置计算摘要。旧任务恢复检查当前策略后，显式记录批准后的新有效修订，不能只复用旧标签。

**验收：** prepare 与 start 之间改变配置，最终 Run、StartSpec、实际进程参数和配置摘要保持一致或有明确变更事实。

## 6. 对上一轮聊天 Review 的更正

本报告替代上一轮聊天中不够精确的结论：

1. **跨 Assignment 复用原生会话不是独立缺陷。** 既定设计第 64 行允许 ConversationRef 跨同 Ticket 后续 Assignment 复用。应验证授权、目标和执行权，而不是要求每个 Assignment 都清空上下文。
2. **随机 callId 本身不证明已经发生重复副作用。** 当前 MCP 桥每次 tools/call 生成 UUID，限制了同一请求跨重放的去重，但 JSON-RPC id 也只在连接范围内有意义，不能直接作为全局业务幂等键。若要加强，应采用连接身份＋请求身份的稳定映射；模型重新发起语义相同操作仍需要业务键。R04 的 pending 并发重复执行是更直接、证据更充分的问题。
3. **取消不总是“只等接纳”。** 当前 LocalExecutionGateway.dispatch 会 await handler，因此 cancelWorkers 在正常路径上会等到 session.cancel 返回。缺口在释放过早、取消落实不持久、异常被忽略，以及停止证据可能 unknown，见 R01/R05。
4. **不能把 provider-accepted 自动等同 consumed。** 证据如何映射领域 read 必须有执行器专属的可验证定义。
5. **P0 调整为 P1/P2。** 本次发现需要修复，但已有证据不支持上一轮多个问题一律标 P0。
6. **进程组清理已有新修复。** 不重复要求实现已经存在的 POSIX 清理；当前剩余问题为停止结果失真、Windows 证据和崩溃后失去句柄的恢复。

## 7. 工程组织与文档

以下属于改进项，不应与阻断正确性的缺陷混在一起：

- `hosted-driver.ts` 当前 949 行，承担启动、输入、恢复、监视、重试和读取投影，超过项目尽量 600 行的规则。建议按上述职责拆分，以薄 Driver 组合，不为每个方法增加一个类。
- `execution/application` 当前已有 8 个文件；拆分应使用生命周期、读取等内聚子目录，避免横向堆文件。
- `tests/execution-hosted-codex.spec.ts` 已超过 1500 行，应分为账本/控制调用、进程生命周期、驱动调度、展示与多模态场景。取消测试必须保存和核对后代 PID，不能只检查 state=terminal。
- `docs/007-architecture.md` 顶层仍把 Executor 画为 DshExecutor。DshExecutor 作为内置实现保留是合理的；需要更新的是应用入口与路由的总览，不应删除所有旧名称。
- `docs/010-executor-parity-checklist.md` 将上述取消、恢复等项目笼统标为“已支持”，应改为能力定义、实现状态、测试证据、限制四列；避免用文档声明代替验证。
- 不建议现在重构整个 core、把全部状态塞进一个通用状态机，或为了远程预建大型消息中间件。现有分层已足够承载这些修复。

## 8. 待验证项与测试边界

| 项目 | 当前证据 | 后续验证方式 |
| --- | --- | --- |
| 恢复时 Mandate 当前有效性 | 路径有仓库和运行归属校验，尚未完成全链路授权撤销测试 | 任务运行后撤销授权、强制重启，确认不会未经许可续跑 |
| Codex 自带工具与宿主 guard 是否等价 | ControlToolService 保护 MCP handler；原生命令不会自动经过该 handler | 配置 blockedCommands/受保护路径，对原生 Shell 做隔离测试并写明差异 |
| Prompt/Skill 动态更新 | 后续 turn 含 contextUpdate，具体 prompt 格式与技能变化需逐项核对 | 修改技能与提示后正常续轮、重试续轮分别验证 |
| 大事件流恢复 | 部分恢复读取只取前 500 条，未做完整性证明 | 产生超过 500 个事件后重启，核对输入和执行投影 |
| Windows 安装入口 | 发现机制与实际 exe/cmd 入口兼容性需真实版本矩阵 | 只读探测版本；用假的入口验证参数和路径，不触发付费运行 |
| DSH 行为等价 | 包装原实现有利于兼容，但不等于全部行为已经验证 | 验证 inbox/flush、jobs/subagents、handoff、prompt/skill、旧资源 URI |

本报告不将待验证项当成已证实的越权或丢消息事故。

验证记录：

- 首轮 `pnpm typecheck` 成功退出。
- `pnpm exec vitest` 因找不到命令未能启动。
- 随后发现 pnpm 存储中仍有 Vitest 入口，直接运行 `tests/execution-phase1.spec.ts`、`tests/execution-boundaries.spec.ts`、`tests/execution-origin-migration.spec.ts`：**3 个测试文件、12 个测试全部通过**。该范围不覆盖本报告指出的取消、恢复和消息已读竞态。
- 未安装或修复依赖，未运行完整测试套件，未启动真实 Codex/Claude。

## 9. 建议整改顺序与验收门槛

| 阶段 | 工作 | 完成门槛 |
| --- | --- | --- |
| A：事实与执行权 | R01—R06，优先停止确认、重启孤儿、输入证据、控制调用并发 | 故障注入和假 Agent 测试覆盖对应场景；未知状态保持未知；同工作区只有一个有效 writer |
| B：通用路径收敛 | R07—R10，配置事实、能力校验、命令执行状态、事件归属 | 假的第三个 Adapter 可注册并运行，不改领域核心和 HostedAgentDriver |
| C：兼容与文档 | DSH 回归、跨平台、清单修订与文件拆分 | 既有 DSH 用户行为不变，限制可见；每项“支持”关联有效测试 |
| D：后续外部执行器 | 再实现 Claude Adapter 或远程 Gateway | 必须复用上述契约测试；远程不通过字符串序列化就宣称可用 |

可以直接交给实现者的要求：保留现有四层分工，不改任务和授权模型；按 R 编号逐项修复，每项提供触发场景、测试和实际执行事实。修复完成后再更新 parity 清单，而不是先把所有能力统一成“已支持”。

本报告本身不授权实现、提交、合并、安装依赖、修改凭据或启动付费执行器；这些工作等待后续任务安排。
