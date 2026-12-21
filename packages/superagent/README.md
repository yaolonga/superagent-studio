# dsh-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is the SuperAgent orchestration and DSH host bundle adapter. It remains DSH-compatible and retains its package identity, but the official Studio product ships it inside `@superagent-studio/studio` rather than as an independently released plugin. The standalone/source-oriented setup below is for direct DSH compatibility work only; Studio users should install `@superagent-studio/studio` and run `superagent-studio start`.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): direct DSH compatibility, source-mode setup, and troubleshooting; official Studio installation and updates use the Studio package
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source
- [本机和远程 CLI Worker](docs/integrations/cli-workers.md)
- [巡检与故障恢复](docs/integrations/watchdog.md)
- [静默复现分支 CI 失败](docs/integrations/ci-trial.md)

## Development

`pnpm check` runs the typecheck, the tests and the build.

## License

[MIT](LICENSE)
## 当前定位与 runtime 边界

dsh-superagent 是 SuperAgent Studio 当前使用的编排和 DSH 兼容 runtime。它保留 dsh-superagent 包身份和 DSH Profile 兼容字段，但作为私有 bundle 随 superagent-studio 交付，不再作为独立 SuperAgent 插件发布、升级或回滚。

Studio 用户的正式入口是 Studio：

~~~bash
npm install -g @superagent-studio/studio
superagent-studio start
~~~

本 README 中的直接 DSH setup 只用于兼容开发、源码调试和故障排查。AgentHost、contracts 和 core 的通用接口不能依赖 DSH；未来可以由 Studio 原生 runtime 或其他 runtime 替换当前 DSH 适配层。Ticket、Assignment、ExecutionEvent、远程节点协议和 AgentHost 能力契约应保持与具体 runtime 无关。

构建时，dsh-superagent 使用 @superagent-studio/core、@superagent-studio/contracts 和 @superagent-studio/agent-host；AgentHost 的协议与执行器模块会随 SuperAgent 编译产物打包，独立 AgentHost CLI 则由 Studio 的 npm 运行时依赖提供，不再复制到 SuperAgent bundle。dsh-superagent 不拥有 Studio 的控制面状态；Profile、更新、正式 bundle 安装和版本回滚由 Studio 负责。

相关边界说明见：

- [仓库结构与包边界](../../docs/architecture/repository-structure.md)
- [产品术语与命名规则](../../docs/terminology.md)
- [版本与发布单元](../../docs/versioning.md)
