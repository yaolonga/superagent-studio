# SuperAgent 执行器重构第二轮 Review 报告

## 1. 审查结论

本轮重构相较上一轮有实质进展：取消被纳入持久 effect，外部命令增加了状态账本，控制工具调用增加并发去重，重启恢复会识别无本机句柄的 orphaned attempt，watcher 也增加了 assignment、turn 与 fence 的归属校验。整体分层继续沿着“SuperAgent 保留控制面，Worker 可由内置 DSH 或 Hosted Agent 执行”的方向收敛，建议保留现有架构，不需要推倒重做。

当前仍不宜把这轮实现验收为“Hosted 执行器可稳定恢复，且新增 Agent 只需注册 Adapter”。主要剩余工作有三类：生产启动链路尚未调用命令恢复 API；Claude 图片能力声明与实际输入传递不匹配；Runtime、设置 schema 和默认配置仍按 Codex/Claude 分支硬编码，第三个 Provider 尚不能只靠新增 Adapter 接入。此外，Hosted 的内部 subagent 策略默认放开，需明确其与 SuperAgent 多 Worker 编排的关系。

**审查判断：可以继续迭代当前方案；在修复或明确以下问题前，不建议将 Phase B/C 的恢复语义和通用扩展能力标记为完成。**

## 2. 审查基线与范围

| 项目 | 基线 |
| --- | --- |
| 审查日期 | 2026-12-10（Asia/Shanghai） |
| 审查仓库 | `H:\projects\AI\dsh-superagent-prototype-verify` |
| 审查分支 | `feat/execution-driver-phase1` |
| 审查 HEAD | `d8421cfbd3cfe7efad5b57d4326ddb255cb83231` |
| 本轮变更范围 | `b97a983..d8421cf`，40 个文件，约 +6447/-1469 行 |
| 验证 | `pnpm typecheck` 通过；5 个执行器测试入口共 28 项，15 项失败、13 项通过 |
| 当前原型工作区已有内容 | `package.json` 修改、`.spec-workflow/`、首轮 Review 报告目录；本报告未覆盖或更改这些内容 |
| 本次操作 | 只读审查、写入独立 Review 文档；未改业务代码、未启动实际 Agent、未提交或合并 |

审查代码证据均针对上述 feature 分支 HEAD。报告文档单独放在基于 `dev` 的 `review/execution-driver-phase2` 分支工作树中，避免碰触原型 checkout 里的已有修改；没有自动合并。

本报告将问题分为：**已确认**（能由代码路径或测试结果直接确认）、**待复测**（测试结果受到夹具/平台影响，根因未定）、**设计待决**（需要产品策略明确，不直接等同实现缺陷）。

## 3. 上一轮问题的处理状态

| 首轮问题 | 本轮观察 | 判断 |
| --- | --- | --- |
| R01 取消意图没有停止确认闭环 | 取消现在通过 `hosted-cancel` 持久 effect 排队，使用稳定 `cancel:<attemptId>` 命令 ID；取消后根据 ownedWork 检查结果 | 主要控制流已补；仍应覆盖 effect 重放、未知停止状态与工作区锁定的端到端测试 |
| R02 重启时把旧执行误当可恢复 | 无 live handle 的活跃/未知 attempt 会被判为 `orphaned`；driver 记录中断并排入取消 | 主要风险已修复；继续验证旧进程仍存活时不会创建并发 writer |
| R03 将 turn-observed 当作逐条消息已读 | 新适配器可发 `consumed`；同步逻辑优先要求 `consumed`，保留旧 turn-observed fallback | 新路径已修；兼容路径的证据语义仍需限制和审计说明 |
| R04 控制调用并发去重不阻止副作用 | ledger 对调用区分 acquired/in-flight/settled/conflict/unknown，重复 in-flight 调用等待原结果 | 代码上有针对性修复；需要并发与重启故障注入验证 |
| R05 unknown 清理状态被覆盖 | 适配器把进程清理状态保留到观察结果，unknown 会导致失败而不是确认为 stopped | 主要问题已修；平台级进程树清理仍依赖专项测试 |
| R06 启动失败被 watcher 当成 waiting | 启动异常会写入终态观察；resume 对 terminal/failure 分支单独处理 | 主要路径已修；本轮仍有 waiting/failed 断言差异，需复测确认 |
| R07 HostedDriver 硬编码 Codex | 引入 TargetResolver、Registry 与 Claude Adapter；HostedDriver 不再直接读 Codex capability 常量 | 通用化明显改善；Runtime 与设置层依然有 Provider 分支，见 R13 |
| R08 已接纳命令没有执行恢复状态 | 加入 command 状态、`recoverCommands()` 与单元测试；生产启动只将 executing 改成 unknown，没有调用恢复 API | 只完成账本/API，未完成运行时接线，见 R11 |
| R09 旧事件污染当前运行 | watcher 校验 assignment、expectedTurnId 和 fence，异步等待后会再次检查归属 | 主路径已修；历史 read 证据 fallback 仍需明确边界 |
| R10 配置事实与实际运行配置不一致 | TargetResolver 生成配置摘要，AgentHost 启动前校验 runtime revision | 主要校验已补；未来 Provider 配置仍未完全由注册元数据驱动，见 R13 |

