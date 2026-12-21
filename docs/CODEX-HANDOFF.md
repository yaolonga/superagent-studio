# Codex 交接说明

> 本文面向接手 `superagent-studio` 的 Codex 或其他开发代理。它说明当前唯一开发入口、发布边界、常用验证方式和接手时必须先确认的事项。

## 1. 先记住这几条

1. **唯一开发根目录是 `仓库根目录`。** 构建、测试、运行和发布都从这个 monorepo 根目录执行，使用仓库固定的 `pnpm@10.33.2`。
2. `references/` 只是从旧仓库导入的只读基线和历史参考，**不要直接在其中开发或修复代码**。旧的平级 checkout 也不再是当前实现入口。
3. Studio 的正式 npm 包是 `@superagent-studio/studio`（CLI：`superagent-studio`）。它携带版本匹配的 `dsh-superagent` 运行包，并通过 npm 运行时依赖调用 AgentHost 公开 CLI；不再为 SuperAgent 插件创建单独的发布、升级或回滚流程。
4. `@superagent-studio/agent-host` 仍是独立产品，拥有独立的 CLI、版本和发布工作流。Studio 依赖它用于本机 Agent 模型测试，不把它复制进 `dsh-superagent` runtime。
5. **不要自动 `git push`、打标签、发布 npm/GitHub Release、部署远端服务器或重启用户环境。** 这些动作必须在用户明确确认后执行。

## 2. 工作区包职责

| 路径 | 包/职责 |
|---|---|
| `packages/contracts` | 共享协议、远端通信、Git 策略、环境和 Agent 配置契约；构建时内联到其它产物，不单独发布。 |
| `packages/studio` | SuperAgent Studio 管理台、Execution Hub、`superagent-studio` CLI、正式包打包和自更新。 |
| `packages/superagent` | `dsh-superagent` 编排层、执行路由、DSH 兼容和运行包构建；随 Studio 正式包交付。 |
| `packages/agent-host` | 独立 AgentHost 运行时、管理 CLI/Web UI、provider 适配器和远端节点能力；仍可独立发布。 |
| `references/` | 旧仓库的只读基线和历史对照，不是实现目录。 |

正式 Studio 包的匹配关系由清单约束：`studioVersion` 必须等于外层 Studio 包版本，`pluginVersion` 必须等于归档内 `dsh-superagent` 运行包版本；两者不要求字符串相同，但不能混装不同 Studio 版本的运行包。

## 3. 接手后的第一轮检查

不要先假设工作树干净，也不要先重置、`checkout`、`stash` 或删除别人留下的改动。建议从仓库根目录执行：

```powershell
git status --short
git diff --stat
git diff -- README.md docs/CODEX-HANDOFF.md
pnpm --version
node --version
```

当前工作区已经包含多包源码、测试、工作流和文档的未提交改动；这份交接文档不代表这些改动都属于同一个功能，也不代表它们已经全部验证。接手者应先按用户当前目标阅读 `git diff`，只修改任务范围内的文件。

上一项端口转发工作已在工作区加入：

- `packages/studio/src/server/services/port-forwarder.ts`
- `packages/studio/tests/port-forwarder.test.ts`
- `packages/studio/src/server/index.ts` 的启动/停止集成
- `packages/studio/docs/cli.md` 的使用说明

该转发器默认关闭，只有显式开关且绑定具体的非 loopback 网卡地址时才启用；它是透明 TCP 转发，不提供额外鉴权或来源过滤。此前专项测试、Studio typecheck 和新增文件的 Biome 检查已通过，但这些改动仍是未提交工作树的一部分，接手时应重新查看差异和按当前基线复核，不能把它当作已发布版本。

## 4. 常用命令

所有命令从 monorepo 根目录运行：

```powershell
# 安装依赖（按根锁文件）
pnpm install

# 全工作区构建；范围较大，只有需要时运行
pnpm build

# 构建 Studio、随包运行包和相关 Studio 产物
pnpm studio:build

# 启动/停止源码模式 Studio
pnpm studio:start
pnpm studio:stop

# 构建并后台启动 Studio
pnpm studio:build:start

# 构建独立 AgentHost（会先构建 contracts）
pnpm agent-host:build

# 为当前系统构建并重启本机后台 AgentHost
pnpm agent-host:build:start

# 启动已构建的本机 AgentHost
pnpm agent-host:start

# Studio 与 AgentHost Hub 联调测试
pnpm hub:test

# 按包做类型检查
pnpm --filter @superagent-studio/studio typecheck
pnpm --filter dsh-superagent typecheck
```

不要为了“看起来完整”盲目执行全量 `pnpm test` 或全量构建。先根据改动选择最小相关验证，再在需要时扩大范围。PowerShell 5.1 中不要使用 `&&`/`||` 链接命令；使用 `; if ($LASTEXITCODE -eq 0) { ... }`。

