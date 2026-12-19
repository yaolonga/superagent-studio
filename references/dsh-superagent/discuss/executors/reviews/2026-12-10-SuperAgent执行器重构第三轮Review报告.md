# SuperAgent 执行器重构第三轮 Review 报告

## 1. 结论

本次更新 `9aa3ac7` 修复了第二轮的一些缺口：Runtime 已调用命令恢复入口；图片不再默默交给不支持的 Adapter；本机 Provider 配置移入 Catalog；增加了 subagent 设置，并尝试改善 Windows CLI/进程树处理。五组执行器测试共 29 项通过，类型检查通过。

但本轮仍有 **三个 P1**：内置 Codex/Claude 的运行配置摘要算法不一致，Hosted 启动在打开 Agent 前会以 `CONFIG_MISMATCH` 失败；命令恢复能直接重放已接纳的 start，但没有和领域 Assignment/effect 状态协调，随后 `resume()` 可再启动同一 Ticket，造成并发 workspace writer；恢复还直接执行旧 StartSpec，没有重新核验当前暂停、Ticket/Assignment、仓库 origin 和 Mandate 授权。Windows 进程树清理仍有一个已复现的 P1：父进程正常退出、子进程另行脱离并关闭标准流时，宿主报告 `confirmed-stopped`，子进程实际仍存活。

Claude 的图片输入还会静默截断到五张，并把整个 turn 标成已消费，属于 P2。Provider Catalog 与 subagent 的主要扩展问题已有明显改善，不沿用上一轮已经解决的旧评论。

## 2. 审查基线

| 项目 | 结果 |
| --- | --- |
| 仓库 | `H:\projects\AI\dsh-superagent-prototype-verify` |
| 分支 | `feat/execution-driver-phase1` |
| HEAD | `9aa3ac78c81b97dc6d074b6d307eec601ac9f0a7` |
| 本轮变更 | `d8421cf..9aa3ac7`，29 个文件，约 +977/-405 行 |
| 验证 | `pnpm typecheck` 通过；5 个执行器测试文件 29 项通过 |
| 额外 UI 测试 | 包含 jsdom 的测试入口无法启动 Vitest worker，报缺少 `is-potential-custom-element-name`；没有安装依赖 |
| 工作区已有修改 | `package.json`、`.spec-workflow/` 和 `discuss/executors/reviews/`；均保留 |
| 本次操作 | 只读源码审查和测试，写独立 Review 文档；未改业务代码、未提交或合并 |

这里的“已复现”是指本轮用当前实现和本机进程/配置结构实际验证；其他问题按代码路径能否直接推导标记。测试覆盖通过不代表未覆盖的真实启动路径已经正确。

## 3. P1 问题

### R17 · P1 · 内置 Provider 的配置摘要必然不一致，Codex 与 Claude Hosted 启动均被拒绝

**状态：源码确认，并已按实际配置对象验证两种内置 Provider 的摘要结果。**

证据：

- `src/execution/providers/registry.ts:15,54`：Runtime 的 `configRevision` 用普通 `JSON.stringify()` 计算摘要。
- `src/execution/application/target-resolver.ts:171`：计划端用递归排序属性的 `canonicalDigest()` 计算相同字段。
- `src/app/runtime.ts:198-199`：AgentHost 配置启用 `verifyConfigRevision: true`。
- `src/execution/agent-host/host.ts:314-324`：Runtime 与计划摘要不同则写终态 `CONFIG_MISMATCH`，不会调用 `adapter.open()`。

按默认 Settings 和各自 Provider options 重算，Codex 的计划/Runtime 摘要分别为 `fddb8287…` / `5907e045…`，Claude Code 为 `016f5175…` / `8544625b…`；两组都不相等。原因是 TargetResolver 对对象键排序后哈希，而 Registry 按属性插入顺序序列化。Phase B 的 FakeProvider 测试自己用 `canonicalDigest()` 构造 Runtime revision，因此没有覆盖内置 Catalog 的生产实现。

**影响：** 在当前 `9aa3ac7` 中，即使本机 CLI 和认证均正常，Codex/Claude Hosted start 也会在 spawn 前失败；后续可能不断由 Ticket/effect 重试或进入失败报告。