## 4. 本轮需处理的问题

### R11 · P2 · 已接纳命令恢复 API 未接入生产启动流程

**状态：已确认。**

证据：

- `src/execution/application/hosted-driver.ts:255-258`：`resume()` 标记 pending control call 和 executing command 为 unknown，然后扫描 Ticket；没有调用 `recoverCommands()`。
- `src/execution/agent-host/host.ts:229-269`：`recoverCommands()` 会将仍为 accepted 的命令重新执行，并把中断中的 executing 命令转成 unknown。
- `src/app/runtime.ts:429`：Runtime 初始化只调用 `this.executor.resume()`。
- `tests/execution-phase-b.spec.ts:397`：恢复测试直接调用 `freshHost.recoverCommands()`，没有覆盖 Runtime 启动链路。

因此 `recoverCommands()` 当前的测试证明了方法本身可工作，但没有证明应用重启时会执行它。崩溃若发生在 AgentHost 持久记录 accepted 命令之后、执行状态变化之前，该命令不会通过这条恢复 API 被回收或恢复。领域层的持久 hosted-launch effect 可能再次触发 Assignment，因此现有证据不足以断言任务必然丢失；可确认的是账本命令会留下未收敛状态，且生产恢复行为与 API 的设计意图不一致。

**建议：** 明确恢复责任属于 Runtime、ExecutionService 还是 AgentHost。宿主完成账本初始化后、启动 effect/pass 循环前调用恢复入口；恢复每条命令时继续使用 fence、当前 Assignment、仓库 origin 和配置 revision 校验。将“accepted 命令恢复、executing 命令不盲目重放”纳入真实启动集成测试。

**验收：** 对“命令已持久接纳但 handler 尚未开始”和“handler 已开始但未结算”分别注入重启；前者只恢复一次，后者进入 unknown 并由 attempt 对账；旧 fence 的命令不执行，Ticket 不出现重复 Assignment 或并行 workspace writer。

### R12 · P1 · Claude 图片能力没有端到端传递保证

**状态：已确认适配器没有原生图片传递；是否能通过工作区工具间接读取，不能替代明确的图片能力契约。**

证据：

- `src/execution/providers/claude/adapter.ts:35-47`：`CLAUDE_CAPABILITIES.images` 为空。
- `src/execution/application/target-resolver.ts:168-170`：默认 `requireImages` 为 false，因此目标解析不会因适配器不支持图片而拒绝。
- `src/execution/providers/shared/turn-prompt.ts:28-32`：图片块被格式化成 `[image:<path>]` 字符串，而不是传入图像内容块。
- `src/execution/application/hosted/inputs.ts:39-49`：业务输入确实会生成带 `kind: 'image'` 的执行输入。

