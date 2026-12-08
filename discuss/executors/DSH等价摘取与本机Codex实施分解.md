# DSH 等价摘取与本机 Codex 实施分解

> 日期：2026-12-07。本文是后续开发输入，本轮没有实现下列业务变更。
> 配套：[架构与实体](./执行器通用抽象与三路径架构设计.md)、[接口类型草案](./执行契约类型草案.ts)。

## 1. 阶段顺序与硬边界

| 阶段 | 实际交付目标 | 本阶段不做 |
| --- | --- | --- |
| 一：内置 DSH 等价摘取 | 上层改依赖 ExecutionDriver/ExecutionReadPort，原 DSH Worker 能力完整保留 | 不加入 Codex，不改变原授权/恢复/审查/提示生效语义，不启动远程服务 |
| 二：本机 Codex | HostedAgentDriver＋LocalExecutionGateway＋AgentHost＋CodexAdapter，跑通原任务/订阅/报告链路 | 不增加 Claude 实现，不做远程服务、自动迁移或静默降级 |
| 远程契约预留 | 共用 DTO、RemoteNodePort 与工作区/对象/回调/租约语义清晰 | 不实现 RemoteExecutionGateway、网络传输、注册、认证、租约定时器或跨机同步 |

本轮仅完成三个阶段的设计和类型草案。后续实施从最新 dev 新建功能分支；不把旧分析工作树源代码合回 dev。原型当前真实基线为 `14f9274`，package.json 和 .spec-workflow 是已有用户修改，保持原样。

## 2. 阶段一：摘取 DSH，证明行为等价

### 2.1 先建立兼容边界，再移动实现

1. 把 core.Executor 继续作为领域依赖，保留同步 start/deliver/stop、事务内只排队的约定。
2. Runtime 改依赖 ExecutionService；第一次提交只将调用委托给 EmbeddedDshDriver，Driver 内仍使用现有 DshExecutor。prepare/install/resume/shutdown/dispose/activeCount 一并覆盖，不能只包三个方法。
3. 将 DSH 原生 Worker 依赖迁入 builtin-dsh 模块：Agent/Session/inbox/delivery、Worker 装饰、事件、后台 job/subagent、Worker 技能和模型绑定。没有行为迁移需求的内部逻辑可以保持不动，不为了“抽象”重写算法。
4. Sessions 里的主会话能力留控制面。Worker 能力由内部 DshWorkerSessions 封装；若共用底层会话设施，显式注入并区分生命周期所有权，不要求拆成两份重复实现。
5. 资源、视图和 HTTP 从 ExecutionReadPort/通用负载查询读取 Worker 信息，禁止再通过 worker- 前缀构造身份；DSH 的旧会话链接仍按原格式返回。
6. 公共消息格式、授权说明和执行元数据构造从 dsh.ts 移出为纯函数；控制面与资源模块不再为了这些通用函数 import DSH Worker 实现。
7. 兼容旧任务和已有会话，保留旧 requestId、sessionId、KV、Effects key。先不强制为全部旧 DSH 数据创建外部运行表。

通用 ExecutionReadPort 与旧资源兼容读适配分开：LegacyExecutionResourcePort 由 DSH 实现并在资源层装配，旧 message/<n> 按原始事件下标读取并保持原 {type,message}，transcript 索引及 offset/缓存不变；不能由归一化消息反推旧引用。通用观察允许 embedded-dsh，不强建 Attempt；补齐 modelWait、有效 prompt binding 和历史版本读取授权，控制面自己的提示状态留控制面。共享工具 handler 的 WorkerCallContext 对 DSH 使用原身份，对外部才强制 run/attempt/fence；DSH 不因统一工具接口而增加新校验。

第二步的 Facade 只是可回退的中间提交。第一阶段完成必须包括第 3—6 步的依赖清理和第 2.3 节的功能等价验收，不能只移动文件/改类名便宣称解耦完成。

