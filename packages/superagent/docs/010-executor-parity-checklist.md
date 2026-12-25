# 010 执行器功能与边界核对清单（Executor Parity Checklist）

本文整理 `dsh-superagent` 中 **Worker 执行器** 必须满足的功能语义、可靠性不变量与验证证据，作为内置 `EmbeddedDshDriver`（`DshExecutor`）、托管 `HostedAgentDriver`（含 `CodexAdapter` 与 `ClaudeAdapter`）以及后续新增外部/远程执行器的统一验收基线。

每一项均以 **能力定义 | 实现状态 | 测试证据 | 已知限制 / 待验证边界** 四列呈现，仅以可复现测试或源码契约作为状态依据。

---

## 1. 路由、目标解析与并发控制

| 能力定义 | 实现状态 | 测试证据 | 已知限制 / 待验证边界 |
| --- | --- | --- | --- |
| **按单不可变钉死**（工单一旦创建/启动即绑定执行器，后续切换配置不影响存量单） | 已实现（`ExecutionService` 按 `execution_run` 与已运行状态钉死） | `tests/execution-phase1.spec.ts`、`tests/execution-codex-runtime.spec.ts` | 不涉及旧 DSH 工单向 hosted 自动迁移（禁止隐式迁移） |
| **Provider 无关路由与能力协商**（`TargetResolver` + 启动前门禁，不支持的能力拒绝启动） | 已实现（`DefaultTargetResolver` + `negotiateCapabilities` + `AgentHost.handleStart`） | `tests/execution-phase-b.spec.ts` (`R07`)、`tests/execution-claude-runtime.spec.ts` | 当前内置已注册 `CodexAdapter`（`codex`）与 `ClaudeAdapter`（`claude-code`）；第三方远程适配器仍通过 mock `AgentAdapter` 契约验证 |
| **全局槽位配额共享**（`WorkerSlots` 共用 `launch`、`wake`、`person +1` 配额） | 已实现（`EmbeddedDshDriver` 与 `HostedAgentDriver` 共用） | `tests/execution-codex-runtime.spec.ts`、`tests/runtime-concurrency.spec.ts` | — |
| **暂停状态保持 `Later`**（`paused()` 时重排队，不标记 `failed`） | 已实现（入口及锁后检查并抛 `Later`） | `tests/execution-hosted-codex.spec.ts`、`tests/outbox.spec.ts` | — |
| **跨仓部署隔离校验**（启动、恢复与 MCP 控制调用均核验仓库身份） | 已实现（`executionMatchesDeployment` + `ControlToolService.repositoryMatches`） | `tests/execution-boundaries.spec.ts`、`tests/execution-origin-migration.spec.ts`、`tests/execution-codex-runtime.spec.ts` | 尚未构建重启过程中 Mandate 策略实时撤销的全链路 E2E 用例 |

---

## 2. 命令幂等、停止清理与重启恢复

| 能力定义 | 实现状态 | 测试证据 | 已知限制 / 待验证边界 |
| --- | --- | --- | --- |
| **持久命令执行状态与顺序冲突检查**（区分 `accepted/executing/settled/unknown/failed`，拦截非递增 `ordinal`） | 已实现（`ExecutionLedgerStore` + `AgentHost.dispatch/recoverCommands`） | `tests/execution-codex-runtime.spec.ts`、`tests/execution-phase-b.spec.ts` (`R08`) | `HostedAgentDriver.resume()` 目前仅降级 `executing -> unknown`，自动续推 `accepted` 队列仍依赖宿主显式调用 `recoverCommands` |
| **控制调用并发去重与崩溃恢复**（`callId` 绑定 `attemptId/fence/requestDigest`，崩溃遗留 `pending` 收敛为 `unknown`） | 已实现（`Ledger.beginControlCall` + `ControlToolService.inFlight`） | `tests/execution-phase-a.spec.ts` (`R04`)、`tests/execution-codex-runtime.spec.ts` | MCP Bridge 按单次连接生成请求 UUID；模型语义级重复操作仍依赖领域层幂等键 |
| **持久化停止与进程树清理**（`stop()` 入队 `hosted-cancel`，撤销控制调用并终止派生子进程） | 已实现（POSIX 下整组 `kill -pgid` 并置 `groupReaped`；`ownedWork='unknown'` 锁工作区禁双写） | `tests/execution-phase-a.spec.ts` (`R01/R02/R05`)、`tests/execution-codex-runtime.spec.ts`、`tests/execution-hosted-codex.spec.ts` | Windows 上 `taskkill /T /F` 未使用 Job Object，父进程提前退出或自行脱离的孙进程仍可能返回 `ownedWork='unknown'` 并锁定工作区；DSH 子代理生命周期由 `tests/background.spec.ts` 独立覆盖 |
| **配置修订一致性**（Run、StartSpec、AgentRuntime 与真实执行参数保持同源摘要，漂移拒绝启动） | 已实现（`canonicalDigest` + `AgentHost.verifyConfigRevision`） | `tests/execution-phase-b.spec.ts` (`R10`) | 需配合 `runtime.ts` / `DefaultTargetResolver` 使用；关闭 `verifyConfigRevision` 的单测桩可跳过严格校验 |
| **Watcher 所有权与大事件流恢复**（每次 `await` 后复核 fence/Assignment/turnId；启动时按当前委派补读，完整会话仍遍历分页） | 已实现（`HostedAttemptWatcher`、`LedgerReplay`、`ExecutionLedgerStore.readAllEvents`） | `tests/execution-phase-b.spec.ts` (`R09`)、`tests/execution-phase-a.spec.ts`（>500 事件）、`tests/execution-replay.spec.ts`（旧数据、断点、全量对照） | 恢复基准不含远端网络与完整会话投影；单条超长会话仍需单独压测 |

