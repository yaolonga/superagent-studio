# @superagent-studio/agent-host

## 0.3.0

### Minor Changes

- e3ee839: 从 Studio 和 SuperAgent 的节点卡片通过已有直连或 Hub 通道打开只读 AgentHost 管理页，查看节点状态、智能体和归属范围内的工作区，无需开放远端管理端口。
- 59004f5: Studio 和项目面板可通过已有直连或 Hub 连接管理 AgentHost 智能体。节点按连接授权执行默认值、模型测试和 CLI 管理，受保护的连接还支持 CLI 登录和模型 Provider 配置。现有连接默认只读。

### Patch Changes

- 3c4043b: 修正 AgentHost 关闭会话时误写为 Studio 停止的原因；工作区识别新旧关闭记录，已结束工单不再显示正常清理告警，同时保留执行失败和停止未确认提示。

## 0.2.1

### Patch Changes

- 102dd7f: 统一 AgentHost CLI 与产品文案，并补齐独立包导出和发布校验。
