# @superagent-studio/core

SuperAgent Studio 的宿主无关领域核心。

## 职责

本包承载：

- Ticket、Assignment、Mandate、Engine 和任务生命周期
- 交互、记忆、回复、评估和领域错误
- 不依赖具体控制面、执行节点、Agent CLI 或 DSH 的领域接口

每个受管项目由 DSH 加载 `dsh-superagent` 插件，插件装配本包的 Engine，并提供存储、消息来源、Agent 启动和工具桥接。领域接口让工单规则可以独立测试。产品分工见 [SuperAgent Studio 蓝图](../../docs/architecture/superagent-studio-blueprint.md)。

## 依赖边界

core 只依赖 @superagent-studio/contracts。它不能引用 Studio、AgentHost、SuperAgent 的运行时模块，也不能直接调用 DSH、Codex、Claude Code 或其他 CLI。

该包当前为 private，不单独发布到 npm。

## 开发

~~~text
pnpm --filter @superagent-studio/core typecheck
pnpm --filter @superagent-studio/core build
pnpm --filter @superagent-studio/core test
~~~

领域状态和事件发生变化时，应优先保持旧数据和旧事件的读取能力，再由具体宿主决定如何升级持久化状态。
