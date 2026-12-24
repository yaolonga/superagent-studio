# 产品术语与命名规则

本文约束用户可见文案、包说明、配置字段和兼容标识的命名。目标是让 SuperAgent Studio 的产品名称与 DSH 兼容层清楚分离。

## 产品术语

| 推荐名称 | 用途 |
| --- | --- |
| **SuperAgent Studio** | 整体产品、控制台和正式发行单元 |
| **AgentHost** | 执行节点产品、CLI 和 Web 管理台 |
| **SuperAgent runtime** | Studio 随包交付的项目编排运行包，由 DSH 在各 Profile 中加载 |
| **Execution Hub** | 共享执行节点的注册、发现与通道中继服务，工单路由由项目内 SuperAgent 决定 |
| **Profile** | Studio 管理的项目运行配置 |
| **内置执行器** | 普通用户界面中对默认执行器的称呼 |

## DSH 兼容术语

下面的名称属于技术协议或兼容边界，可以保留：

- dsh-superagent 包名、bundle 目录和 Cordis patch ID
- DSH_HOME
- DSH_SUPERAGENT_*
- DSH_WORKER_MCP_*
- DSH Profile、DSH CLI 和 DSH 版本检查
- @deepseek-ai/* 依赖
- .dsh-* 旧运行目录以及 DSH_SAM_ROOT 等迁移别名

这些名称必须在文档中说明它们的范围。它们不能成为 Ticket、Assignment、ExecutionEvent、Runtime interface 等通用领域对象的命名依据。

## 用户界面规则

- DSH AgentHost 应显示为 AgentHost。
- 普通的“内置 DSH”应优先显示为“内置执行器”或“Studio 运行时”。
- 环境变量、诊断信息、迁移提示和兼容错误可以显示 DSH 原名，以便用户定位问题。
- DeepSeek、OpenRouter 等作为服务商示例时保留其真实名称；它们不是产品品牌残留。
- 新增页面、菜单、卡片和标题不得把 DSH 当作 Studio 或 AgentHost 的品牌前缀。

## 旧名称处理

历史路径、旧包名和兼容目录不做无计划的全局替换。清理前必须确认：

1. 是否会影响已有 Profile、runtime manifest 或凭据目录。
2. 是否需要读取旧配置并迁移到新字段。
3. 是否要保留旧环境变量作为一个版本周期的别名。
4. 是否需要在升级失败时恢复旧格式。

references/ 和 discuss/ 中的历史链接可以保留，但应被视为归档资料，不得作为现行产品名称的依据。
