# 原型当前源码审查与优化建议

## 审查范围和结论

- 审查日期：2026 年 12 月 4 日。
- 原型路径：`H:/projects/AI/dsh-superagent-prototype-verify`。
- 审查基线：`dev` 分支，`f0c0369`。
- 本次只读原型，未修改源码、配置或运行实例。复现使用虚构凭据、内存 mock 和临时目录。
- 以下 P1 建议在正式开放通用代码库功能前修复；P2 建议随后完成。
- 每一项的“已复现”仅表示隔离条件下验证对应行为，不代表真实 Gitea 或 WSL 部署链路验证。

## P1：凭据处理

### F01：主模型读取配置会得到原始凭据

位置：[resources.ts:164](H:/projects/AI/dsh-superagent-prototype-verify/src/app/resources.ts:164)、[settings.ts:135](H:/projects/AI/dsh-superagent-prototype-verify/src/app/settings.ts:135)。

`settings/<block>` 资源原样序列化 `Settings.block()`，Source config 中的 Gitea `token` 和钉钉 `clientSecret` 未脱敏。该资源在主 Session 的资源列表中公开，主模型读取设置即可让凭据进入模型上下文和会话记录；Worker 的直接读取被正确拒绝。

已复现：通过实际 `readResource` 读取 `settings/source:github`，返回文本包含虚构 PAT。

建议：在 Source 字段描述中统一标识 secret；面板与模型读取都返回“已配置”等状态；服务端提供显式替换/删除语义，普通保存保留原值。只把输入框改成密码框不能修复模型读取路径。

### F02：配置历史和浏览器草稿会复制原始凭据

位置：[settings-history.ts:36](H:/projects/AI/dsh-superagent-prototype-verify/src/app/settings-history.ts:36)、[views/settings.ts:35](H:/projects/AI/dsh-superagent-prototype-verify/src/app/views/settings.ts:35)、[draft.tsx:146](H:/projects/AI/dsh-superagent-prototype-verify/src/client/draft.tsx:146)。

轮换 PAT 后，配置历史将旧、新值作为普通字段的 `from/to` 返回并展示。通用草稿还会把整个 config 的 `base/value` 写入 `sessionStorage`，因此只编辑轮询间隔也会持久保存已下发的凭据。Gitea token 和钉钉 clientSecret 的字段元数据目前仍为普通 `text`。

已复现：内存 Store 轮换虚构 PAT 后，`policyHistory()` 响应同时包含旧、新值。

建议：历史只展示“凭据已设置/替换/删除”；GET 不返回原值；secret 输入和普通可持久化草稿分离。修复时同时考虑已保存历史和浏览器旧草稿的兼容处理。

### F03：Gitea API 包装器把 PAT 放入 curl 的命令行参数

位置：[environment.ts:126](H:/projects/AI/dsh-superagent-prototype-verify/src/infra/environment.ts:126)。

生成的 `gitea-api` 使用 `curl -H 'Authorization: token ...'`，令牌进入子进程 argv；命令虽然不在用户输入中显式包含 PAT，进程查看或诊断采集仍可获取该参数。

已复现：实际调用 `writeEnvironment` 生成包装器，用 Git Bash 和只打印参数的 mock curl 执行，确认虚构 PAT 出现在 curl argv，且部署子路径正确保留。

建议：用宿主 HTTP 请求或通过标准输入向 curl 传递请求配置，避免在 argv 中携带凭据；凭据载体保持受限权限，不把值写进错误日志。

## P1：换库后的身份与执行边界

### F04：GitHub 换库仍复用事件 ID 和 Thread

位置：[trigger.ts:22](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/github/trigger.ts:22)、[trigger.ts:40](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/github/trigger.ts:40)、[repo/index.ts:168](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/index.ts:168)。

GitHub 的 Thread 仍使用裸编号，Issue/CI ID 未包含仓库，`originMeta` 也不保存 GitHub 仓库身份；scope 对无 origin 的事件直接接受。

已复现：`old/repo` 和 `new/repo` 的 Issue #12 产生相同事件 ID 和相同 Thread。换库后，新事件可能被当成旧事件去重，新评论可能沿旧 Thread 的订阅关联历史工单。

建议：新事件、Thread 和游标均按平台、站点、仓库建立范围；旧裸编号只在保存的 URL 能证明同仓库时兼容读取。继续保留 `source:github` 等既有持久 ID。

### F05：恢复和消息投递绕过仓库身份校验

位置：[dsh.ts:550](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:550)、[assignments.ts:85](H:/projects/AI/dsh-superagent-prototype-verify/src/core/assignments.ts:85)、[dsh.ts:337](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:337)。