**建议：** 把纯 canonical digest 放在两者共用的无循环依赖模块，计划端和 Runtime resolver 必须调用同一个函数。新增测试用 `createBuiltinLocalProviderCatalog()` 与真实 `DefaultTargetResolver` 配对，并通过 `AgentHost` 的 `verifyConfigRevision` 检查；分别覆盖 Codex 与 Claude。

### R18 · P1 · 恢复 accepted start 后，pending Ticket 可能再创建第二个执行尝试

**状态：由新增恢复控制流可直接推导；新增测试没有真实 pending Ticket/effect 场景。**

触发路径：

1. `src/app/runtime.ts:378-382` 先执行 `executor.recover()`，之后才 `executor.resume()`，最后启动持久 effects。
2. `src/execution/agent-host/host.ts:273-275` 在 `recoverCommands()` 直接重放 accepted start。`handleStart()` 会 `saveAttempt()`，然后打开并提交初始 turn，但不会更新领域 Assignment 为 running，也不会把 Ticket inputs 标记为 delivered。
3. 正常启动流程要等 dispatch 返回后才调用 `assignmentStarted`/`inputsDelivered`：`src/execution/application/hosted-driver.ts:630-635`。因此崩溃在“命令已 accepted、handler 未开始”窗口时，恢复后 Ticket 仍可能保持 pending。
4. `HostedAgentDriver.resume()` 对 pending Assignment 和已有 Run 会再次 `start()`：`src/execution/application/hosted-driver.ts:268-272`。
5. 新 launch 在 `launchQueued()` 只拒绝 `ownedWork === 'unknown'`，没有检查同 Ticket 是否已有 active/still-running attempt：`src/execution/application/hosted-driver.ts:477-483`。它可以创建新 fence 和第二个 CLI；旧 CLI 的本地文件写入并不会因为其 MCP 工具权限过期而停止。

此外，`tests/execution-phase-b.spec.ts` 新增恢复测试构造的是空 Ticket/effects stub，没有模拟待启动的 pending Ticket，因此没覆盖正常 Runtime 时序。

**影响：** 两个 Worker 可能同时写同一工作区。Fencing 只能挡住旧 Worker 的宿主控制工具调用，不能阻止已启动进程直接改文件。

**建议：** 将 accepted command 恢复和 Ticket/Assignment 状态、输入交付、持久 launch effect 做一次原子对账。对恢复出的 active attempt 应沿用该 Attempt 并挂上 watcher；发现现存 active writer 时，绝不分配新 fence/新进程。只有完成 stopped/unknown 判定和授权校验后才决定重启。

**验收：** 用真实 `Store`/`Effects` 创建 pending Assignment 与 queued hosted-launch，注入“dispatch 已 accepted、handler 未开始”崩溃，重启 Runtime；最终只能有一个活跃 Attempt，输入只交付一次，同一 workspace 不能同时有两个 writer。

### R19 · P1 · 恢复命令绕过当前任务授权、仓库 origin 与暂停状态校验

**状态：已确认恢复重放与正常启动的校验边界不一致。**

证据：

- `src/app/runtime.ts:378` 在调用 `resume()` 前直接恢复命令。
- `src/execution/agent-host/host.ts:263-275` 恢复时只检查 execution ledger 的 current fence，然后直接执行持久命令。
- `src/execution/agent-host/host.ts:283-329` 的 `handleStart()` 使用持久化 StartSpec 调 `resolveRuntime()`/Adapter，但 AgentHost 配置没有当前 Ticket、Deployment、暂停状态或 Mandate 验证接口。
- 对比正常路径 `src/execution/application/hosted-driver.ts:460-467`：会检查 closing、paused、当前 live Ticket/Assignment 和唯一仓库 origin，再建立执行计划。

**触发条件：** start 命令已持久 accepted、尚未运行时，宿主停止；随后操作者暂停 Profile、取消/结束 Ticket、撤销授权，或把 Profile 切换到另一个仓库；新 Runtime 仍会先按旧 spec 恢复 CLI。Runtime config revision 校验只比 Provider 运行选项，不能替代仓库身份和领域授权检查。

**影响：** 旧 Assignment 有机会在当前授权或仓库已经改变后继续运行。控制工具的后续拒绝无法撤销 CLI 对 workspace 的原生读写能力。

**建议：** 恢复 start 前向应用层请求当前 Ticket/Assignment/Deployment/Settings，确认仍 live、当前仓库唯一 origin 一致、Mandate 仍授权、未暂停且配置兼容；否则将 accepted start 置为取消/拒绝/人工对账状态。恢复 `cancel` 应仍允许在 paused 状态执行。