这意味着 Ticket 中的图片可能被静默降级成路径文本。Agent 是否能借助其他工具打开路径，不构成与多模态输入等价的保证；调用方也没有从能力协商结果得知图像没有送达。依赖截图、扫描件或图片证据的请求可能在没有明确提示的情况下按缺失信息处理。

**建议：** 在输入投递前根据当前 turn 实际内容与目标能力验证，而不只靠静态全局 requirement。MVP 可对不支持图片的 Adapter 明确拒绝含图输入并回报可读原因；待 Claude 输入协议实现并有契约测试后，再声明支持。

**验收：** Codex/Claude 分别收到有图和无图 Ticket；不支持图片时必须显式失败或按用户确认的降级策略处理，不得只把本地路径当作图片已传递。

### R13 · P2 · Provider 接入仍需修改应用核心配置分支

**状态：已确认扩展点不完整；若第三方注册是 MVP 目标则属于架构验收缺口。**

证据：

- `src/policy.ts:112-114`：执行器 `driver` 是仅包含 `embedded-dsh`、`codex`、`claude-code` 的枚举，选项也分别绑定 Codex 与 Claude 配置结构。
- `src/execution/application/target-resolver.ts:124-141`：`defaultOptionsForProvider()` 对 Codex 与 Claude 分支判断，并按两套 settings 字段读配置。
- `src/app/runtime.ts:213-280`：`resolveRuntime` 以 Claude 特殊分支和“否则 Codex”分支解析安装路径、配置摘要、凭据引用和 runtime options。
- 虽然有 `AgentRegistry`，但本机二进制探测和 Runtime 创建并未由 Registry/独立 Provider 配置解析器提供。

当前架构已经把协议执行放进 Adapter，但“可添加 Provider”仍有一部分是假扩展点：新增 Provider 需要修改设置枚举和 Runtime 分支；不慎还会落入默认 Codex 分支。该限制对目前只支持两个内置 Provider 可以接受，但不满足“后续第三方只需实现接口并注册”的目标。

**建议：** 本阶段不必做插件市场或动态代码加载。先把内置 Provider 的 runtime/config 解析做成显式注册表：Provider ID → schema/parser、runtime resolver、probe、adapter factory；未知 ID 明确报 `provider unavailable`，不回退到 Codex。设置 UI 可先只列内置项，第三方注册能力后续再开放，但核心分发路径不应继续靠散布的 provider 字符串判断。

**验收：** 增加一个测试 FakeProvider，只注册 Adapter 与其 runtime/config resolver，不修改 `HostedAgentDriver`、`AgentHost`、`TargetResolver` 的通用分发逻辑或领域 Engine；启动、能力协商、配置摘要及错误路径均可用契约测试验证。

### R14 · P2 · Agent 内部 subagent 默认不受宿主策略约束

**状态：默认策略已确认；其是否符合产品授权意图需产品决策。**

证据：

- `src/execution/application/target-resolver.ts:67-68`：只有 `allowInternalSubagents=false` 且能力为 uncontrolled 时才拒绝。
- `src/execution/application/target-resolver.ts:171`：未配置时默认 `allowInternalSubagents: true`。
- Codex 能力声明为 `subagents: 'uncontrolled'`（`src/execution/providers/codex/adapter.ts:35-47`）。
- 当前 Settings/UI 未看到对应策略开关。

这样做可能是允许 Codex 自带多 Agent 能力的有意选择；问题在于它目前是静态默认值，没有明确来源，也没有呈现给 Profile 管理者。SuperAgent 自己的 Worker 并发和外部 Agent 的 subagent 数量/工具权限属于不同层次，若两边都能自由扩张，会让预算、并发和审计责任不清晰。

**建议：** 先由产品明确默认行为。若默认允许，至少将其写入 Profile/Assignment 的有效策略与预算，并标明外部 Agent 的能力不可观测部分；若默认禁止，就由 Adapter 提供可控开关，不能仅在 TargetResolver 中声称约束。未做决策前，不应把 `true` 当作通用安全默认。

