# Changesets 版本工作流

Changesets 记录公开包的 semver 意图和用户可读变更摘要。它负责准备版本和 changelog；npm 包、GitHub Release、归档验证和发布标签继续由既有独立工作流负责。

## 参与版本管理的包

| 包 | Changesets 行为 | 正式发布入口 |
| --- | --- | --- |
| `@superagent-studio/studio` | 记录 Studio 版本和 changelog | `superagent-studio@vX.Y.Z` |
| `@superagent-studio/agent-host` | 记录 AgentHost 独立版本和 changelog | `agent-host@vX.Y.Z` |
| `dsh-superagent` | 忽略；代码随 Studio 归档交付 | 不单独发布 |
| `@superagent-studio/contracts`、`@superagent-studio/core` | 忽略；构建时内联或随消费者打包 | 不单独发布 |

`@superagent-studio/studio` 与 `@superagent-studio/agent-host` 不属于固定版本组。单个 Changeset 只提升它列出的产品；若当前积累的 Changeset 同时涉及两个产品，`pnpm changeset version` 会一起准备两份版本，但之后仍可以按两个产品各自的 tag 和发布工作流独立发布。不要用 Changesets 的通用 publish 命令代替既有 pack-once 流程。

修改 contracts/core 时，要按最终打包影响为 Studio 和/或 AgentHost 添加 Changeset。修改 `packages/superagent` 中的产品行为或内置 runtime 时，只为 `@superagent-studio/studio` 添加 Changeset，因为 runtime 只随 Studio 交付。纯内部重构、测试和不影响公开产品的仓库文档无需虚构 patch。

## 为 PR 记录变更

在仓库根目录执行：

~~~powershell
pnpm changeset
~~~

选择包和变更等级：

- `patch`：向后兼容的修复、文案或兼容性修正。
- `minor`：新增向后兼容的用户功能。
- `major`：需要用户迁移或会破坏现有用法的变更。

写清用户看到的结果。内部重命名、测试文件名和实现细节不适合作为 changelog 内容。提交生成的 Markdown 文件，让它随功能 PR 一起审查和合并。

推荐按「类型 + 模块」书写，方便发布脚本和 Studio 更新弹窗直接生成分类日志：

~~~md
---
"@superagent-studio/studio": minor
---

[新功能][工作区] 新增工作区执行器健康状态展示。
~~~

支持的类型前缀：`新功能`、`改进`、`性能改进`、`错误修复`、`重要变更`（兼容 `feat:` / `improve:` / `perf:` / `fix:`）。发布时 `packages/studio/scripts/release-notes.mjs` 会自动去除 commit 哈希前缀并按类型、模块输出中文 Release 正文；未加前缀的旧记录会按 semver 等级和关键词自动归类。

## 准备版本

合并待发布的功能 PR 后，在 `dev` 上检查待处理记录：

~~~powershell
pnpm changeset:status
~~~

维护者确认一个发布批次后执行：

~~~powershell
pnpm changeset:version
~~~

该命令只改版本和 changelog，不打 tag、不上传包，也不发布 Release。逐项审阅 `packages/studio/package.json`、`packages/agent-host/package.json` 和对应 `CHANGELOG.md`，确认 semver、说明与运行包边界正确，再本地提交版本准备结果。不要用 `changeset publish` 或自动 publish action。

如果一个准备批次同时提升了 Studio 和 AgentHost，分别按包中写入的版本建立正式标签；一个产品的 tag 不会代替另一个产品的发布。tag 必须在包含相应版本 commit 的历史中指向该 commit，现有 release workflow 会再次核对 tag 与 package.json。标签创建/推送和实际发布由维护者单独决定，本工作流不会自动执行。

## 检查与边界

CI 在所有构建中运行 `pnpm changeset:status`，解析已有记录并允许没有发布批次的提交。Pull request 还会比较 PR base 与变更分支：Studio、AgentHost、SuperAgent runtime 以及共享 contracts/core 的实现改动，必须有 Changeset 声明对应公开包。共享 contracts 要同时声明 Studio 和 AgentHost；core 与 SuperAgent runtime 随 Studio 发布。包清单的版本号单独变化不会触发要求，依赖或其它清单字段变化会触发。纯测试和仓库文档改动无需 Changeset。

规则由 scripts/check-changesets.mjs 实现，并由 scripts/check-changesets.test.mjs 覆盖包归属、清单版本变化和 frontmatter 解析。CI 对 PR 使用 GitHub 事件中的 base commit 计算变更，避免把目标分支已有的文件算进当前 PR。

配置位于根 `.changeset/config.json`。`baseBranch` 设为 `dev`，`privatePackages.version/tag` 关闭，`ignore` 防止私有包被加入发布计划。依赖升级的内部 workspace 范围按 Changesets 的 patch 规则维护；公开发布清单仍以两个公开包各自的 package.json 和发布 workflow 为准。

首次引入该流程不回溯转换现有未提交功能，也不根据当前工作树生成补发 Changeset；变更作者应在后续 PR 中按实际公开影响补充记录。