### 2.2 实际源码职责映射

以下行号来自 2026-12-07 的 H 盘原型；分析工作树的旧源码行号不作本表依据。

| 现有职责/证据 | 迁移后的归属 | 等价约束 |
| --- | --- | --- |
| [ports.ts:62](H:/projects/AI/dsh-superagent-prototype-verify/src/core/ports.ts:62) 领域 Executor | core，保持原接口 | 领域不依赖 DSH/Agent SDK/网络 |
| [runtime.ts:144](H:/projects/AI/dsh-superagent-prototype-verify/src/app/runtime.ts:144) 直接构造 DshExecutor | 装配 ExecutionService 和 EmbeddedDshDriver | 不启动第二份 Effects/slots |
| [dsh.ts:153](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:153) prepare | 通用任务/工作区规划，ExecutionDriver 委托 | name/directory/assignment/origin 输出保持 |
| [dsh.ts:159](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:159) start/deliver | EmbeddedDshDriver 内保持现有持久 Effects | launch 用 assignment key，delivery 用 Ticket key |
| [dsh.ts:328](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:328) launch | builtin-dsh 运行模块 | Workspace lock、旧 inbox 清理、first/later assignment 内容一致 |
| [delivery.ts:40](H:/projects/AI/dsh-superagent-prototype-verify/src/app/delivery.ts:40)、[delivery.ts:84](H:/projects/AI/dsh-superagent-prototype-verify/src/app/delivery.ts:84) 历史/inbox 去重与 flush | builtin-dsh 消息投递 | 保留 flush 屏障；accepted 回调本身先于 flush，不能冒称已经持久消费 |
| [dsh.ts:409](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:409) user/message | builtin-dsh 原生事件映射 | 真实历史入账后 inputsRead，不提前 |
| [dsh.ts:255](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:255)、[dsh.ts:289](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:289) stop/shutdown | EmbeddedDshDriver 生命周期 | 原事务后取消、keepInbox、有界后台停止顺序一致 |
| [dsh.ts:438](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:438) resume | EmbeddedDshDriver 自己的恢复策略 | cancel/stop 旧工作、assignmentInterrupted，保留 settled 判定 |
| [dsh.ts:471](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:471) transient retry | EmbeddedDshDriver 内部 | 保留次数、退避、槽位等待和 retry note，不与通用 retry 叠加 |
| [dsh.ts:507](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:507)、[dsh.ts:521](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:521) handoff/idle | builtin-dsh 背景执行 | 人工移交和 30 分钟后台规则保持；idle 不等于资源停止 |
| [slots.ts:13](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/slots.ts:13) 容量 | 保留现实现，跨 ExecutionDriver 接入时共用容量视图 | maxWorkers＋全局一个人类唤醒预留，不能按 provider 各加一个 |
| [sessions.ts:135](H:/projects/AI/dsh-superagent-prototype-verify/src/app/sessions.ts:135) ensure | builtin-dsh 会话管理 | preset、模型、workspace、现有权限原样 |
| [sessions.ts:119](H:/projects/AI/dsh-superagent-prototype-verify/src/app/sessions.ts:119) preset 修复 | builtin-dsh UI 兼容 | 用户从 DSH UI 打开旧 Worker 时仍恢复正确 preset |
| [sessions.ts:322](H:/projects/AI/dsh-superagent-prototype-verify/src/app/sessions.ts:322) workOnly | builtin-dsh Worker guard | 保留 Profile 动态 MCP 工具，不退化为固定列表 |
| [sessions.ts:341](H:/projects/AI/dsh-superagent-prototype-verify/src/app/sessions.ts:341) limitSubagent | builtin-dsh 子/孙 Agent 限制 | 归属同 Ticket，保留受控技能工具，不额外赋予 report/控制工具 |
| [sessions.ts:361](H:/projects/AI/dsh-superagent-prototype-verify/src/app/sessions.ts:361)、[sessions.ts:378](H:/projects/AI/dsh-superagent-prototype-verify/src/app/sessions.ts:378) skills/prompt | builtin-dsh 提示与技能绑定 | 每模型请求取当前 revision，保留 fingerprint/resourceBase |
| [sessions.ts:168](H:/projects/AI/dsh-superagent-prototype-verify/src/app/sessions.ts:168) relay/notify | 控制面 ControlNotifications | EmbeddedDshDriver 不拥有/销毁主 Orchestrator 会话 |
| [resources.ts:122](H:/projects/AI/dsh-superagent-prototype-verify/src/app/resources.ts:122)、[resources.ts:322](H:/projects/AI/dsh-superagent-prototype-verify/src/app/resources.ts:322) transcript/身份 | ExecutionReadPort | 分页、缓存、提示版本读取范围保持，不能退化为任意 Ticket 可读 |
| [records.ts:133](H:/projects/AI/dsh-superagent-prototype-verify/src/app/views/records.ts:133)、[tickets.ts:87](H:/projects/AI/dsh-superagent-prototype-verify/src/app/views/tickets.ts:87)、[http.ts:41](H:/projects/AI/dsh-superagent-prototype-verify/src/app/http.ts:41) 视图 | 通用读模型和 activeCount | DSH 链接、展示字段和原页面语义一致 |
| [executor.ts:89](H:/projects/AI/dsh-superagent-prototype-verify/src/app/tools/executor.ts:89) 报告/交互 | 控制面 ToolService，DSH 工具包装调用 | human_action/options/actions 完整集合和 null/省略语义保持 |
| [executor.ts:105](H:/projects/AI/dsh-superagent-prototype-verify/src/app/tools/executor.ts:105)、[executor.ts:112](H:/projects/AI/dsh-superagent-prototype-verify/src/app/tools/executor.ts:112) PR await 守卫 | 同一个工具业务 handler | 保留取消检查与 Assignment 事务重验，不因抽取丢保护 |
| [answers.ts:13](H:/projects/AI/dsh-superagent-prototype-verify/src/core/interaction/answers.ts:13) 人类回答 | 领域/渠道层保留 | attention/Assignment/policy/channel 校验继续，回答不重新经过 Eval/fanout |
| [skill-env.ts:226](H:/projects/AI/dsh-superagent-prototype-verify/src/app/tools/skill-env.ts:226)、[skill-env.ts:272](H:/projects/AI/dsh-superagent-prototype-verify/src/app/tools/skill-env.ts:272) 技能命令 | 节点宿主受控能力，DSH 原样委托 | 单次凭据注入、取消/超时、脱敏和不 spill 秘密保持 |
| [runtime.ts:265](H:/projects/AI/dsh-superagent-prototype-verify/src/app/runtime.ts:265) Worker 枚举关闭 | ExecutionDriver.shutdown 与主会话关闭分工 | 不重复 cancel/flush，不漏 Worker/subagent，也不删控制面 DSH persistence |

