# 010 执行器功能与细节核对清单（Executor Parity Checklist）

本文整理 `dsh-superagent` 中 **Worker 执行器** 需要满足的完整功能与边界细节，用于对照内置 DSH 执行器（`DshExecutor` / `EmbeddedDshDriver`）与本机 Codex 执行器（`HostedAgentDriver` + `CodexAdapter`），并作为后续接入其他本机 CLI（如 Claude Code）或远程执行器的验收基准。

---

## 1. 路由、生命周期与并发控制

| 检查项 | 预期语义与边界要求 | `EmbeddedDshDriver` | `HostedAgentDriver` (`Codex`) |
| --- | --- | --- | --- |
| **按单不可变钉死** | 工单在 `prepare` / `start` 时按配置确定执行器并持久化，后续切换 `executor.driver` 不影响存量/进行中工单 | 已支持（无 `execution_run` 时钉死） | 已支持（`ExecutionService` 按 `execution_run` 锁定） |
| **全局槽位配额共享** | 所有驱动共用同一个 `WorkerSlots`：`launch`（默认 ≤ `maxWorkers`）、`wake`、`person`（允许 `+1` 优先槽位） | 已支持 | 已支持（`slots.running` 合并统计） |
| **异步准备防并发竞争** | 同一工单目录用 `withWorkspaceLock` 互斥执行 `ensureWorkspace`；准备失败可按 `Later` 或 `failed` 汇报 | 已支持 | 已支持 |
| **暂停检查与 `Later` 传播** | 队列阻塞或进入启动时检查 `paused()`，命中则抛 `Later` 让 `Effects` 稍后重放，**绝不能当成 `failed` 结束** | 已支持 | 已补齐（入口与锁后检查 `paused()` 且 `Later` 直接透传） |
| **跨仓部署隔离校验** | `executionMatchesDeployment` 不匹配时立即拒绝启动或工具调用，防跨 Profile 越权修改 | 已支持 | 已支持（`launchQueued` 与 `ControlToolService` 双重校验） |
| **取消与停机清理** | `stop` / `shutdown` 必须先撤销未决控制调用，再终止进程树及其派生子进程，写入终端/取消墓碑事件 | 已支持（含后台 shell/subagent） | 已支持（`revokeAttempt` + `spawnProcessTree.terminate`） |
| **批量取消 Workers 接口** | `cancelWorkers()` 主动取消活跃 Worker（非仅停机 `shutdown`） | 已支持 | 已补齐（`HostedAgentDriver.cancelWorkers` 中止监视、清重试定时器并下发 `cancel`） |

---

## 2. 上下文构建、Prompt 更新与输入语义

| 检查项 | 预期语义与边界要求 | `EmbeddedDshDriver` | `HostedAgentDriver` (`Codex`) |
| --- | --- | --- | --- |
| **首次启动上下文** | 包含 `title`、`assignment`、系统 Prompt（含显式 vs 主动 `Mandate` 约束）、激活的 `skills`、验收标准 | 已支持 | 已支持（`formatTurnPrompt` 首次拼入） |
| **触发器批次与父消息** | 携带 `origin` 触发器、`batchOf` 同批触发器，以及尚未见过的被回复父消息预览 `repliedTo` | 已支持 | 已补齐（`formatInputs` 补入 `repliedTo`） |
| **历史决策与经验先验** | 新建会话首次启动带入近期 `active_decisions`（最多 5 条）和相关 `devlog_priors`（最多 3 条） | 已支持 | 已补齐（`continuity.kind === 'new'` 且 `store.devlog` 可用时注入） |
| **超长文本截断** | 超过 `ASSIGNMENT_CHARS`（1500）的输入使用 `capped(..., inputResource)` 截断并附读取资源路径，节省 Token | 已支持 | 已补齐 |
| **重跑/重试与空输入防护** | 非首次 `Attempt` 若仍为 `new`（未建立原生线程）须重传 `originCards`；走 `resume` 且无新输入时须注入 `RETRIED`/恢复提示，**禁止向 CLI 传空 `stdin`** | 已支持 | 已补齐（`HostedAgentDriver` + `CodexAdapter` 双重兜底） |
| **运行期 Prompt 热更新** | 当用户在控制台修改提示词/技能保存后，运行中会话在下一回合通过 `turn.contextUpdate` 拿到新修订版 | 已支持（`next-model-request`） | 已补齐（`deliverQueued` 比对修订号填充 `contextUpdate`） |
| **追问入站去重与排队** | 运行中收到新 `Input` 不得丢失；`next-turn` 模式下当前回合未结束时抛 `Later` 等本回合结束再续传 | 已支持（`steer`/`followup` 队列） | 已支持（`Later` 等待 + `watcher` 结束后触发 `hosted-delivery`） |