## 5. 文档地图

- [根 README](../README.md)：产品边界、包布局、统一分发和最短本地开发入口。
- [CLI 与 npm 分发](../packages/studio/docs/cli.md)：安装、启动、监听地址、Studio 内置运行包、更新和 Windows/WSL 端口转发。
- [Execution Hub](../packages/studio/docs/execution-hub.md)：Hub、节点和执行路由相关说明。
- [Profile 恢复](../packages/studio/docs/profile-recovery.md)：Profile 生命周期、恢复意图及相关守护边界。
- [Studio 发布流程](../packages/studio/docs/release-workflow.md)：Studio 包的项目内发布流程和检查点。
- [Windows 与 WSL 本地开发](../packages/superagent/docs/windows-wsl.md)：源码构建、开发运行包、代理和 server 63 的显式部署边界。
- [发版指南](./releasing.md)：Studio 与独立 AgentHost 的正式发布单元、标签、打包、校验和回滚约束。
- [SuperAgent README](../packages/superagent/README.md)：运行包、DSH 兼容和源码包说明。
- [AgentHost README](../packages/agent-host/README.md)：独立 AgentHost 产品与 CLI 说明。

`discuss/`、评审记录和历史发布资料适合追溯决策背景，不是当前操作手册。若历史资料与现行源码、根 README 或上述指南冲突，以当前源码和现行指南为准，并在改动说明中写清楚冲突。

## 6. 更新、Profile 和持久化状态的硬约束

### 正式 Studio 更新

- `superagent-studio update` 只下载、校验并准备版本；下一次经同一个 `superagent-studio start` 入口启动时才切换。
- 更新前必须由用户停止所有正在运行或具有自动恢复意图的 Profile。更新器不得自动停止 Profile，也不得清除或改写恢复意图。
- 启动器必须确认新版 Studio 和匹配的 `dsh-superagent` 运行包都已就绪后再整体提交；任一启动失败都要恢复两者旧版本。
- 如果更新涉及数据库或其它持久化状态迁移，回滚时必须同时恢复与旧运行时代码兼容的更新前快照；不能让旧代码打开更新后新 schema 的状态。
- 源码模式使用根目录 `pnpm build` 或 `pnpm studio:build`；正式自更新不得替换开发工作树里的运行包。

### 远端连接、转发和 server 63

- Profile 的 remote listener、连接开关和凭据继续由现有 Orchestrator 配置管理；不要在通用 Studio UI 复制出第二套 Profile 配置。
- Studio 内置端口转发默认关闭，必须显式启用并绑定具体私网网卡 IP；不要把透明转发器默认绑定到 `0.0.0.0`，也不要把它描述成鉴权层。
- `packages/superagent/scripts/build-and-deploy.ps1` 的 `-CheckOnly` 只做隔离构建验证；普通执行可能重启本地 AgentHost，`-RestartProfile` 可能重启 Profile，`-DeployServer63` 才会触发 server 63 部署。部署前必须拿到用户明确确认。
- 文档或聊天中不要把“源码已集中、正式包已统一”写成“所有运行中的机器已经迁移”。远端 63、Windows AgentHost、Studio 服务和旧安装的实际状态必须通过当次检查确认。

## 7. 正式发布边界

Studio 正式发布使用 `superagent-studio@vX.Y.Z` 标签，标签版本必须与 `packages/studio/package.json` 一致；GitHub Release 和 npm 发布使用同一个已验证 `.tgz`。发布前应按 [发版指南](./releasing.md) 执行随包隔离测试、单次 `pnpm pack`、解包验证、运行包清单校验和 `SHA256SUMS.txt` 校验。独立 AgentHost 使用自己的 `agent-host@vX.Y.Z` 标签和工作流。

发布是维护者确认后的手动动作。Codex 只能准备修改、运行验证并报告结果，除非用户在当前任务中明确授权，否则不要执行：

- `git push`、创建或推送标签；
- `npm publish`、创建 GitHub Release 或上传发布资产；
- `-DeployServer63`、SSH 远端更新、systemd 重启；
- 生产/用户机器的 Profile 停止、重启或数据迁移。

## 8. 交接完成标准

接手者在开始下一项开发前，应至少做到：

- 确认自己位于 `仓库根目录`，没有误用 `references/` 或旧平级仓库；
- 阅读与任务相关的包 README 和文档，而不是把历史讨论当作现行规范；
- 保存并理解接手前 `git status --short` 和目标文件 `git diff`；
- 选择与改动范围匹配的测试、typecheck 或构建，并记录未运行的检查；
- 在最终报告中区分“代码/文档已修改”“本地已验证”和“远端/发布尚未执行”；
- 等待用户测试和明确确认后，再进行推送、发布、部署或服务重启。

本文件本身只是一份交接说明，不构成远端已部署、旧版本已卸载或发布已完成的证明。
