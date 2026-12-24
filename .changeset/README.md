# Changesets

为会随正式 npm 包交付的改动添加一份 Changeset。运行 `pnpm changeset`，选择受影响的公开包，填写 semver bump 和面向用户的简短说明。

- **推荐日志格式**：`[类型][模块] 面向用户的中文说明`，例如：
  - `[新功能][模型] 新增模型可用性测试按钮`
  - `[改进][工作台] 固定左侧全局导航并优化项目切换器`
  - `[性能改进][监控] 减少跨项目状态轮询频率`
  - `[错误修复][项目] 修正停止未确认时的状态提示`
- 可选类型：`新功能`、`改进`、`性能改进`、`错误修复`、`重要变更`（也兼容 `feat:`、`fix:`、`perf:`、`improve:`）；发布脚本会自动按类型与模块整理成中文 Release 正文，并去掉裸 commit 哈希前缀。未写前缀时仍会按 `major/minor/patch` 和文案关键词自动归类。
- Studio 或其内置 SuperAgent runtime 的可见改动：选择 `@superagent-studio/studio`。
- 独立 AgentHost 的可见改动：选择 `@superagent-studio/agent-host`。
- 同一共享改动影响两个公开产物：分别选择两个包。
- 只影响私有实现、文档或仓库工具且不改变公开产品行为时，不需要创建空的版本记录。

不要为 `@superagent-studio/contracts`、`@superagent-studio/core` 或 `dsh-superagent` 单独发布；这些私有包随使用它们的公开产品构建和打包。

合并的变更记录由维护者通过 `pnpm changeset version` 汇总成包版本和 `CHANGELOG.md`。审查生成结果后本地提交，再从对应包清单读取版本并创建 `superagent-studio@vX.Y.Z` 或 `agent-host@vX.Y.Z` 标签。Studio Release 正文直接取自该版本的 `packages/studio/CHANGELOG.md` Changesets 分组内容，再由 Studio 更新页展示；GitHub 自动生成的提交链接不再替代产品更新说明。发布仍由对应的既有、单次打包校验工作流处理。