### R15 · P2 · Windows 停止确认仍以父进程状态代替整个进程树证据

**状态：已确认代码判断偏宽；本轮未复现遗留后代进程，不能宣称已经出现孤儿进程。**

证据：`src/execution/agent-host/process-tree.ts:69-79` 的退出处理在 Windows 上直接设置 `groupReaped=true`；`terminate()` 看到该标志会返回 `confirmed-stopped`。Windows 分支通常先终止直接子进程，等待退出，仍未退出才使用 `taskkill /T /F`。因此父进程先退出时，代码没有独立确认所有后代都已停止。

本轮做过两个小型 Node 父子进程探测：主动取消，以及父进程自行退出后清理。当前宿主环境下两次都没有观察到存活的后代。这些结果只能说明探测场景未复现，不能证明所有 CLI 后代（尤其另起进程或后台服务）都受同样约束。

**建议与验收：** 增加 Windows 专用进程树夹具，覆盖父进程提前退出、后代继承/关闭管道、后台子进程和重复取消；若宿主不能证明整棵树停止，应保留 unknown。评估 Windows Job Object 或等价所有权机制，避免单凭父进程退出释放工作区。

### R16 · P2 · 历史 completed turn 仍会升级 turn-observed 为 read

**状态：已确认兼容逻辑存在；是否接受该历史迁移规则需要明确。**

证据：`src/execution/application/hosted/watcher.ts:58-82` 在启用兼容选项时，将具有 completed 事件的 turn 的 `turn-observed` 输入也同步为 read；`src/execution/application/hosted-driver.ts:259-262` 在启动回放时启用该逻辑。

completed 表明回合结束，不能独立证明回合中每条消息都被消费。现在新 Adapter 已发出 consumed，建议把兼容范围约束到明确的旧版本/迁移记录，并保留“历史推定”和“原生消费证据”的差异。验收时加入只有 turn-observed 与 completed、没有 consumed 的旧数据，明确是否允许升级及其审计标记。

### 本轮相较口头 Review 的校正

- R11 从口头 P1 调整为 P2：恢复入口缺失已确认，但持久 hosted-launch effect 可能补偿启动，尚不足以证明命令必然造成任务丢失。仍需真实重启测试闭环。
- R15 保留为确认逻辑与测试缺口；小型探测没有复现遗留进程，不能将源码疑点写成已发生的进程泄漏。
- `database is not open` 暂归入测试 teardown/异步生命周期待复测项；生产 Runtime 已等待 effects drain，不能直接推断生产关闭必然访问已关闭数据库。

## 5. 测试结果与证据边界

### 已通过

- `pnpm typecheck` 通过，说明本轮 TypeScript 类型检查无错误。

### 失败和待复测

本轮直接运行的五个入口为：

- `tests/execution-phase-a.spec.ts`
- `tests/execution-phase-b.spec.ts`
- `tests/execution-hosted-codex.spec.ts`
- `tests/execution-codex-runtime.spec.ts`
- `tests/execution-claude-runtime.spec.ts`

总计 28 项，13 项通过、15 项失败，另有一次异步错误。失败不能统一归为环境问题：

- `spawn EFTYPE` 来自以 `.sh` 构造的 fake CLI 在 Windows 启动；这是测试夹具的跨平台问题。
- `EBUSY resource busy or locked` 出现在失败/超时后的 SQLite 临时目录清理；说明测试 teardown 没有等待所有异步工作完成。
- Hosted Codex 有测试预期 exit 0 且未调用 `orchestrator_report` 时进入 waiting，实际得到 failed；另有 transient retry 后状态预期 waiting、实际 failed，以及 Codex/Claude inspect 预期 idle、实际 running 的断言差异。因测试进程夹具和清理状态也可能影响观察，当前不能直接判定这些是生产回归，但须先修测试夹具再复测。
- Phase A 有未处理的 `database is not open`，堆栈指向 `HostedAgentDriver.launchQueued`。这是异步 effect 与测试关闭 Store 的时序信号；目前证据不足以证明生产 Runtime 关闭顺序有同样问题，因为 Runtime shutdown 会 drain effects，但应由测试确保 effect 已完成后再关闭 Store。