### 2.3 功能等价验收

| 编号 | 必须保持的行为 | 证据/测试方式 |
| --- | --- | --- |
| D01 | 接单→准备→启动→报告→审查/交付完整链路 | 对同一输入比较原/新领域快照和可观察副作用；允许内部类型/模块变化 |
| D02 | 订阅后续消息直通、上下文 Thread 不扩权、不重复 Eval | 复用 followups、delivery、core-engine 等相关现有测试 |
| D03 | 历史/inbox 去重、flush、delivered/read 区分、重启未读重排 | 复用 delivery、runtime-concurrency；不比较无关随机 ID/时间 |
| D04 | pause、maxWorkers、人类唤醒额外槽、后台占用 | 满载下 launch/person/wake 场景一致，系统合计预留仍为一 |
| D05 | blocked/failed/ready/review 与后续人工继续、重试、停止竞态 | review-gate、runtime-concurrency、background 等现有行为不变 |
| D06 | transient 三次与退避、prepare 半失败不自动重跑 | 测试观察重试次数/条件，避免外层再加重试 |
| D07 | job/subagent/handoff、30 分钟规则、关闭 keepInbox | 原生事件/假 jobs、定时器夹具；不运行真实外部 Agent |
| D08 | 旧 worker Session、preset 修复、角色模型、动态 prompt/skill | 旧持久数据样本和 sessions-skills/prompt/role-model 相关测试 |
| D09 | 多问题/选项/旧卡失效、问答来源与回答路由 | interaction 相关现有用例；保留省略/null/完整数组三个语义 |
| D10 | Profile MCP、子/孙 Agent 受控技能、工具图像输出 | 检查原 guard/工具集与 renderer 输出，不给子 Agent 增加控制权 |
| D11 | skill manifest/pending 保护、单次秘密注入、脱敏/不落原始秘密 | 复用 skill-env/guard 测试，日志/事件新路径也不泄密 |
| D12 | 资源分页/缓存、旧message下标、modelRetry、提示权限/有效版本、Worker链接、活跃计数 | resources/views/http 不再 import DshExecutor；旧URI逐条比对原内容，禁止归一下标替换 |

