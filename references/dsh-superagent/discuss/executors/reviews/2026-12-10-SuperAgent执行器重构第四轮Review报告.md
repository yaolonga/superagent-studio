# SuperAgent 执行器重构第四轮 Review 报告

## 1. 结论

本轮以原型仓库当前 `HEAD=7af479f` 为基线复核。此前第三轮指出的配置摘要不一致、恢复重复启动、恢复绕过当前授权、Windows 进程树误判和图片静默截断，当前源码均有针对性修复，且新增了相应测试。

本轮仍发现两个需要优先处理的 P1：

1. 当 Windows 进程树监督不可用时，Agent 会把正常退出记录为 `ownedWork=unknown`；这个状态会永久阻塞该 Ticket 的后续执行，没有宿主侧确认或解除路径。
2. Codex MCP bridge 的短期 bearer token 被写入 Codex CLI 命令行参数，运行期间可从进程命令行枚举中读取。

另有一个 P2 级生命周期问题：启动恢复对 `gateway.reconcile()` 的 Promise 不等待并吞掉错误，恢复失败后 Ticket 可能一直停在原状态；恢复过程也没有计入 Runtime 的 ready/shutdown drain。还有 CLI 探测缓存竞态、Adapter `open()` 不响应取消信号、shutdown 缺少 terminal 事件等 P2 问题。

## 2. 审查基线与验证

| 项目 | 结果 |
| --- | --- |
| 仓库 | `H:\projects\AI\dsh-superagent-prototype-verify` |
| 分支 / HEAD | `feat/execution-driver-phase1` / `7af479f` |
| 相对上一轮基线 | 本轮检查了 `9aa3ac7..7af479f` 的后续修复与拆分，以及其当前依赖的执行器代码 |
| 类型检查 | `pnpm typecheck` 通过 |
| 执行器回归 | 5 个测试文件，32 项通过：Phase A、Phase B、Hosted Codex、Codex Runtime、Claude Runtime |
| Vitest 启动方式 | `pnpm vitest` 找不到 `.bin` 命令；直接运行 `node node_modules/vitest/vitest.mjs run ...` 成功，未安装依赖 |
| 工作区状态 | 未修改业务代码；保留 `package.json`、`.spec-workflow/`、既有评审文件及其他未提交内容 |

以下行号按 `7af479f` 核对。严重度用于排序：P1 为应在继续扩大使用前处理的正确性或权限问题；P2 为恢复可靠性、可观测性和维护性问题。

## 3. P1 问题

### R23 · P1 · `ownedWork=unknown` 永久锁死 Ticket，缺少核验与解除路径

**证据：**

- Windows Job Object runner 需要固定路径的 .NET Framework `csc.exe` 编译；缺失、编译失败或设置 `DSH_DISABLE_WIN_JOB=1` 时，`getWinJobSupervisorExe()` 返回 `null`：`src/execution/agent-host/process-tree.ts:143-178`。
- 在 Windows 且没有 Job supervisor 的情况下，如果直接进程已退出，`terminate()` 返回 `unknown`：`src/execution/agent-host/process-tree.ts:327-340`。
- Codex / Claude 的 turn 退出处理会把这个结果写入 `ownedWork` 并将 turn 判失败；见 `src/execution/providers/codex/adapter.ts:380-405`、`src/execution/providers/claude/adapter.ts:456-486`。
- `HostedAgentDriver.unconfirmedWorkspaceAttempt()` 只要找到该 Ticket 任一 `unknown` attempt 就持续命中；launch 会拒绝继续执行：`src/execution/application/hosted-driver.ts:172-175,407-413`。取消和重启恢复路径也会保留 unknown 并阻止并发 workspace writer：`src/execution/application/hosted-driver.ts:263-270`、`src/execution/application/hosted/recovery.ts:95-112`。
- 没有管理 API、UI 或人工确认流程可以把已确认停止的 attempt 从 unknown 解除。当前清理逻辑也不会用新的 attempt 覆盖历史 unknown。

**影响：** 在 Windows 上无法编译/启用 Job Object 的机器，CLI 每轮退出后都可能进入 unknown；Ticket 随后无法启动下一轮或交付输入。即使实际没有存活子进程，也会被永久锁定。当前策略正确地避免了未知旧进程与新 Worker 并发写工作区，但没有给可恢复场景提供人工对账出口。

**建议：** 启动本机 Agent 前探测并展示 Job Object 支持状态；不支持时明确阻止启动或要求操作者确认风险，不要运行到第一轮结束才失败。为 unknown 提供受控的解除流程，要求核验进程树/进程创建时间与 workspace 状态，并把操作者、证据、时间和结果写入审计记录。不能仅靠重试或写一个新的 `confirmed-stopped` 值解除。