`resume()` 计算 `matchesDeployment`，但 running 分支不使用；已 settled 的 Assignment 如有待投递输入，会直接进入 delivery。`deliverQueued()` 和最终发送时的 `deliverInput()` 都未检查部署身份。

已复现：旧 GitHub `old/repo` 的 running/waiting 工单在 deployment 改成 Gitea `new/repo` 后，delivery handler 仍调用 `sessions.prompt` 唤醒旧 Worker。

建议：在恢复、投递最终发送和自动重试入口复用统一执行身份检查，不能只保护 pending launch。

### F06：IM 发起的工单没有冻结执行仓库身份

位置：[repository-origin.ts:14](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/repository-origin.ts:14)、[dsh.ts:447](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:447)。

飞书、钉钉工单的 `ticketMatchesDeployment()` 固定通过。换库后，旧工单目录只要存在就跳过 prepare，导致新 API/凭据和提示词对应新仓库，工作区与 Git remote 却仍对应旧仓库。

已复现：新 Gitea deployment 下，来源为飞书的旧工单仍以旧目录调用 `sessions.ensure()`，prepare 未执行。

建议：把接收来源和执行仓库分别建模，在创建 Execution 时冻结仓库身份；新仓库使用独立 Profile 和历史，旧工单不能自动带入新执行环境。

### F07：PR 认领仅凭同号判断“来源 PR”

位置：[pull.ts:59](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/github/pull.ts:59)。

`claimPull()` 的 `started` 只检查 Source 名、`isPr` 和数字编号，未比较原始触发的仓库 origin。

已复现：工单来自 `old/repo` PR #12，当前部署为 `new/repo`；提交新仓库其他人的 PR #12，仍成功调用 `bindThread`。这条错误的来源判断也绕过账号和工单分支要求。

建议：来源 PR 必须同时匹配平台、站点和仓库，自动按分支匹配也应排除执行身份不符的工单。

## P1：目录校验与轮询一致性

### F08：首次目录校验失败，显式重试可以绕过校验

位置：[dsh.ts:269](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:269)、[dsh.ts:447](H:/projects/AI/dsh-superagent-prototype-verify/src/executor/dsh.ts:447)。

`verifyDirectory()` 只在 prepare 内执行。目录因 local `credential.helper` 等配置被拒绝后仍存在，下一次 launch 看到目录存在便跳过 prepare 和验证。

已复现：第一次 Git 配置检查返回 local `credential.helper` 并正确拒绝；不改变目录或配置重试，校验次数仍为一次，`sessions.ensure()` 已执行。

建议：每次启动 Session 前验证现有目录，并用明确成功状态判断 prepare 是否完成。这里的问题是拒绝后的校验可绕过，并非要求自动删除失败 prepare 留下的非空目录。

### F09：取消 Gitea 轮询后仍推进游标，未读通知可能永久遗漏

位置：[gitea/index.ts:61](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/gitea/index.ts:61)、[gitea/index.ts:199](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/gitea/index.ts:199)。

循环中收到 abort 只 `break`，后续仍提交全局 `gitea-since` 并报告 ready。

已复现：通知列表含 #1、#2，接收 #1 评论时取消，#2 没有读取，但新游标已写入。重启后，#2 的旧通知/评论落在新 since 之前；没有订阅或全库观察补读时会遗漏。

建议：取消必须阻止本轮游标提交；分段进度与失败项目应明确记录。补整轮取消测试，不能只测试单次 HTTP 请求取消。

### F10：首次开启 Gitea 观察会回灌旧事件

位置：[gitea/index.ts:46](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/gitea/index.ts:46)、[gitea/index.ts:104](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/gitea/index.ts:104)。

没有游标时默认从 14 天前读取，观察流直接使用该 since，缺少 GitHub 分支已有的每种观察开关启用时间。

已复现：首次开启 `observeIssues` 时，昨天创建且未 @ 智能体的 Issue 被接收，违背表单“从打开的时候开始，不读以前的”说明。允许名单与自动评估启用时，会将历史内容送进候选流程。

建议：各观察种类分别保存 started 和游标；关闭时重置基线，重开时从启用时间开始，CI 同样处理开关基线。

## P2：后续完善

### F11：单个通知失败阻断整轮独立工作

位置：[gitea/index.ts:63](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/gitea/index.ts:63)。

已复现：第一个通知的 Issue API 返回 404，第二个通知、观察流、工单 PR 和订阅讨论均未执行。持续失败的单项会造成其他工作长期饥饿。

建议逐项捕获失败，维护重试和放弃策略，在其他可读项目处理完后汇总 health；复用 GitHub 轮询已有的失败隔离思想。