实施时先跑各提交触及的已有测试，再跑项目要求的完整检查。该清单是未来验收要求，本轮没有运行原型全量测试，不用本轮类型检查替代功能等价证据。

### 2.4 不混入功能变化

旧方案建议的新恢复授权校验、结果输入 watermark、强制审查、禁止内部分派等，不在 DSH 摘取中悄悄启用。必要接口可以为外部路径预留，但不能让 DSH 因不具备外部节点 lease/receipt 而变成不兼容执行器。确需改变 DSH 行为时，必须单列问题、授权、补丁和验收；用户已授权的本阶段边界抽取不需要重复询问。

## 3. 阶段二：本机 Codex

### 3.1 最小实现职责

| 模块 | 需要实现 | 不能承担 |
| --- | --- | --- |
| HostedAgentDriver | 领域事务与 Effects、固定目标、Run/Attempt/Turn/input ledger、全局容量、事件投影、受控恢复 | Codex CLI 细节、网络服务、跨节点调度 |
| LocalExecutionGateway/AgentHost | 命令持久接纳/去重、节点环境与 workspace 解析、Adapter 管理、进程树所有权、事件日志 | 任务准入、Ticket 审查，不能持有任意 Engine API |
| CodexAdapter | exec JSONL、显式 UUID resume、原生事件/错误映射、受管取消 | 第二套输入队列、第二套业务 retry、把自然语言当控制指令 |
| ToolService＋本机 MCP 包装 | read/report/ack/follow/handback/技能等受限 handler，绑定当前 Assignment/run/fence | settings_save/review/route 等主会话能力 |
| ExecutionReadPort | Codex 标准事件、消息、用量未知标记、产物与日志引用 | 假造 DSH Session 或假造完整原生历史 |

本机路径可调用同进程 AgentHost，不开 HTTP。命令语义和 DTO 与远程预留相同；只有 Gateway 的到达方式不同。本机 Provider/Runtime 的安装路径和凭据引用在可信配置内解析，任务消息只能选择已注册 Target。

### 3.2 首轮与后续轮次

```text
领域 start
  → 入队并创建 Run/Attempt、固定目标和工作区
  → dispatch(start, initialTurn)，AgentHost 持久去重
  → 打开 Codex 上下文并调用 submit(initialTurn)
  → 本机 exec --json，保存原生 thread UUID 与事件
  → Worker 经 MCP 读资源/报告，领域按原规则审查

订阅输入到达
  → 同一 Ticket 的有序输入账本
  → 当前轮活跃时保留队列
  → 轮次结束且允许继续时 dispatch(submit, nextTurn)
  → exec resume <已保存的UUID>，不使用 --last
```

