# @superagent-studio/contracts

SuperAgent Studio 的跨包、跨进程和远程连接契约集合。

## 职责

本包定义：

- ExecutionEvent、Attempt、Ticket 和远程运行状态的数据结构
- AgentHost、Execution Hub 与 SuperAgent 之间的握手和控制协议
- Agent 配置、模型测试、Git 策略和环境变量契约
- 需要在 Manager、SuperAgent 和 AgentHost 之间保持一致的解析与校验逻辑

本包不负责执行进程、读取用户配置文件、启动 Agent、渲染 Web 页面或管理 Profile。

## 依赖边界

contracts 是底层包，不能依赖 core、Manager、AgentHost、SuperAgent 或任何 DSH SDK。需要兼容 DSH 时，只能在字段或适配协议中表达兼容事实，不能把 DSH 类型直接引入公共契约。

该包当前为 private，由其他工作区包在构建时使用，不单独发布到 npm。

## 开发

~~~text
pnpm --filter @superagent-studio/contracts typecheck
pnpm --filter @superagent-studio/contracts build
~~~

修改序列化字段、协议版本或枚举值时，需要同时更新使用方和兼容性测试，并记录旧版本的处理方式。