---

## 3. 上下文、输入消费证据与工具安全防线

| 能力定义 | 实现状态 | 测试证据 | 已知限制 / 待验证边界 |
| --- | --- | --- | --- |
| **首次启动上下文、Prompt 热更新与重试防空输入**（`title/assignment/skills/devlog/repliedTo`、`contextUpdate`、`RETRIED`） | 已实现（`hosted/inputs.ts` + `CodexAdapter.formatTurnPrompt`） | `tests/execution-hosted-codex.spec.ts` | Prompt 热更新已由桩进程验证，真实 Codex `exec resume` 多轮上下文遵循度视上游模型表现而定 |
| **输入消费证据 (`consumed`)**（仅模型实际输出或轮次正常完成后标记 `inputsRead`，`turn.started` 后立即 `turn.failed` 不消费） | 已实现（`CodexAdapter` / `ClaudeAdapter` 发射 `consumed` + `syncObservedInputsRead`） | `tests/execution-phase-a.spec.ts` (`R03`)、`tests/execution-hosted-codex.spec.ts`、`tests/execution-claude-runtime.spec.ts` | 历史无 `consumed` 字段的事件仅在 `turn.ended(completed)` 回放或 PR 已合并兜底时兼容标记 |
| **非交互审批与权限/沙箱隔离**（禁用阻塞人工审批，一致透传策略与去敏环境） | 已实现（Codex `-c approval_policy="never"` / `-s`；Claude `--permission-mode` + temp `--mcp-config`；`scrubbedParentEnv` + `agentVariables`） | `tests/execution-codex-runtime.spec.ts`、`tests/execution-claude-runtime.spec.ts` | 依赖宿主进程环境变量脱敏；MCP bearer token 仅写入权限收紧的临时配置 `env`，严禁出现于 CLI `argv` |
| **受控工具防线与凭据隔离**（拦截读取 `stateDir` / `skill-env.json` 与执行 `blockedCommands`） | 已实现（`ControlToolService` 调用 `guardDecision`） | `tests/execution-phase-a.spec.ts`、`tests/guard.spec.ts`、`tests/skill-env.spec.ts` | **关键边界**：`ControlToolService` 约束所有 MCP/宿主工具，但 Codex 原生内置 Shell 工具受 Codex `--sandbox` 限制，不会经过 `ControlToolService.guardDecision` |

---

## 4. 失败口径、超时、可观测性与多模态

| 能力定义 | 实现状态 | 测试证据 | 已知限制 / 待验证边界 |
| --- | --- | --- | --- |
| **`exit 0` 无 `orchestrator_report` 不标完成**（统一上报 `waiting`，保留启动终态失败为 `failed`） | 已实现（`HostedAttemptWatcher` 区分 `waiting` 与 `attempt.terminal` `failed`） | `tests/execution-hosted-codex.spec.ts`、`tests/execution-phase-a.spec.ts` (`R06`) | — |
| **瞬态失败指数退避重跑与硬超时保护**（429/5xx 静默退避 3 次，`maxTurnMs` 强杀进程树） | 已实现（`HostedAttemptWatcher` + `CodexAdapter` 定时器） | `tests/execution-hosted-codex.spec.ts` | — |
| **流式执行记录与分页查询**（思维链、命令行/MCP 合并去重、最新优先游标分页） | 已实现（`AgentHost.readTranscript` + `sliceTranscriptPage`） | `tests/execution-hosted-codex.spec.ts`、`tests/panel-execution.spec.tsx` | — |
| **运行时发现与多模态附件**（CLI 发现、配置解析、入站附件、出站 Markdown 文件/图片） | 已实现（`codex/discovery.ts`、`claude/discovery.ts`、`inbound-media.ts`、`media.ts`） | `tests/execution-codex-runtime.spec.ts`、`tests/execution-claude-runtime.spec.ts`、`tests/execution-hosted-codex.spec.ts` | Windows 原生 `.exe/.cmd` 入口仅作静态规则支持；`ClaudeAdapter` 当前声明 `images: []`，入站图片仍主要由 `Codex` `-i` 与工作区附件路径承载 |

---

## 5. 新增外部 / 远程执行器接入速查

1. **实现 `AgentAdapter` 并声明 `ExecutionCapabilities`**（参考 `../../agent-host/src/providers/codex/adapter.ts`）：
   - 实现 `describe()`（含 `capabilities`）、`probe()`、`open()`、`inspectRecovery?()`；
   - 通过 `negotiateCapabilities` 校验声明能力，不伪造未受约束的能力；非交互模式下禁用阻塞审批并严禁向 CLI 传递空 `stdin`。
2. **复用托管应用层基础设施**：
   - 将控制工具接入 `ControlToolService`（`McpBridge` 或同级鉴权通道），沿用 `scrubbedParentEnv` + `agentVariables` + `workerBin`；
   - 严格通过 `AgentHostServices.emit` 报告 `attempt.started`、`input.evidence`（区分 `process-started` / `turn-observed` / `consumed`）、`progress`、`turn.ended` 与 `ownedWork`。
3. **注册路由与配置**：
   - 在 `src/policy.ts` 与 `src/execution/application/target-resolver.ts` 接入目标解析与真实 `configRevision` 计算；
   - **禁止**绕过 `AgentHost` 直接对外部 CLI 使用共享或静态凭据（远程 Gateway 需复用统一 `ExecutionGateway` 契约，不通过脆弱的 CLI 字符串拼接代管状态）。
4. **通过契约与边界测试后再标记清单**：
   - 必须通过 `execution-phase-a` / `execution-phase-b` / 对应的 adapter 契约测试，方可将对应项更新为“已实现”。