AgentAdapter.open 建立/解析原生上下文句柄，不必立刻发 prompt；AgentHost 对 start 只调用一次 submit(initialTurn)。避免 open 和 submit 各发送一次初始任务。create/open 的崩溃窗口由 commandId/启动 intent、进程标识和对账处理，不能只靠函数 await。

正常 exec resume 下一轮保持同一 Attempt，子进程实例另行记入宿主内部日志；故障后重新取得执行权才新增 Attempt/fence。ExecutionTurn.contextUpdate 携带下一轮提示/技能版本，适配器只在已协商边界应用；首版无法保证的更新必须声明 next-run。

DSH 可按旧方式即时 steer，Codex exec 首版不承诺同轮实时输入。对进程的 stdin 写成功不是 consumed；turn.started 不足以逐消息标 readAt。新输入账本需正确表达较低证据与 uncertain，恢复不能直接套用 DSH 的未读重发逻辑。

### 3.3 外部路径的基础可靠性

- 命令：同 commandId 同摘要返回原 receipt，不同内容报冲突；start 不确定时先查进程/账本，不能直接再次 spawn。
- 输入：原 Ticket inputId 去重，ticketSeq 保序，turnId/输入清单可追溯；消费无证据保持未知。
- 工具：服务端绑定身份，逐调用校验 Assignment/fence/授权；将服务端撤销、调用端取消和deadline绑定到执行中的调用，await后及提交前重验。report 等可重入副作用持久 callId/业务键；撤销/过期墓碑不可被迟到成功覆盖，同结果重复complete幂等，不同结果冲突。不能把原始 MCP 事件重放成新调用。
- 工作区：冻结仓库身份与实际 remote origin 匹配；目录/prepare 的半完成状态可诊断；确认旧 writer 停止后才启动新的 Attempt。
- 恢复：断线/进程死/宿主死分别判断；reconcile/inspectRecovery只读，原生恢复在新Attempt的start＋continuity中核对当前授权、配置、工具和权限，不能自动复用旧宽权限。
- 取消：持久 termination intent→撤销新输入/工具→软中断→进程树终止→确认。Windows 原生与 Linux 分别测试，父进程退出不代表子孙进程停止。
- 结果：exit0/turn.completed/schema-valid 均不是验收；先规范化为结果候选，受限报告经审查/交付流程。新外部路径可以绑定 resultVersion/输入范围防陈旧结果；若要修改 DSH 的同类语义另列功能变更。
- 配置：旧 executor.model 继续仅影响 DSH；本机 Codex 使用独立 Runtime options，默认目标仍为 builtin-dsh。
- 用量：token 可得时记录；成本没有证据显示 unknown。内部 Agent 分派未经可验证治理不得宣称受控支持。

### 3.4 本机 Codex 验收

1. 假 CLI 覆盖 JSONL 分块/UTF-8/CRLF、stderr、坏行/超大行、未知事件、exit0 无结果、失败/取消。
2. 100 次相同 command/input 重传不重复宿主副作用，旧 attempt/fence 的报告不能改当前任务。
3. 初始输入只提交一次；后续 Thread 消息按序下一轮，UI 展示排队而非“已阅读”。
4. 在 spawn 后保存 UUID 前、对端接收后保存 ACK 前强退，恢复显示已证事实或 unknown，不产生两个 workspace writer。
5. Windows/Linux 各验证带空格/中文路径、参数转义和孙进程终止；未证明跨平台前不标正式支持。
6. MCP 必需桥接未成功时阻止任务继续；对其他 Ticket、主会话资源或失效绑定请求全部拒绝。
7. 一项受控真实任务走完接单、Codex 执行、后续输入、报告、审查/交付；该项另在实现阶段执行，不由本次设计触发。
8. DSH 和 Codex 混合运行时全局容量/人类预留不翻倍；新增 Codex 不影响阶段一 D01—D12。
9. 重复 reconcile 100 次不新增进程、turn或工具副作用；正常顺序续轮不增加Attempt/fence，故障重建必须增加。
10. 工具 await 期间取消/授权撤销后，未提交的副作用被拦截；已提交但结果不明的调用保持unknown。重复/冲突/迟到complete按契约处理，提示更新按实际声明边界生效。