**验证门槛：** 至少将 CLI fake fixture 改为 Node 可执行脚本或平台适配的 `.cmd`/`.ps1` 启动方式，测试 teardown 等待 effect/watcher 收敛；随后分别在 Windows 与 Linux CI 重跑以上五组。把仍失败的状态断言作为单独回归处理，不能用 `typecheck` 通过替代运行时生命周期验证。

## 6. 本轮值得保留的改进

1. Hosted Agent 与 DSH Worker 仍经 `ExecutionService` 分流，领域 Engine 没有直接依赖 Claude CLI 或 Codex 事件格式。
2. Ticket、Assignment、Run、Attempt 和外部 thread/session ID 仍分开建模，符合“长期授权事实属于 Ticket/Mandate/Assignment，会话只是执行手段”的设计。
3. 取消现在具备持久命令 ID 和 effect 重试路径，未知清理状态不再轻易等同于确认停止。
4. 控制工具调用将身份锚定在宿主绑定的 AttemptRef，减少外部 Agent 伪造 Ticket/Assignment 身份的空间。
5. `consumed` 证据、预期 turn 与 fencing 的新路径比首轮实现更接近逐条输入可审计的语义。
6. Claude Adapter 使用结构化 stream-json 解码与事件转换，没有把整段 stderr/stdout 直接作为控制指令或完成事实。
7. 工作量已从巨大单文件拆出 watcher、输入格式化和 transcript reader，方向符合当前仓库的文件规模与内聚性约束。

## 7. 后续处理顺序

1. **先确定并测试真实恢复链路（R11）**：生产启动应调用持久命令恢复入口，或删除/重构未接入的 API 并明确由 domain effect 完成恢复。
2. **处理输入能力真值（R12）**：根据实际 turn 输入检查图片能力，不能以路径字符串冒充多模态送达。
3. **补足 Provider 注册边界（R13）**：把 runtime/config 解析纳入显式 Provider 注册，未知 ID 失败关闭，至少通过 FakeProvider 验证。
4. **确认 subagent 策略（R14）**：由产品定义 profile 默认、预算和可观测性，然后落实到配置和能力协商。
5. **修复测试夹具并重跑跨平台生命周期测试**：特别覆盖重启、取消、unknown ownedWork、重复命令、waiting/failed 终态以及 effect shutdown。
6. 修完后再评估 707 行 `hosted-driver.ts`、606 行 `host.ts`、647 行 `ledger.ts` 的下一轮模块拆分；拆分时每个模块维持单一责任，避免只为达到行数而制造过多薄文件。

工程维护方面，`hosted/watcher.ts:10` 仍从 `executor/dsh.ts` 导入通用的 transient 分类器，使 Hosted 代码继续依赖内置 DSH 实现模块。建议后续把纯错误分类函数移到共享应用模块，不急于为此单独引入框架。`hosted-driver.ts:651` 的排队文案仍写着 Hosted Codex，也应随通用化改成具体 Provider 名或通用 Agent 文案。

## 8. 参考架构原则

本轮判断沿用上一轮已读取的 [阿里 AI Agent Handbook：DeepSeek SuperAgent](https://aliyun.github.io/ai-agent-handbook/cases/personal-agent/deepseek-superagent.html) 与仓库的执行器架构设计：Router/Worker 分离，Ticket/Mandate/Assignment 作为任务和授权事实，后续 Thread 输入需要可持久投递，执行结果须经过既有审查和交付规则。官方知乎文章入口此前访问返回 403，本报告不把无法核实的正文作为判断依据。

SuperAgent 理论要求系统能长期管理 Agent 的授权、状态和消息；因此本轮重点不是 CLI 能否启动，而是命令恢复、输入真实送达、执行能力可见、第三方接入是否能保持边界稳定。