---

## 3. 非交互执行、环境隔离与工具控制桥

| 检查项 | 预期语义与边界要求 | `EmbeddedDshDriver` | `HostedAgentDriver` (`Codex`) |
| --- | --- | --- | --- |
| **非交互审批策略** | 无头/CLI 代理严禁停在“请求人工交互审批”，否则不仅编辑/命令被拒，连宿主工具都会被取消 | 原生函数调用无需 CLI 审批 | 已补齐（`CodexAdapter` 强制 `-c approval_policy="never"`） |
| **沙箱参数延续** | `start` 与 `resume` 子命令都必须一致应用配置好的沙箱级别（如 `workspace-write` / `danger-full-access`） | 宿主沙箱边界 | 已补齐（`exec` 用 `-s`，`resume` 用 `-c sandbox_mode=...`） |
| **父进程环境脱敏** | 禁止把宿主自身大模型 Key / Webhook / 管理器私有 Token 透传给 Worker 子进程，仅注入白名单与工单变量 | 已支持 | 已支持（`scrubbedParentEnv` + `agentVariables` + `workerBin` shim） |
| **控制工具双向校验** | 工具调用仅通过回环 Bearer Token 桥接，宿主侧按 `AttemptRef` 校验 `fence`、`callId` 幂等去重、禁止伪造 `ticket_id`，并在 `await` 后二次校验归属（`POST_AWAIT_REVOKED`） | 原生工具绑 `ticketId` | 已支持（`McpBridge` + `ControlToolService`） |
| **路径与命令防线** | 拦截读取 `stateDir`、`skill-env.json` 等受保护凭据文件，以及执行 `blockedCommands` | 已支持（`guardDecision`） | 已支持（`ControlToolService` 复用 `guardDecision`） |

---

## 4. 失败处理、恢复、监控与 IM 通知闭环

| 检查项 | 预期语义与边界要求 | `EmbeddedDshDriver` | `HostedAgentDriver` (`Codex`) |
| --- | --- | --- | --- |
| **瞬态故障指数退避重跑** | 命中 408/429/5xx 或网络超时等 `transient` 错误时，在原 `Assignment` 内自动退避重试（`15s/30s/60s`，最多 3 次），不直接标 `failed` | 已支持 | 已补齐（`HostedAgentDriver.scheduleTransientRetry` + 可配置基数用于单测） |
| **进程 exit 0 不等于 `ready`** | 未调用 `orchestrator_report` 就正常退出时，只能汇报 `waiting` 并中继主调度，绝不自动完成或合并 | 已支持 | 已支持 |
| **崩溃恢复与只读核查** | 重启后 `reconcile` 严格只读（禁止副作用）：在线程可恢复时走 `native-resumable` 原生会话续跑，否则 `needs-context-rebuild` | 已支持 | 已支持 |
| **退出诊断清晰可见** | 异常非 0 退出且无结构化错误事件时，保留真实 `exitCode` 与尾部 `stderr` 并过滤无关启动噪音（如 `arg0 temp dirs` 警告） | 已支持 | 已补齐（`formatCodexExitFailure`） |
| **硬超时保护 (`maxTurnMs`)** | 单回合进程运行超过预算上限（如 `maxTurnMs`）应主动中断并回收，避免长挂依赖 30 分钟 Watchdog | DSH Turn 超时控制 | 已补齐（`CodexAdapter.submit` 按 `maxTurnMs` 定时强杀进程树并报 `CODEX_TURN_TIMEOUT`） |
| **彻底失败 IM 兜底通知** | 中途重试保持静默；连败卡死在 `person/failed` 或无 `attention` 的 `blocked` 时，主调度可通过 `orchestrator_reply purpose=blocker` 发一次去重说明 | 已支持（共用 `Replies`） | 已支持（共用 `Replies`，单次 report 幂等防刷屏） |