本机 0.174.0 的 version/help 与官方文档已核对，未做真实运行集成。MCP 初始化、配置覆盖、取消、恢复完整性和用量口径仍是上述验收内容。首版不混入 codex queue、app-server 或非官方 ACP wrapper。

## 4. 远程本轮只设计接口

RemoteNodePort 的请求/响应类型在草案中定义，Gateway 继续用 dispatch/inspect/readEvents/reconcile/readTranscript；远程实现将来只负责这些接口的传输及节点要求，不重新发明 CodexAdapter。

约束必须提前写清：版本握手、节点认证与身份绑定、commandId 去重/ordinal/cancel 墓碑、event seq 重放/缺口、node incarnation、lease/fence、工具回调结果去重、节点工作区、对象分块/哈希和终止证据。本轮不实现这些机制的后台进程或网络代码。

- **阶段二实施前置确认**：(1) 持久化账本（`Run`/`Attempt`/`CommandReceipt`/`ExecutionEvent`/`callId` 墓碑）优先复用 `orchestrator.sqlite` 避免双写分裂；(2) `CodexAdapter` 子进程必须注入 `agentVariables` 与 `worker-bin`（保留 `DSH_SUPERAGENT_BASE_BRANCH` 与 Git 隔离），并结合 Codex 沙箱限制防止原生命令直接读取 `stateDir/credentials/` 与 `skillEnvFile`；(3) 面板遇到 `displayRef.kind === 'execution'` 时渲染通用 `readTranscript` 日志，不依赖 `worker-` 会话链接。

远程启用前必须全部满足：节点协议和认证实测、失联租约处置、旧 writer 终止确认、工具回调往返、上下文/产物传输、凭据在节点本地供应、节点启动/重启状态对账。缺任何 required feature 明确不支持，不能调用同名本机目录、借本机凭据或自动切到本机执行。

“后续只需实现接口”的含义是领域与 Agent 适配逻辑有稳定边界，不代表提前保证首版所有 DTO 永不变化。尚未实测的远程细节后续通过 v1 草案评审、版本协商和契约测试收敛，破坏性变化升 major。

## 5. 建议的后续文件布局与依赖检查

```text
src/execution/
  contracts/       标准实体、命令、事件、能力、读接口
  application/     ExecutionService、目标选择、HostedAgentDriver
  builtin-dsh/     DSH Worker 生命周期、会话装饰、后台收尾、读适配
  agent-host/      AgentHost、进程/工作区监督、命令/事件账本
  providers/
    codex/         CodexAdapter、JSONL 映射、配置/探测
  remote/          仅协议类型/接口；不提前写可运行网络实现
```

Shared ToolService 在当前 app/tools 或更合适的应用服务目录提取业务 handler，DSH/MCP 各自包装；不把领域服务搬进 providers。现有 core.interaction、Source、Outbox 保留职责。

依赖验收不靠“文件移到新目录”：公共 contracts 不 import core 的运行时实例/DSH/SDK；core 不 import execution 实现；资源与视图不 import DshExecutor/workerSessionId；CodexAdapter 不 import Engine/Store/Source；网络 DTO 中无函数和进程句柄。允许控制面自己的 DSH 模块继续依赖 DSH。

已识别职责集中、反向引用与超长测试文件等坏味道；这次设计仅纳入用户已要求的执行边界抽取。测试文件按触及的生命周期用例逐步拆分，不顺便做全仓库架构重写。每层文件尽量不超过 8 个、TS 文件尽量不超过 600 行。
