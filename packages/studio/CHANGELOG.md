# @superagent-studio/studio

## 0.3.2

### Patch Changes

- Studio 首次发布到 npm 时使用 `@superagent-studio/studio`，安装后的 CLI 命令仍为 `superagent-studio`。
- 134c324: 本机智能体模型测试改为调用 AgentHost npm 包的公开 CLI，避免在 SuperAgent 运行包中重复复制 AgentHost 命令入口。
- 改善侧边栏折叠按钮的焦点行为，并为尚无项目的工作区提供创建引导。

## 0.3.1

### Patch Changes

- 483ae58: 统一 Studio 产品名称和 CLI 标识，并保留更新配置与服务进程握手的兼容性。
