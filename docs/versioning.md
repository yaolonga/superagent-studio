# 版本与发布单元

## 发布单元

| 发布单元 | 包 | 版本策略 |
| --- | --- | --- |
| Studio | @superagent-studio/manager | 独立公开版本，CLI 为 superagent-studio |
| AgentHost | @superagent-studio/agent-host | 独立公开版本，CLI 为 agent-host |
| Studio 内置 runtime | dsh-superagent | 私有 bundle 版本，随 Studio 打包，不独立发布 |
| 内部契约 | @superagent-studio/contracts | 私有包，不发布 |
| 内部领域核心 | @superagent-studio/core | 私有包，不发布 |

Manager 的 runtime manifest 绑定两个事实：

- managerVersion 是外层 Studio 版本。
- pluginVersion 是归档内 dsh-superagent runtime 版本。

两者不要求字符串相同，但禁止混装来自不同 Studio 版本的 runtime。

## 版本管理方向

当前仓库还没有 Changesets 或同类变更记录机制。建议采用 Changesets 管理公开包的版本和变更说明：

- 只为公开包生成发布版本。
- 私有包的修改通过 workspace 构建和测试验证，不创建独立 npm 发布。
- Manager 与 AgentHost 的变更记录分开，避免独立产品互相升级。
- 影响内置 runtime 的 Manager 变更必须在变更说明中写明 runtime 版本关系。

在 Changesets 正式落地前，发布 PR 必须手工写明包名、旧版本、新版本、兼容风险和回滚方式。

## 兼容性规则

- 修改 contracts 的序列化字段、事件类型或远程协议时，需要考虑旧 AgentHost 和旧 Manager 的握手行为。
- 修改 runtime manifest、Profile 状态或数据库 schema 时，必须保留更新前快照，并确认旧版本无法误读新格式。
- 修改 DSH 环境变量或旧目录时，先提供迁移和兼容读取，再删除旧名称。
- 未来增加 Studio 原生 runtime 时，应新增 runtime 类型或适配器，不把 dsh-superagent 的字段复制进通用领域模型。
