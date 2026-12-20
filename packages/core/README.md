# @superagent-studio/core

SuperAgent Studio 的宿主无关领域核心。

## 职责

本包承载：

- Ticket、Assignment、Mandate、Engine 和任务生命周期
- 交互、记忆、回复、评估和领域错误
- 不依赖具体控制面、执行节点、Agent CLI 或 DSH 的领域接口

Manager、SuperAgent runtime 和未来的 Studio 原生 runtime 都可以使用这套领域模型。具体的存储、消息来源、Agent 启动和工具桥接由上层适配器提供。

## 依赖边界

core 只依赖 @superagent-studio/contracts。它不能引用 Manager、AgentHost、SuperAgent 的运行时模块，也不能直接调用 DSH、Codex、Claude Code 或其他 CLI。

该包当前为 private，不单独发布到 npm。

## 开发

~~~text
pnpm --filter @superagent-studio/core typecheck
pnpm --filter @superagent-studio/core build
pnpm --filter @superagent-studio/core test
~~~

领域状态和事件发生变化时，应优先保持旧数据和旧事件的读取能力，再由具体宿主决定如何升级持久化状态。
