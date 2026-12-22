# @superagent-studio/studio

## 0.4.0

### Minor Changes

- e3ee839: 从 Studio 和 SuperAgent 的节点卡片通过已有直连或 Hub 通道打开只读 AgentHost 管理页，查看节点状态、智能体和归属范围内的工作区，无需开放远端管理端口。
- 59004f5: Studio 和项目面板可通过已有直连或 Hub 连接管理 AgentHost 智能体。节点按连接授权执行默认值、模型测试和 CLI 管理，受保护的连接还支持 CLI 登录和模型 Provider 配置。现有连接默认只读。
- d8b2c86: 在服务器配置页面新增端口转发设置，支持选择网卡、配置目标地址和端口范围，并展示当前监听状态、端口失败原因及环境变量覆盖提示。配置保存后由用户重启 Studio 应用，默认保持关闭。

### Patch Changes

- 3c4043b: 修正 AgentHost 关闭会话时误写为 Studio 停止的原因；工作区识别新旧关闭记录，已结束工单不再显示正常清理告警，同时保留执行失败和停止未确认提示。
- 069271e: 修正 Windows 上的 AgentHost 安装包校验，停止将已废弃的自动合并阈值迁入 SuperAgent 提示词。
- e195c1b、79ed583: 统一标签页选中样式，帮助中心按问题展开，优化模型页高度和项目未启动、启停中的面板显示。
- 更新运行时依赖：`@superagent-studio/agent-host@0.3.0`。

## 0.3.2

### Patch Changes

- Studio 首次发布到 npm 时使用 `@superagent-studio/studio`，安装后的 CLI 命令仍为 `superagent-studio`。
- 134c324: 本机智能体模型测试改为调用 AgentHost npm 包的公开 CLI，避免在 SuperAgent 运行包中重复复制 AgentHost 命令入口。
- 改善侧边栏折叠按钮的焦点行为，并为尚无项目的工作区提供创建引导。

## 0.3.1

### Patch Changes

- 483ae58: 统一 Studio 产品名称和 CLI 标识，并保留更新配置与服务进程握手的兼容性。
