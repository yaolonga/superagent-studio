# 发版指南

## 发布单元与边界

Studio 与配套 SuperAgent 运行包是同一个发布、安装和更新单元；独立 AgentHost 产品继续独立发布。

| 发布单元 | 正式标签 | 发布渠道与内容 |
|---|---|---|
| Studio：`@superagent-studio/studio`，CLI `superagent-studio` | `superagent-studio@vX.Y.Z` | npm + GitHub Release；同一 `.tgz` 内含 Studio 与匹配的 `dsh-superagent` 运行包，AgentHost 通过 npm 运行时依赖提供 |
| 独立 AgentHost：`@superagent-studio/agent-host`，CLI `agent-host` | `agent-host@vX.Y.Z` | 沿用现有独立工作流与发布范围，npm + GitHub Release |

不再创建独立 SuperAgent 插件 Release；原独立插件发布工作流已移除。`dsh-superagent` 包身份与 DSH Profile 兼容状态保留，但不提供独立插件发布、分支升级或回滚流程。Studio 通过固定的包依赖使用 AgentHost CLI；独立 AgentHost 产品的版本与发布范围保持不变。
Studio 打包时会把 workspace 依赖解析为 AgentHost 的具体 npm 版本。如果本次变更提升了 AgentHost 版本，必须先发布并验证该 AgentHost 版本，再发布依赖它的 Studio 包；AgentHost 未变更且当前依赖版本已在 npm 上可用时，可以沿用现有发布顺序。
首次发布依赖该包的 Studio 版本前，如果锁定的 AgentHost 版本尚未出现在 npm，必须先用现有 agent-host 标签发布流程发布这个精确版本。Studio 的 pack smoke 会在隔离 npm 消费者中安装正式依赖，因此会在 AgentHost 缺失时失败。

标签版本必须与对应发布包的 `package.json` 版本完全一致。Studio 的真实 GitHub Release 标签始终保留为 `superagent-studio@vX.Y.Z`，下载任务 `job.to` 只能接收纯版本 `X.Y.Z`，不能把标签当作版本目标。

匹配关系由清单绑定：`studioVersion` 必须等于外层 Studio 包版本，`pluginVersion` 必须等于归档内 `dsh-superagent` 的版本；这不要求两个产品内部的版本号字符串相同。不能拿另一个 Studio 版本或独立分支的运行包替换内置运行包。

## 发布前置条件

- 所有命令从 monorepo 根目录执行，使用根目录固定的 `pnpm@10.33.2` 和锁文件，不依赖旧的平级仓库或 `references/`。
- Studio `prepack` 已自动构建依赖工作区、管理台和运行包。发布工作流不预先重复构建，不重新打包或在 npm 上传阶段再次运行生命周期脚本。
- 在 GitHub 仓库的 `Settings → Secrets and variables → Actions` 配置 `NPM_TOKEN`，赋予对应 npm 包发布权限。保持原有条件：未配置令牌时仍验证归档并创建 GitHub Release，只跳过 npm 上传。
- 发布前由维护者审查工作树、版本与变更说明。以下步骤是维护者确认后手动执行的流程，不自动提交、推送或部署。

## Studio 工作流

[Studio 发布工作流](../.github/workflows/release-studio.yml) 仍仅由 `superagent-studio@v*` 标签触发，依次执行：

1. 验证标签与 `@superagent-studio/studio` 版本一致，在根目录使用固定 pnpm 执行 `pnpm install --frozen-lockfile`。
2. 执行随包运行包隔离测试：`python3 packages/studio/tests/bundled-runtime.test.py`。
3. **仅打包一次**：`pnpm --filter @superagent-studio/studio pack --pack-destination <产物目录>`，由 `prepack` 构建 Studio 与内置运行包。
4. 要求产物目录恰好一个 `.tgz`。将该文件命名为 GitHub 更新器使用的 `superagent-studio-X.Y.Z.tgz`，在隔离目录解包验证包名、版本、`superagent-studio` CLI、服务端入口、网页、初始化脚本、模板和运行包清单；确认 AgentHost 依赖已解析为具体 npm 版本，拒绝 Git、workspace 或本地路径形式的运行依赖。
5. 对解包后的 `package` 目录执行以下命令，校验运行包归档摘要、大小、必要的 SuperAgent 入口、路径及版本绑定：

   ```sh
   python3 packages/studio/scripts/install-bundled-superagent.py --package <解包后的-package-目录> --verify
   ```

6. 为该唯一 `.tgz` 生成 `SHA256SUMS.txt`，并通过 `sha256sum --check SHA256SUMS.txt` 核验。`prepack` 已生成 workspace 声明文件后，再执行 SuperAgent 与 Studio 类型检查；所有检查通过后才允许发布。
7. 有 `NPM_TOKEN` 时，直接使用同一个已验证 `.tgz` 执行 `pnpm publish ... --access public --no-git-checks --ignore-scripts`，不从目录重新打包。
8. 用真实标签创建 GitHub Release，附加**同一个 `.tgz`** 与对应的 `SHA256SUMS.txt`，不另建插件资产。

校验脚本使用 POSIX `fcntl`，应在 Linux、WSL 或 macOS 的 `python3` 下运行。`--verify` 只验证指定包；隔离测试仅使用测试临时目录，两者都不需要启动服务、登录或访问实际运行根。任一打包、测试或校验失败都会阻止后续发布。

### 维护者手动创建 Studio 标签

先更新 Studio 版本及变更说明，完成审查并自行提交后，从 monorepo 根目录创建标签。以下 PowerShell 命令不会部署，但推送标签会触发发布，必须经维护者确认后执行：

```powershell
$version = node -p "require('./packages/studio/package.json').version"
$tag = "superagent-studio@v$version"
git tag $tag
if ($LASTEXITCODE -eq 0) { git push origin $tag }
```

## 安装、更新与开发模式

- 正式包提供已构建的 Studio 与匹配运行包，安装和更新不获取独立 SuperAgent 仓库，不需要客户端 Git 或 pnpm。运行用户项目所需的 Git 不属于 Studio 软件安装依赖。
- 更新前，用户必须停止所有正在运行或有自动恢复意图的 Profile；更新器不得自动停止 Profile 或改写恢复意图，不满足前置条件就拒绝继续。
- 网页与 CLI 都通过启动器切换；只有新版 Studio 与匹配运行包均已就绪才整体提交，启动失败则两者一起回滚。
- CLI `superagent-studio update` 仅准备目标版本；下一次经同一入口执行 `superagent-studio start` 时才切换，不直接覆盖全局 CLI。
- 源码模式在根目录显式执行 `pnpm build`（完整工作区）或 `pnpm studio:build`（Studio 与运行包）；正式自更新不会替换开发运行包。

安装与命令参数见 [CLI 与 npm 分发](../packages/studio/docs/cli.md)。

## 独立 AgentHost 与共享 contracts

[AgentHost 发布工作流](../.github/workflows/release-agent-host.yml) 保持现有独立范围，由 `agent-host@v*` 标签触发；版本校验、构建、测试、npm 令牌条件与发布流程不因 Studio 内置入口而合并。维护者应从 `packages/agent-host/package.json` 读取独立产品版本，使用 `agent-host@vX.Y.Z`，不能用 Studio 标签替代。

`@superagent-studio/contracts` 是内部私有工作区包，构建时内联到独立 AgentHost、Studio 和 SuperAgent 的产物中，无需单独发布到 npm。
