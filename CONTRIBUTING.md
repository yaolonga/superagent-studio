# 贡献指南

## 工作入口

唯一的开发、构建、测试和发布入口是仓库根目录 H:\projects\AI\superagent-studio。references/ 只读，不能在那里修改实现。

仓库使用根锁文件和 pnpm@10.33.2。PowerShell 5.1 命令不要使用 && 或 ||，需要使用分步命令和 $LASTEXITCODE 判断。

## 改动范围

开始前先执行 git status --short 和 git diff --stat。

保留已有未提交修改，不使用 reset、checkout、stash 或 clean 清理工作树。只修改当前任务所需文件，并在提交前按文件审查差异。

涉及 DSH 的改动先判断它属于：

- 用户界面名称
- 通用领域或远程协议
- 当前 DSH 兼容运行时
- 旧安装迁移兼容

只有第一类可以直接按产品术语清理；其他类别需要兼容性说明。

## 文档要求

包 README 至少说明职责、入口、依赖、运行状态目录、构建/测试和发布边界。架构规则放在 docs/architecture/，术语放在 docs/terminology.md，版本和发布规则放在 docs/versioning.md、docs/changesets.md 与 docs/publishing.md。

会改变公开 Manager 或独立 AgentHost 产品的功能 PR 应按 `docs/changesets.md` 添加 Changeset。SuperAgent runtime 随 Manager 一起交付；私有 contracts/core 不独立发布。Changesets 只准备版本和 changelog，不能替代两个正式标签触发的产物验证与发布工作流。

## 验证要求

根据修改范围运行最小必要检查：

- 类型或接口变化：目标包 typecheck
- 构建入口变化：目标包 build
- 行为变化：相关包测试
- 公开包元数据变化：pack、解包入口检查和最小 smoke test
- 文档变化：Markdown 结构、相对链接和 git diff --check

不要为了验证文档变更启动 Profile、替换 runtime、部署远端服务器或重启生产服务。

## 发布和远端操作

默认不执行 git push、tag、npm publish、GitHub Release、远程部署、Profile 重启或生产服务重启。需要这些操作时，先给出目标、影响范围和回滚方式，等待明确授权。