### F12：Commit statuses 尚未分页

位置：[gitea/client.ts:245](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/gitea/client.ts:245)、[gitea/read.ts:33](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/gitea/read.ts:33)。

已复现：第一页成功状态同时声明有下一页，客户端仍只发一次请求。后续页失败 context 可能遗漏，导致漏报失败或错误的恢复事件。

建议复用通用分页器，完成后再按 context 取最新状态；测试第二页包含仍有效失败的情况。

### F13：上层模型读取没有继续传递取消信号

位置：[github/read.ts:16](H:/projects/AI/dsh-superagent-prototype-verify/src/sources/repo/github/read.ts:16)，同文件的 Gitea checks、read 和 conversation 路由亦有同类问题。

已复现：`Commands` 已取消，调用 `readRepositoryPath` 仍发出 signal 未取消的 Gitea 请求并返回成功。底层客户端已有 30 秒超时，缺口在上层入口传递。

建议统一提供带 lifetime/调用方 signal 的 provider reader，测试通过实际模型读取入口取消，而非仅直接调用客户端。

### F14：新增 Executor 配置缺少审计记录

位置：[settings-history.ts:68](H:/projects/AI/dsh-superagent-prototype-verify/src/app/settings-history.ts:68)。

已复现：只改变 `reviewGate`、`watchdogMinutes`、`worktreeTtlDays` 后，历史 `changes` 为空，界面显示“没有更改”。

建议补结构化变更记录和中文文案，逐项测试审核门切换、关闭看门狗或工作区清理的情况。

## 已修复，不再沿用的旧结论

- SSH remote rewrite 现在用 `rewriteBase` 保留部署子路径，已有对应测试；凭据 helper 使用 origin 本身不等于 rewrite 丢子路径。
- Issue 评论已调用通用分页器；50+1 条 mock 确认请求两页并取到 51 条。
- Gitea 客户端已有外部取消与单次 30 秒超时，仍存的是 F09/F13 的上层缺口。
- Gitea 事件、Thread 和 CI 状态已有站点及仓库范围；旧裸编号兼容读取会核验 URL/origin。
- Gitea 本地已订阅讨论已有独立轮询。
- 旧仓库 pending Assignment 的 resume 和最终 launch 已有身份拦截；剩余边界见 F05/F06/F07。
- Provider 表单已通过 `visibleWhen` 隔离条件字段，保存栏已有换库警示。
- 旧 GitHub 配置缺省 provider 已规范化；settings 异步校验前后双重 revision 检查存在且相关测试通过。
- 未安装 Source 的存量配置和 Policy 仍保留；此次未确认新的 cleanup 并发删除缺陷。

## 架构与兼容建议

- 将 `src/executor/dsh.ts`（约 697 行）的工作区准备/验证与恢复/投递分别提取模块，让执行身份检查覆盖所有入口。
- `src/client/locales.ts`（约 802 行）可按模块组织，`src/app/migration.ts`（约 624 行）可继续按数据版本拆迁移。遵循现有 UI，不需要重设计。
- 通过已有 Settings/状态响应提供构建 commit 和功能事实，帮助 Manager 区分源码升级、实例待重启和能力已生效，避免只凭未变化的 semver 或猜测能力。无需变更 `source:github`、`policy.sources.github`、`health.github`、overlay 和 `github-watch` 等兼容 ID。
- 修复顺序建议：凭据读取与历史 → 统一执行仓库身份及目录验证 → 轮询游标/观察基线 → 单项失败隔离、CI 分页和配置审计。

## 验证结果与边界

- `npm run typecheck`：通过。
- 原生 Windows 全量 `npm test`：70 个测试文件中 59 个通过、11 个失败；1239 项测试中 1185 项通过、54 项失败，另有 17 个未处理错误。失败中可见缺少 POSIX `sh/env/sleep`、符号链接 EPERM、Unix 权限位和 Windows 路径分隔符问题，也有超时；没有把全部失败一概当成新增业务缺陷，不能声称全量通过。
- Settings/draft/panel-source 聚焦测试：3 文件、31 项通过。
- Repository origin 聚焦测试：5 项通过；现有测试未覆盖本报告中恢复投递等旁路。
- Gitea 筛选测试：3 文件、6 项通过、5 项跳过；隔离 mock 另验证分页、游标取消、观察基线和失败隔离。
- 未运行会覆盖 `lib/` 的构建，未访问用户实际运行实例进行写操作，未验证真实 Gitea/WSL 全链路。
- 审查结束时原型 `git status --short --branch` 仅显示 `## dev`，工作树干净。
