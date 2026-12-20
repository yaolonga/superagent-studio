# 仓库结构与包边界

本文是 SuperAgent Studio monorepo 的架构边界说明。它描述当前实现和未来运行时可替换方向，不要求本仓库永久依赖 DSH。

## 设计原则

- SuperAgent Studio 是产品，DSH 是当前可选的兼容运行时。
- 领域模型和跨进程协议不能依赖某个具体 Agent SDK、CLI 或宿主实现。
- 包之间采用单向依赖；底层包不能反向引用控制面或执行节点。
- references/ 只保存历史基线，不参与构建、测试、发布，也不能被现行源码引用。
- 运行状态放在 ~/.superagent-studio 等运行根中，不能把源码工作树当成运行数据目录。

## 工作区包

| 包 | 当前职责 | 发布属性 | 允许的直接依赖 |
| --- | --- | --- | --- |
| @superagent-studio/contracts | 执行事件、远程协议、Git 策略、Agent 配置和跨进程数据契约 | private | zod 等纯协议依赖 |
| @superagent-studio/core | Ticket、Assignment、Engine、交互、记忆和领域错误等宿主无关能力 | private | @superagent-studio/contracts |
| @superagent-studio/agent-host | 独立 AgentHost 产品：执行节点、CLI、Web 管理台、Provider 和远程连接 | 公开 npm 包 | @superagent-studio/contracts |
| dsh-superagent | SuperAgent 编排、执行路由和当前 DSH 兼容运行时 | private，随 Studio 交付 | contracts、core、agent-host 及 DSH 运行时 |
| @superagent-studio/manager | Studio 控制面、Profile、Execution Hub、CLI、打包和更新 | 公开 npm 包 | 编译时使用并内联 contracts，随包携带匹配 runtime |

AgentHost 目前同时被作为独立产品和 SuperAgent 的运行时库使用。它不依赖 Manager 或 SuperAgent，但 dsh-superagent 会引用它的运行时模块。这是当前有意保留的边界，不能在文档中写成“AgentHost 与 SuperAgent 完全无关”。如果以后运行时库和独立产品的职责继续膨胀，再评估拆出私有 agent-runtime 包。

## 依赖方向

~~~mermaid
flowchart LR
  Contracts["@superagent-studio/contracts"] --> Core["@superagent-studio/core"]
  Contracts --> AgentHost["@superagent-studio/agent-host"]
  Core --> SuperAgent["dsh-superagent"]
  AgentHost --> SuperAgent
  Contracts --> SuperAgent
  Contracts --> Manager["@superagent-studio/manager"]
  Manager -. "打包匹配 runtime" .-> SuperAgent
  Manager -. "携带 AgentHost CLI 入口" .-> AgentHost
~~~

现行源码不得引入以下反向依赖：

- contracts 不得依赖 core、Manager、AgentHost、SuperAgent 或 DSH SDK。
- core 不得依赖 Manager、AgentHost、SuperAgent 或 DSH SDK。
- AgentHost 不得依赖 Manager 或 SuperAgent。
- Manager 不得把 DSH Session、DSH CLI 或 AgentHost 内部实现当成领域对象。
- 任何包不得从 references/ 导入代码。

## Runtime Backend 边界

当前 dsh-superagent 是 DSH 兼容运行时，未来可以增加 Studio 原生运行时或其他运行时。通用领域层应只依赖 Runtime 抽象和 contracts：

~~~text
SuperAgent domain/core
        ↓
Runtime interface and execution contracts
        ├── dsh-compatible runtime (current)
        ├── studio-native runtime (future)
        └── external runtime (future)
~~~

dsh-superagent 包名、bundle 路径、DSH 环境变量和 Cordis patch ID 是当前兼容边界，不代表未来产品的永久名称。新的通用接口、Manager UI 和用户文档不能把 DSH 写成唯一运行方式。

## 运行状态与发布状态

- Manager 是 Studio 的控制面和正式发布入口。
- dsh-superagent 不单独发布、升级或回滚；它作为匹配版本的 runtime 随 Manager 交付。
- AgentHost 仍保留独立 npm 包、CLI、版本和发布流程。
- contracts、core 和 dsh-superagent 保持内部包身份，除非另有版本策略决策。
- 更新 Manager 时，外层 Studio 和携带的 runtime 必须作为一个事务准备、校验和回滚。

## 新模块的准入规则

新增包或目录前需要回答：

1. 它属于领域、协议、控制面、运行时还是独立产品？
2. 它依赖哪些层，是否产生反向依赖？
3. 它是否需要独立发布？
4. 它的配置和状态由哪个包拥有？
5. 它是否把 DSH、某个 CLI 或某个平台暴露成通用概念？

如果只是为了复用少量类型，应优先扩展 contracts，不要直接引用 Manager 或 AgentHost 的内部文件。
