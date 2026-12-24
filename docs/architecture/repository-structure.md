# 仓库结构与包边界

本文约定 SuperAgent Studio monorepo 的包职责、依赖和发布边界。产品目标、能力差距和阶段验收见 [产品与架构蓝图](superagent-studio-blueprint.md)。

## 设计原则

- Studio 统一管理多个项目。每个受管项目使用独立的 DSH Profile，由 DSH 加载 SuperAgent 编排插件。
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
| dsh-superagent | 运行在 DSH 中的项目编排、来源、执行路由和插件面板 | private，随 Studio 交付 | contracts、core、agent-host 及 DSH 运行时 |
| @superagent-studio/studio | Studio 控制面、Profile、Execution Hub、CLI、打包和更新 | 公开 npm 包 | 编译时使用并内联 contracts，随包携带匹配 runtime |

AgentHost 目前同时被作为独立产品和 SuperAgent 的运行时库使用。它不依赖 Studio 或 SuperAgent，但 dsh-superagent 会引用它的运行时模块。这是当前有意保留的边界，不能在文档中写成“AgentHost 与 SuperAgent 完全无关”。如果以后运行时库和独立产品的职责继续膨胀，再评估拆出私有 agent-runtime 包。

## 依赖方向

~~~mermaid
flowchart LR
  Contracts["@superagent-studio/contracts"] --> Core["@superagent-studio/core"]
  Contracts --> AgentHost["@superagent-studio/agent-host"]
  Core --> SuperAgent["dsh-superagent"]
  AgentHost -. "源码依赖，构建时内联" .-> SuperAgent
  Contracts --> SuperAgent
  Contracts --> Studio["@superagent-studio/studio"]
  Studio -. "打包匹配 runtime" .-> SuperAgent
  Studio -->|"npm 运行时依赖：模型测试 CLI"| AgentHost
~~~

现行源码不得引入以下反向依赖：

- contracts 不得依赖 core、Studio、AgentHost、SuperAgent 或 DSH SDK。
- core 不得依赖 Studio、AgentHost、SuperAgent 或 DSH SDK。
- AgentHost 不得依赖 Studio 或 SuperAgent。
- Studio 不得把 DSH Session、DSH CLI 或 AgentHost 内部实现当成领域对象。
- 任何包不得从 references/ 导入代码。

## 项目宿主与执行边界

DSH 是项目的正式运行宿主。Studio 负责 Profile 创建、启停、守护、跨项目查询和共享资源管理。每个 Profile 运行自己的 DSH 服务，由 `dsh-superagent` 装配 Core 的 Engine、项目存储、总管会话和执行驱动。选择本机 CLI 或远端 AgentHost 改变 Worker 的执行位置，项目编排仍在原 Profile 中。

- 页面按业务归属维护。Studio 提供跨项目视图和管理入口，通过 [ProjectFrame](../../packages/studio/src/web/app/ProjectFrame.tsx) 与 [面板协议](../../packages/contracts/src/studio-panel.ts) 复用 DSH 会话和插件项目页。
- 项目内的接单、授权、委派、审查和交付由 SuperAgent 与 Core 处理。Studio 的 Execution Hub 提供节点注册、发现和通道中继。直连和 Hub 接入共用执行协议。
- Core 用领域接口隔离宿主细节，Contracts 承载跨边界数据。`dsh-superagent` 包名、bundle 路径、DSH 环境变量与 Cordis patch ID 由集成层维护兼容。

## 运行状态与发布状态

- Studio 是多项目控制面，也是配套 SuperAgent 运行包的正式发布入口。
- dsh-superagent 不单独发布、升级或回滚；它作为匹配版本的 runtime 随 Studio 交付。
- AgentHost 仍保留独立 npm 包、CLI、版本和发布流程。
- contracts、core 和 dsh-superagent 保持内部包身份，除非另有版本策略决策。
- 更新 Studio 时，外层 Studio 和携带的 runtime 必须作为一个事务准备、校验和回滚。

## 新模块的准入规则

新增包或目录前需要回答：

1. 它属于领域、协议、控制面、运行时还是独立产品？
2. 它依赖哪些层，是否产生反向依赖？
3. 它是否需要独立发布？
4. 它的配置和状态由哪个包拥有？
5. 它是否把 DSH、某个 CLI 或某个平台暴露成通用概念？

如果只是为了复用少量类型，应优先扩展 contracts，不要直接引用 Studio 或 AgentHost 的内部文件。