**验收：** 对恢复前 Ticket 被取消、Profile pause、仓库 origin 改变、策略版本或 Mandate 失效分别故障注入，确保 CLI 不启动、工作区不产生写入，状态有明确审计结果。

### R20 · P1 · Windows 进程树仍可能“确认停止”但留下 detached 后代

**状态：本轮在 Windows 上实际复现。**

证据：

- `src/execution/agent-host/process-tree.ts:116-118`：Windows 直接子进程 `close` 后，无论 descendants 是否仍存活，都将 `groupReaped` 设为 true。
- `src/execution/agent-host/process-tree.ts:150-151`：后续 `terminate()` 遇到该标记直接返回 `confirmed-stopped`。
- 当前 `tests/execution-phase-b.spec.ts` 的 R15 只启动一个 Node 进程并终止，没有 descendant；未验证“父进程自然退出、后代不继承 stdio”的场景。

**复现：** 用当前 `spawnProcessTree` 启动父 Node。父进程启动一个 `detached: true`、`stdio: 'ignore'` 的孙进程并打印其 PID，随后父进程自然退出。待 `proc.exited` 后调用 `proc.terminate(100)`，得到 `confirmed-stopped`；Windows `tasklist` 同时显示孙进程仍在运行。测试脚本随后手动 kill 孙进程，未留下后台进程。

新增实现只在父进程 exit 后，孙进程仍持有父 stdout/stderr 时触发 `forcedPipeDestroy` 和 `taskkill`。若孙进程关闭或不继承这些 pipe，`close` 正常发生，仍会误设已回收。

**影响：** CLI 可留下脱离父进程的开发服务器、shell 或工具进程，继续改写 Ticket 工作区；系统会释放槽位或允许下一个 Worker 进入同一个目录。

**建议：** Windows 下使用可以追踪整个进程树的所有权机制（如 Job Object），或在无法确认完整树时返回 `unknown`，不要将直接子进程 `close` 当作整树停止证据。增加上述 detached descendant fixture，检查关闭前后实际 PID 存活状态。

## 4. P2 问题

### R21 · P2 · Claude 超过五张图片会被静默截断，却记录整个输入为 consumed

**状态：由代码直接确认。**

证据：`src/execution/providers/claude/adapter.ts:262` 对所有 image block 执行 `.slice(0, 5)`；但同文件 `emitConsumed()` 在 `:344-350` 把该 turn 的全部 input IDs 标成 `consumed`，且 `turn.completed` 会调用它（`:417-420`）。

一条包含六张图片的消息会只把前五张编码成 Claude 图像块，第六张没有传入 CLI；回合完成后，该 Ticket input 仍可能被视作已读、已消费。文本中出现本地路径不等于图片送达。Codex 适配器也有相同的五张截断行为（`src/execution/providers/codex/adapter.ts:112`），因此应作为共享输入限制处理。

**建议：** 若 Provider 限制为五张，在送达前检查图片数并明确拒绝超限输入；或者按每条输入的实际送达情况分别记录消费证据。至少测试 0、5、6 张边界，保证多余图片不会静默丢失。

## 5. 上一轮问题状态更新

| 上轮问题 | 本轮状态 |
| --- | --- |
| 命令恢复 API 未进入 Runtime | 已接线，但引出 R18/R19/R22，尚未形成安全的恢复闭环 |
| 图片输入没有显式能力检查 | 已新增 turn 级检查；Claude 现声明并传递图片；五张以上仍有 R21 |
| Provider 解析硬编码 | `LocalProviderCatalog` 收敛了 Settings options 与 Runtime resolver；测试 FakeProvider 能通过自定义 Catalog 接入。仍属内置注册表，当前 Runtime 只注册 Codex/Claude；若要让独立第三方在部署时注册，还需应用装配层扩展入口 |
| subagent 默认不可配置 | 已加入 Profile 设置；Claude 可传 disallowed tools，Codex 声明 uncontrolled 时选择禁止会由能力协商拒绝。此项不再列为新缺陷 |
| Windows 进程树确认 | 有改善，但 detached/no-stdio descendant 仍可被误判为已停止，见 R20 |
| 历史 read fallback | 已限制为 Attempt 没有任何 consumed 事件时再采用 legacy fallback；本轮不重复列为缺陷 |