### R24 · P1 · Codex MCP bearer token 暴露在 CLI 命令行

**证据：**

- per-attempt bridge 生成随机 bearer token，并通过 HTTP `Authorization: Bearer ...` 校验：`src/execution/agent-host/mcp-bridge.ts:21-25,43-50,138-143`。
- Codex Adapter 把 token 序列化进 `-c mcp_servers.dsh_worker.env.DSH_WORKER_MCP_TOKEN=...` 参数：`src/execution/providers/codex/adapter.ts:225-231`，随后将整组 overrides 传给 CLI 参数构造和进程启动：`:245-253`。
- 因此运行期间 token 会出现在 Codex 进程的 command line 中；Claude Adapter 则将 MCP 配置写入临时 JSON 文件：`src/execution/providers/claude/adapter.ts:210-220`。

**影响：** 能枚举本机进程命令行的同机进程或诊断工具可能读到 token，并调用该 attempt 的 loopback bridge。ControlToolService 仍有 Ticket、Assignment、fence 和工具绑定检查，所以这不是绕过所有宿主校验；但 token 本身是短期的 Agent Host 入口凭据，不应进入 argv。

**建议：** 改用具有用户私有 ACL/权限的临时配置文件或 CLI 支持的受保护配置输入通道，不把 bearer token 放入参数、日志或错误信息。加入参数捕获测试，断言 token 不在 argv 与诊断输出中，并检查临时文件在关闭、异常和取消路径都会清理。

## 4. P2 问题

### R25 · P2 · 启动恢复异步脱离 Runtime 生命周期，错误被吞掉后不会自动重试

**证据：**

- `resumeHostedTickets()` 对每个 pending/running Assignment 启动 `void ctx.gateway.reconcile(...).then(...)`，而不是返回并等待 Promise：`src/execution/application/hosted/recovery.ts:52-74,79-130`。
- 两处都以 `.catch(() => {})` 吞掉异常。reconcile 抛错时不会启动 watcher、排入重试、更新健康状态或回报失败。
- `HostedAgentDriver.resume()` 是同步 void 调用；`ExecutionService.recover()` 仅等待 `AgentHost.recoverCommands()`，不等待 hosted ticket reconciliation：`src/execution/application/hosted-driver.ts:268-283`、`src/execution/application/execution-service.ts:140-147`。
- Runtime 调用 `executor.resume()` 后立即启动 effects 并报告 ready：`src/app/runtime.ts:413-416`。shutdown 等待 `this.recovering`，但该 Promise 不包含上述 reconcile 回调：`:430-438`。

**影响：** 如果本地 Adapter/ledger 出现一次暂时性异常，或未来远端 Gateway 在恢复时短暂不可达，Ticket 会保持 pending/running，却没有 watcher 或自动复试；用户只能靠再次重启触发恢复。宿主也会在恢复尚未完成时报告 ready，关机无法 drain 这部分工作。

**建议：** 让 `resumeHostedTickets()` 返回 Promise，并由 `ExecutionService.recover()` 或明确的后台恢复服务持有和等待；对 transient error 做有界退避重试，对永久错误更新 Ticket/health 并留下可诊断事件。停止时应先取消恢复，再等待恢复任务结束。补测试覆盖 reconcile reject、延迟返回和 shutdown 同时发生，确保无静默悬挂。

### R26 · P2 · CLI runtime cache 允许较早的探测覆盖较新的刷新结果

`RuntimeStatusCache.get(true)` 会并发启动新 probe，但每个 probe 完成时都会无条件执行 `this.latest = status`：`src/execution/providers/shared/discovery.ts:43-61`。若初次 probe A 较慢、刷新 probe B 先完成，A 后完成时会覆盖 B 的结果。虽然 `inFlight` 清理有 Promise 身份保护，`latest` 写入没有同等保护。Runtime 后续从 cache 读取 binary path：`src/app/runtime.ts:261-270`。

建议使用单调递增的 probe generation，只允许最近一次请求提交缓存；增加两个 deferred probe 乱序完成测试，验证 `cached` 保持较新结果。

### R27 · P2 · Adapter.open 未响应 shutdown AbortSignal，恢复中的挂起 open 可卡住关机