---

## 5. 可观测性、多模态与发现配置

| 检查项 | 预期语义与边界要求 | `EmbeddedDshDriver` | `HostedAgentDriver` (`Codex`) |
| --- | --- | --- | --- |
| **面板流式「执行记录」** | 不仅展示模型自然语言与推理思考（`reasoning`），还展示命令行执行、MCP 工具调用与文件改动摘要 | 已支持（Session 事件流） | 已补齐（`CodexJsonlDecoder` 解码 `command_execution`、`mcp_tool_call`、`file_change`、`web_search` 并映射为 `tool` 角色） |
| **Token / 用量与重试诊断** | 采集每回合用量（`usage`）供后续统计；`readModelRetry` 返回重试诊断 | 已支持 | 已补齐（`usage` 持久化到 `execution_event`，`readModelRetry` 暴露瞬态退避状态 `model_retry`） |
| **运行时发现与热重探** | 独立于管理器，自动发现环境变量 / `PATH` / 默认路径 / `nvm`；若启动时缓存在 `missing`，补装后派单可自动重探 | 不适用（内置） | 已补齐（`runtime.ts` 在 `binary` 缺失时实时回退 `resolveCodexCandidates` 并触发刷新） |
| **入站图片与文件传递** | 将飞书/钉钉下载的用户图片与文件写入工作区 `.dsh-attachments/`，图片通过 `-i <FILE>` 与 `image` 内容块送入执行器模型，文件附路径；工作区跳过 git 跟踪 | 已支持（`Trigger` 卡片附 `.dsh-attachments/` 下载路径） | 已补齐（`downloadTriggerAttachments` 落盘，图片走 `ContentBlock::image` + `codex -i`，文件附路径且写入 `.git/info/exclude`） |
| **出站本地文件/图片上传** | 回复中包含本地路径的 Markdown 图片或文件链接（例如图片语法或 `.md` 文件链接语法，目标为绝对路径）时，钉钉与飞书渠道自动上传真实图片与文件消息 | 已支持（渠道层通用） | 已支持（渠道层通用） |

---

## 6. 新增外部/远程执行器接入步骤速查

1. **实现 `AgentAdapter`**（参考 `src/execution/providers/codex/adapter.ts`）：
   - 实现 `describe()`、`probe()`、`open()`、`inspectRecovery?()`；
   - 确保非交互模式**禁用交互审批**、透传配置沙箱档位、`submit()` 不传空输入、保留异常退出码与末尾诊断；
   - 接入 `startMcpBridge` 或同级控制通道暴露 `ControlToolService`，严格沿用 `scrubbedParentEnv` + `agentVariables` + `workerBin`。
2. **实现事件解码器**（参考 `src/execution/providers/codex/jsonl.ts`）：
   - 至少输出 `thread`、`turn.started`、`assistant.text`、`progress`（区分 `reasoning` / 命令 / 工具调用）、`turn.completed`、`turn.failed`、`warning`。
3. **注册到 `AgentRegistry` 与配置模式**：
   - 在 `src/policy.ts` 的 `ExecutorSettingsSchema` 注册 `driver` 选项及专属配置段；
   - 在 `src/execution/application/execution-service.ts` 接入驱动路由并在 `src/app/runtime.ts` 绑定 `resolveRuntime`。
4. **过完本清单第 1～5 节每一行与契约测试**：
   - 重点验证：**exit 0 无 report → `waiting`（非 `ready`）**、`pause` → `Later`、幂等重复发令、过期 `fence` 拒绝、取消清进程树、`retry` 非空输入、跨仓隔离拦截。