### R22 · P2 · Runtime shutdown 没有等待正在执行的 startup recovery

**状态：代码路径存在时序竞态，未作为本轮测试失败观察到。**

证据：

- `src/app/runtime.ts:378` 在 `initialize()` 中 `await executor.recover()`；`stop()`/`shutdown()` 不等待 `ready` 或该恢复 Promise（`:395-405`）。
- `src/execution/agent-host/host.ts:334-350` 在 `await adapter.open()` 返回后无论 Host 是否已 `closed`，仍写入 `sessions` map 并 `submit(initialTurn)`。
- `src/execution/agent-host/host.ts:603-613` 的 `shutdown()` 先设置 `closed=true`，然后只遍历调用时已有的 sessions。

若 stop 与慢速 `adapter.open()` 交错，shutdown 可能在 session 进入 Map 前完成；稍后 `open()` 返回，恢复代码仍提交任务，可能在 Store 关闭后写 ledger 或遗留子进程。现有 CLI adapter 的 open 路径包含启动 MCP bridge 和临时资源操作，不能假定瞬时完成。

**建议：** Runtime 保留 recovery Promise 并让 shutdown 等待/取消它；AgentHost 检查 closed/lifetime，`open()` 返回后若已关闭就立即 cancel/close，不得 submit 或追加数据库事件。使用延迟返回的 Fake Adapter 做关闭竞态测试。

## 6. 本轮做对的改进

- Runtime 现在先等待 `ExecutionService.recover()` 再调用 hosted resume；恢复入口不再只是孤立 API。
- 对图片能力在 dispatch/start 和 follow-up 路径做了显式检查；Claude 已开始走 JSON 图像内容，而不是只给本地路径文本。
- Provider-specific runtime/options 解析从 Runtime 中的 Codex/Claude 条件分支移到 `LocalProviderCatalog`，未知 Provider 的普通选择会失败关闭。
- subagent 策略进入 Profile 配置和设置历史；Claude 可依据要求屏蔽 Agent/Task 工具，Codex 不支持时按 uncontrolled 能力拒绝。
- Hosted 的错误分类器不再从 `executor/dsh.ts` 导入，减弱了 Hosted 对 DSH 实现模块的耦合。
- `hosted-driver.ts` 的提示文案已改为通用 Agent，不再错误显示 Codex。

## 7. 验证记录

- `pnpm typecheck`：通过。
- `execution-phase-a`、`execution-phase-b`、`execution-hosted-codex`、`execution-codex-runtime`、`execution-claude-runtime`：5 个文件、29 项通过。
- UI/settings 测试进程因依赖树缺少 `is-potential-custom-element-name` 无法启动；未安装或改动依赖。
- 配置摘要：依据源码的两种摘要算法，对默认 Codex/Claude options 计算得到两组均不相等的 SHA-256；未启动真实 Agent。
- Windows 进程树：已用 detached/no-stdio 后代验证 `terminate()` 返回 confirmed-stopped 后孙进程仍存活；测试结束时已清理孙进程。
- `9aa3ac7` 上新增的 Phase B 测试虽然通过，但 FakeProvider Runtime 使用与规划侧相同的 `canonicalDigest()`，没有捕捉内置 Catalog 的摘要算法差异；R15 进程树测试只测单个进程；Recovery 测试使用空 Ticket 与 effects stub，未捕获 Ticket/effect 双重启动。

## 8. 建议整改顺序

1. 统一 Provider runtime/config digest 算法，并用真实 Codex/Claude Catalog 契约测试确认 Hosted start 能通过校验（R17）。
2. 恢复 accepted command 时协调领域 Ticket/Assignment 和 effects；对 active recovered attempt 复用原 attempt，不得新建第二个 writer（R18）。
3. 恢复前重新验证当前 Ticket、Mandate、唯一仓库 origin、Profile 配置和暂停状态（R19）。
4. 修复 Windows 进程树所有权确认，并用 detached descendant 测试验证 unknown/confirmed-stopped 分界（R20）。
5. 对 Claude/Codex 图片数量做显式限制与准确消费记录（R21）。
6. 将 startup recovery 纳入 Runtime 的生命周期管理，关机时取消或等待恢复与慢速 open 收敛（R22）。
7. 再完成完整跨平台测试和 Provider Catalog 装配扩展评估；不要以当前 29 项测试通过作为上述未覆盖风险已解决的依据。