AgentHost 把包含 shutdown signal 的 `turnTimeoutSignal` 传给 `adapter.open()`，但 Codex 和 Claude 的实现都将参数命名为 `_signal` 且未检查或监听它：`src/execution/providers/codex/adapter.ts:184`、`src/execution/providers/claude/adapter.ts:194`。`AgentHost.shutdown()` 会等待 `inFlightRecoveries`：`src/execution/agent-host/host.ts:463-467`；若恢复中的 `adapter.open()` 永不 resolve，shutdown 就无法完成。新增 R22 测试通过手工释放 open gate 才让 shutdown 返回，没有验证 open 忽略 AbortSignal 时的行为：`tests/execution-phase-b.spec.ts:1168-1185`。

建议 Adapter 在打开桥接、临时目录或 provider session 时检查 signal，并在中断时清理已分配资源；Host 还应处理不合作 Adapter 的超时/晚到 session，避免 stop 永久挂起。

### R28 · P2 · AgentHost.shutdown 直接更新终态，没有追加 `attempt.terminal` 事件

普通 cancel 路径会在 observation 更新后追加 `attempt.terminal`：`src/execution/agent-host/host.ts:399-401`。shutdown 路径只更新 observation 并删除 session：`:468-475`。因此账本快照显示已停止，但有序事件流没有对应终态和停止原因；依赖事件流的 transcript、审计和诊断无法还原这次关闭。

建议复用同一个终态提交 helper，让显式 cancel 与 Runtime shutdown 都更新 observation 并幂等追加 terminal event；增加 shutdown 后 transcript/事件流包含停止原因的测试。

## 5. 已修复的上一轮问题

| 上一轮问题 | 本轮确认 |
| --- | --- |
| R17：Registry 与 TargetResolver 配置摘要算法不同 | 已修复；两端共用 `providers/shared/canonical-digest.ts`，并新增内置 Codex/Claude 配对验证（Phase B R17） |
| R18：恢复 accepted start 后重复启动 | 已修复主要路径；启动时检查 active attempt 并 reconcile，同 Assignment 会同步 Assignment/input 状态；Phase B R18 使用 pending Ticket、持久 launch effect 和已接纳 start 验证只 open 一次 |
| R19：恢复绕过暂停、Ticket、Assignment、origin 和 Mandate | 已修复；`runtime.ts` 的 `canRecoverCommand` 在恢复 start 前复核当前授权、部署仓库和配置，cancel 在暂停时仍能执行 |
| R20：Windows 父进程退出后误报进程树已停止 | 已修复原误报；使用 Job Object 监督，无法证明停止时返回 unknown。当前 unknown 的永久锁定问题见 R23 |
| R21：图片超限被静默截断并误标 consumed | 已修复；共享校验拒绝超过 5 张图片，并在启动/提交前检查 |
| R22：shutdown 与慢速恢复 open 竞态 | 已修复已返回的慢速 open：Host 跟踪恢复，shutdown 设置 closed/abort，open 返回后 cancel/close 且不 submit。仍需处理完全不响应 signal 的挂起 open（R27） |

## 6. 架构观察

当前注册边界适合 Codex/Claude 两个内置 Provider：`LocalProviderCatalog` 提供注册表接口，Runtime 会遍历 `localProviders.list()` 注册 Adapter。但生产只调用 `createBuiltinLocalProviderCatalog()`，具体 Provider 注册仍在 `src/execution/providers/registry.ts` 的内置数组里。将来添加第三方 Provider 仍需改动该内置 Catalog；当前接口支持隔离扩展和测试注册，但还不是无需修改包内注册代码的插件发现机制。这可作为 MVP 的明确范围，暂不需要为了平台化引入动态模块系统。

代码拆分方向总体合理，新增了 hosted recovery 和 transcript projection 专用模块；但当前仍有两个动态代码文件超过 600 行：`src/execution/application/hosted-driver.ts` 686 行、`src/execution/application/ledger.ts` 647 行；`src/execution/application/` 根目录有 11 个文件。后续可以按“命令编排、持久化读写、恢复/Watcher 子域”继续收敛，避免把这条扩展路径重新集中回单个大类。

## 7. 建议处理顺序

1. 先确定 Windows Job Object 不可用时的产品策略，并实现 unknown 的审计与安全解除机制（R23）。
2. 移除 Codex argv 中的 bearer token，补 argv/日志不泄漏测试（R24）。
3. 将 hosted reconciliation 纳入可等待、可观察、可重试的 Runtime 生命周期（R25）。
4. 修复探测 cache 的乱序覆盖，并补 Adapter.open 中断清理与 terminal event 一致性测试（R26-R28）。
5. 后续按模块职责继续拆分超长文件，不与上述可靠性修复混成一个大改动。
