# 版本与发布单元

## 发布单元

| 发布单元 | 包 | 版本策略 |
| --- | --- | --- |
| Studio | @superagent-studio/studio | 独立公开版本，CLI 为 superagent-studio |
| AgentHost | @superagent-studio/agent-host | 独立公开版本，CLI 为 agent-host |
| Studio 内置 runtime | dsh-superagent | 私有 bundle 版本，随 Studio 打包，不独立发布 |
| 内部契约 | @superagent-studio/contracts | 私有包，不发布 |
| 内部领域核心 | @superagent-studio/core | 私有包，不发布 |

Studio 的 runtime manifest 绑定两个事实：

- studioVersion 是外层 Studio 版本。
- pluginVersion 是归档内 dsh-superagent runtime 版本。

两者不要求字符串相同，但禁止混装来自不同 Studio 版本的 runtime。

## 版本管理

仓库使用根级 Changesets 管理两个公开 npm 包的 semver 意图和 changelog：`@superagent-studio/studio` 与独立的 `@superagent-studio/agent-host`。private contracts/core 和随 Studio 打包的 `dsh-superagent` 不作为独立发布包。

Changesets 只准备版本和变更说明；发布仍要求分别使用 `superagent-studio@vX.Y.Z` 或 `agent-host@vX.Y.Z` 标签，并执行对应工作流的归档检查、SHA256 校验和单次打包。不要调用 `changeset publish` 绕开这些发布边界。完整操作见 [Changesets 版本工作流](changesets.md) 和 [发版指南](releasing.md)。

## 兼容性规则

- 修改 contracts 的序列化字段、事件类型或远程协议时，需要考虑旧 AgentHost 和旧 Studio 的握手行为。
- 修改 runtime manifest、Profile 状态或数据库 schema 时，必须保留更新前快照，并确认旧版本无法误读新格式。
- 修改 DSH 环境变量或旧目录时，先提供迁移和兼容读取，再删除旧名称。
- 升级 DSH 或随包插件时，按[产品与架构蓝图](architecture/superagent-studio-blueprint.md)核对存量 Profile 的启动、会话恢复、嵌入页面、工单续办及执行协议兼容性。
