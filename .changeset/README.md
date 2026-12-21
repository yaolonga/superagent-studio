# Changesets

为会随正式 npm 包交付的改动添加一份 Changeset。运行 `pnpm changeset`，选择受影响的公开包，填写 semver bump 和面向用户的简短说明。

- Studio 或其内置 SuperAgent runtime 的可见改动：选择 `@superagent-studio/studio`。
- 独立 AgentHost 的可见改动：选择 `@superagent-studio/agent-host`。
- 同一共享改动影响两个公开产物：分别选择两个包。
- 只影响私有实现、文档或仓库工具且不改变公开产品行为时，不需要创建空的版本记录。

不要为 `@superagent-studio/contracts`、`@superagent-studio/core` 或 `dsh-superagent` 单独发布；这些私有包随使用它们的公开产品构建和打包。

合并的变更记录由维护者通过 `pnpm changeset version` 汇总成包版本和 `CHANGELOG.md`。审查生成结果后本地提交，再从对应包清单读取版本并创建 `superagent-studio@vX.Y.Z` 或 `agent-host@vX.Y.Z` 标签。发布仍由对应的既有、单次打包校验工作流处理。
