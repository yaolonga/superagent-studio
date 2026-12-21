# 本机和远程 CLI Worker

插件和独立 AgentHost 共用 27 种外部 CLI 的执行器目录。Codex 和 Claude Code 沿用各自的原生适配器，下面 25 种工具通过 [ACP 标准输入输出协议](https://agentclientprotocol.com/protocol/transports) 接入。原来的内置 DSH 仍是默认选择。图标是随插件打包的本地 SVG 标识。

## 浏览智能体与节点

1. 在实际运行 Worker 的环境中安装所需 CLI，用启动插件或 AgentHost 的系统账户完成登录。在 WSL 里运行插件时，「本机节点」指该 Linux 环境。要使用 Windows 上的 CLI，可在 Windows 运行独立 AgentHost。
2. 在插件的执行设置中，打开「浏览智能体与节点」下的「本机节点」，点击「重新检测全部 CLI」查看可用智能体。本机执行无需另起服务，后台首次接单也会按需探测。
3. 使用远端时，按 [AgentHost 配置说明](../agent-host.md) 建立直连或通过 SuperAgent Studio Hub 连接。在「远程节点」展开目标机器，查看该节点报告的智能体。跨机继续用已有连接，ACP 只连接执行机与本地子进程。登录信息和 CLI 安装留在执行机上。

切换标签、展开节点、查看智能体和刷新探测都无需保存，也不会改变派工。编辑模型参数或连接配置后需要保存。

在 AgentHost 管理页刷新执行器列表，或从同一台电脑访问 `GET /api/providers`。命令行可运行 `node lib/agent-host.js providers --config <配置文件>` 读取相同的 JSON 列表，无需启动节点。节点只向直连客户端及 Hub 发布本机发现可用的项目。修改服务进程的环境变量后需要重启该进程，Hub 在节点重新注册时更新目录。

在执行节点上设置 `DSH_SUPERAGENT_<大写目录 ID>_BIN` 可指定程序的绝对路径。例如 `DSH_SUPERAGENT_GEMINI_BIN` 指向 Gemini CLI。Windows 使用 `.exe` 或 `.cmd` 文件，Linux 使用具备执行权限的本机文件。Antigravity 只接受 `DSH_SUPERAGENT_ANTIGRAVITY_BIN` 指定的独立 CLI，请避开 IDE 的 `antigravity.cmd`。控制面无法通过工单替换命令、参数数组或环境变量。

## 在 SuperAgent Studio 测试智能体和登录

本机使用安装的插件提供的能力清单。Hub 使用对应 AgentHost 注册的清单，节点要在线、允许测试，且能找到相应 CLI。远端登录还要满足节点的终端授权和加密连接要求。登录和模型测试分开授权。

| 内置 CLI | 测试模型 | 执行默认模型 | SuperAgent Studio 登录终端 |
| --- | --- | --- | --- |
| Codex、Claude Code、Gemini、CodeBuddy、Doubao CLI | 默认或临时指定 | 各自的专属配置 | 支持 |
| Qwen Code、OpenCode、Kimi Code、GitHub Copilot CLI | 默认或临时指定 | 运行时核对会话支持的模型 | 支持 |
| Cursor CLI | 默认或临时指定 | 运行时核对会话支持的模型 | 在执行机自行登录 |
| 下表其余 17 种 CLI | 仅 CLI 默认模型 | 在执行机配置 | 在执行机自行登录 |

模型测试在临时目录调用实际智能体一次，可能消耗模型额度。测试不绑定工单，不挂载工单 MCP，并拒绝 ACP 权限请求。执行机上各 CLI 自带的全局扩展、工具和网络权限仍取决于本机配置。临时模型不写回 SuperAgent Studio 或节点默认值。测试通过只证明本次样例获得预期回复，工具授权、仓库权限和工单验收需要单独核对。

新增的五种会话模型配置使用 ACP `configOptions`。指定模型时，当前会话必须已选中它，或明确列出它并在 `session/set_config_option` 回执中确认切换。旧版 CLI 只提供 `session/set_model` 或模型不匹配时，执行器会在发送任务前报错。此时可留空使用 CLI 默认模型。目录探测最多并行打开两个元数据会话，结果按运行环境短期缓存，派工时会再核对实际会话。

## 为新工单选择智能体

路由目标由执行节点和智能体共同确定。两台机器上的 Gemini CLI 可各自配置策略。Codex 和 Claude Code 使用各自的 CLI JSONL 适配器，保留已有的模型配置和会话能力。其他已接入的 CLI 共用 ACP 适配器。路由时直接选择智能体，连接协议可在工单详情中展开查看。

新建 Profile 默认只使用内置 DSH。要让新工单都交给本机 Codex，在「工单执行智能体」中添加本机 Codex，勾选它的「默认执行器」并保存即可。使用远端 Codex 时选择对应节点。没有额外规则或策略时，所有新工单都用默认执行器。

首次派工后，工单保留选定的执行器和节点。更换默认值不影响已派工的订阅消息、恢复或重试。节点掉线或能力不足时不会自动换到另一台机器。

配置只使用 `executor.routing`，初始默认目标为 `builtin-dsh`。旧版的 `executor.driver` 和 `executor.nodeId` 会被拒绝，不自动迁移。外部智能体的 `nodeId` 写在 `routing.targets` 的对应目标中。

1. 先按优先级从高到低匹配固定规则。命中来源和授权强度条件后，直接使用指定目标，跳过模型评估。
2. 未命中时，仅评估启用自然语言策略的目标。可为 Gemini CLI 填写「负责前端布局、组件和交互优化」，为 Codex 填写「负责后端改动和回归测试」。插件先排除离线、缺少安装、明确要求登录、违反子代理限制或无法处理任务图片的候选。模型再结合任务、策略、智能体、可用能力和模型配置选择目标。匹配程度相近时，提示模型优先选择较空闲的节点。
3. AI 匹配优先使用「设置 → 评估 → 研判模型」。留空时，每张新工单在派工时读取当前实例的 DSH 默认服务商、模型和推理强度，不写回设置。可在「工单派工与智能体路由」顶部查看模型来源。研判模型负责选择执行器，执行器仍按自己的配置运行。
4. 没有可用的研判模型、没有合适候选、评估失败或所选节点在评估期间掉线时，使用已配置的默认目标。探测和评估共用 20 秒时限。默认目标与固定规则仍须通过实际启动检查，失败时不会自行选择其他机器。要让规则之外的任务都能接单，建议选择能满足常见任务要求的默认目标。
5. 工单详情保留首次派工的节点、策略或规则条件、模型配置和回退原因。沿用客户端配置时，显示可探测到的默认模型或「沿用客户端配置」。模型配置不能证明每一轮实际使用了该模型。旧工单缺失的历史信息显示为未记录。

接单前会核对本次评估的消息批次和授权。研判返回时，已超时或已换批的结果不能创建工单。曾被忽略或未完成评估的消息重新评估后可以重新走派工。已接单消息的重复请求复用原工单，订阅消息仍交给原 Worker 判断。只有 Worker 交回后，相关消息才可能重新进入接单流程。

本机探测结果缓存 60 秒。每次派工最多等待本机并行探测 3 秒，计入 20 秒总时限。单个探测超时只排除对应的本机智能体，其他本机和远程候选继续参与。远端在线状态由连接和心跳判断，负载是最近一次上报的整台 AgentHost 活跃轮次数，空闲会话不计入。旧节点未上报时负载未知。当前 Profile 运行中的工单数单独提供，不能与整机计数相加。安装、登录和默认模型来自最近一次握手或手动刷新，修改远端 CLI 配置后可刷新执行器列表。登录状态未知时允许参与评估，由实际执行确认。

### 测试派工与排查回退

在「工单派工与智能体路由」顶部点击「测试派工」。输入模拟需求，选择消息来源、明确或推断请求，并指定是否需要处理图片。测试使用已保存的配置。若当前执行器设置有改动，先保存或放弃改动。图片开关只模拟能力要求，无需上传文件。

测试从已获授权的新工单开始模拟，跳过实际的消息接入、准入判断和执行。固定规则命中时跳过研判模型。进入 AI 匹配且存在可用候选时，会把模拟需求和候选信息发送给研判模型，可能消耗额度。测试结果仅供本次查看，不创建工单、启动 Worker 或发送 IM。真实工单的标题、范围、批次和节点状态可能与模拟输入不同。

在工单详情展开「派工记录」，查看当时的研判模型和来源、耗时、参与研判的智能体及被排除的原因。若节点在模型返回前掉线，记录会区分最初参与和复查时不可用。模型调用中断、输出截断、格式错误、选中候选之外的目标和无匹配分别显示。记录不复制需求原文、研判模型的原始响应或异常详情。旧工单不会用当前配置补写派工记录。

## Gemini 模型、沙箱与审批

Gemini 继续使用 ACP 通信，并单独声明可配置能力。本机和远程节点共用同一套配置组件，配置保存在 `executor.gemini`，随工单发送给实际执行节点：

| 配置 | 值 | 行为 |
| --- | --- | --- |
| 执行模型 | CLI 默认、`auto`、节点返回的模型 | 显式模型通过 `--model` 和 ACP `session/set_model` 应用，恢复会话也使用所选模型 |
| 沙箱隔离 | `cli-default`、`enabled`、`disabled` | 跟随 CLI，或显式覆盖 CLI 参数及 `GEMINI_SANDBOX` |
| 执行审批模式 | `cli-default`、`default`、`auto_edit`、`yolo`、`plan` | 跟随 CLI、人工审批、自动批准文件编辑、自动批准所有工具、只读计划 |

模型列表优先使用执行节点的 ACP `session/new` 返回值。探测失败时，面板使用执行机上的 Gemini 本地配置和内置候选模型，实际可用性以 CLI 为准。节点发现只进行有时限的 `initialize`/`session/new` 元数据握手，不发送 `authenticate` 或 `session/prompt`。探测使用临时工作目录且关闭沙箱，Gemini 自身初始化可能访问网络或写入本地会话元数据。可用审批模式按节点返回的 `availableModes` 收窄。旧节点没有配置能力声明时，面板提示升级并禁用这些配置。

沙箱与审批分别控制隔离环境和工具授权。Windows 启用 Gemini 沙箱通常需要执行节点准备好 Docker 或 Podman；插件不负责安装容器运行时。`plan` 需要 CLI 启用实验性计划功能；执行时会确认该模式可用，不能启用时直接报配置错误，避免静默降为可写模式。

需要人工批准的 ACP 操作会进入工单的人工确认流程，批准仅针对本次调用，不选择永久授权。拒绝、超时、取消或执行轮次失效时均不授权。`auto_edit` 只自动批准编辑类请求，`yolo` 仅在用户显式选择后生效。审批不会替代 CLI 自身的工具策略。

CLI 配置由 `packages/agent-host/src/providers/` 下的各 Provider 声明，共享契约位于 `packages/contracts/src/agent-defaults.ts`。ACP 目录和会话元数据定义见 `packages/agent-host/src/providers/acp/catalog.ts`；执行节点发布的 `configuration` 会由 SuperAgent Studio Hub 校验并保留。新增智能体可继续使用 ACP，同时扩展各自的配置声明和启动映射。

## 续轮、权限和验收

- ACP 智能体按上表解析模型和执行配置，未指定的选项沿用执行机设置。当前提供文本输入和 stdio MCP，不支持图片输入或执行中实时插话。交互式授权请求通过工单人工确认处理。关闭「允许内部子代理」的 Profile 会拒绝不能强制此限制的执行器，包括当前的通用 ACP 适配器。
- 订阅跟进按顺序进入下一轮。握手确认支持 `loadSession` 时可加载同一执行目标的原会话。缺少该能力时，宿主按工单、授权、验收条件和补充消息重建上下文，无法还原 CLI 的私有历史。已保存的原生会话失效时，先处理恢复错误，防止悄悄换会话重做。
- CLI 需要支持宿主传入的 `dsh_worker` MCP 服务，才能读取工单资源和回报结果。交付前要通过 `orchestrator_report` 回报，按工单验收条件提供证据。`end_turn`、控制台文字或进程退出只表示执行过程中的事件。报告和审查流程见[巡检与故障恢复](watchdog.md)。

## 查阅基准

- 2026-12-17 核对了 [Qwen Code 0.30.5](https://github.com/QwenLM/qwen-code/blob/v0.30.5/packages/cli/src/acp-integration/acpAgent.ts)、[OpenCode 2.6.0](https://github.com/anomalyco/opencode/blob/v2.6.0/packages/cli/src/acp/config-option.ts)、[Kimi Code ACP](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/kimi-acp.md)、[Copilot CLI 登录命令](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference) 和 [Cursor 的 ACP 入口](https://github.com/agentclientprotocol/registry/blob/main/cursor/agent.json)。不同安装版本是否返回模型选项由执行时握手确认。
- 2026-12-14（北京时间）查阅了 [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)、[注册表格式](https://github.com/agentclientprotocol/registry/blob/main/FORMAT.md) 和厂商文档。
- 上游 `distribution` 中的 `npx` 或 `uvx` 描述分发方式。插件只运行已安装的 CLI，探测和派工均不会调用包管理器安装软件。

下表版本取自查阅时的上游发行项或厂商文档，不代表逐个完成了真实 Agent 运行测试，也不限定用户安装版本。代码目录见 [catalog.ts](../../../agent-host/src/providers/acp/catalog.ts)。

## 已核实的启动元数据

| 目录 id | 显示名 | 命令及参数 | 查阅到的上游版本 | 来源或备注 |
| --- | --- | --- | --- | --- |
| `gemini` | Gemini CLI | `gemini --acp` | 0.73.0 | [Google Gemini CLI](https://github.com/google-gemini/gemini-cli)。本机 0.33.1 的 `--help` 也支持此参数，并将 `--experimental-acp` 标为已弃用 |
| `antigravity` | Google Antigravity CLI | `agy acp --process-per-session` | 1.5.29 | [Google CLI 文档](https://antigravity.google/docs/cli/acp/) 说明 `agy acp`。附加参数采用注册表 `antigravity-acp` 的发行配置。仅使用显式配置的独立 CLI |
| `qwen` | Qwen Code | `qwen --acp --experimental-skills` | 0.30.0 | [Qwen Code](https://github.com/QwenLM/qwen-code)，技能参数来自注册表发行配置 |
| `opencode` | OpenCode | `opencode acp` | 2.5.1 | [OpenCode](https://github.com/anomalyco/opencode) |
| `kimi` | Kimi Code | `kimi acp` | 2.10.0 | [Kimi Code](https://github.com/MoonshotAI/kimi-code/tree/main/apps/kimi-code)。旧 Kimi CLI 1.52.0 也使用该命令 |
| `copilot` | GitHub Copilot CLI | `copilot --acp` | 1.0.125 | [GitHub Copilot CLI](https://github.com/github/copilot-cli) |
| `cursor` | Cursor CLI | `cursor-agent acp` | 2026.12.10 | [Cursor ACP 文档](https://cursor.com/docs/cli/acp)。避开 `cursor` 桌面启动器 |
| `qoder` | Qoder CLI | `qodercli --acp` | 1.1.111 | [ACP 文档](https://docs.qoder.com/cli/acp.md)、[命令参考](https://docs.qoder.com/cli/cli-reference.md)及 [npm 双入口](https://registry.npmjs.org/@qoder-ai/qodercli/1.1.111)。为避开同名 IDE，仅自动查找 `qodercli`。独立 `qoder` 可用 `DSH_SUPERAGENT_QODER_BIN` 指定 |
| `trae` | TRAE CLI | `traecli acp serve` | 2.0 | [厂商 ACP 文档](https://docs.trae.cn/cli_agent-client-protocol.md) 还提供 `traecli --acp`。[命令参考](https://docs.trae.cn/cli_command-line-parameters.md) 中 `exec --json` 属于另一种交互方式 |
| `kiro` | Kiro CLI | `kiro-cli acp` | 3.10.2 | [Kiro ACP 文档](https://kiro.dev/docs/cli/acp/) |
| `goose` | Goose | `goose acp` | 1.63.0 | [Goose](https://github.com/block/goose) |
| `kilo` | Kilo CLI | `kilo acp` | 7.8.32 | [Kilo](https://github.com/Kilo-Org/kilocode) 的 [npm 入口](https://registry.npmjs.org/@kilocode/cli/7.8.32) 还包括 `kilocode` |
| `vibe` | Mistral Vibe | `vibe-acp` | 3.2.1 | [Mistral Vibe](https://github.com/mistralai/mistral-vibe)，独立 ACP wrapper |
| `augment` | Augment Auggie CLI | `auggie --acp` | 0.37.0 | [Auggie npm 入口](https://registry.npmjs.org/@augmentcode/auggie/0.37.0)。目录固定 `AUGMENT_DISABLE_AUTO_UPDATE=1` |
| `junie` | JetBrains Junie | `junie --acp=true` | 4289.3.0 | [Junie ACP 发行项](https://github.com/JetBrains/junie-acp-release)。安装包可能需要从应用目录解析可执行文件 |
| `droid` | Factory Droid | `droid exec --output-format acp-daemon` | 1.33.0 | [Factory Droid CLI](https://factory.ai/product/cli)。目录采用上游禁用自动更新的两个变量 |
| `codebuddy` | CodeBuddy Code | `codebuddy --acp` | 2.191.1 | [CodeBuddy CLI](https://www.codebuddy.cn/cli/) 的 [npm 入口](https://registry.npmjs.org/@tencent-ai/codebuddy-code/2.191.1) 还包括 `codebuddy-code` |
| `doubao` | Doubao CLI | `doubao acp serve` | 2.41.1 | [Doubao CLI](https://www.npmjs.com/package/@bytedance/doubao-cli)（`@bytedance/doubao-cli`），固定 `DOUBAO_CLI_NO_UPDATE_CHECK=1` |
| `cline` | Cline CLI | `cline --acp` | 3.0.76 | [Cline](https://cline.bot) 的 [CLI 入口](https://registry.npmjs.org/cline/3.0.76) |
| `pi` | pi ACP | `pi-acp` | 0.0.36 | 需另装 [pi-acp 适配器](https://github.com/svkozak/pi-acp) |
| `amp` | Amp ACP | `amp-acp` | 0.13.0 | [amp-acp](https://github.com/tao12345666333/amp-acp) |
| `devin` | Devin CLI | `devin acp` | 3000.17.16 | [Devin CLI 文档](https://docs.devin.ai/cli) |
| `grok` | Grok Build | `grok agent stdio` | 1.0.112 | [xAI CLI 入口](https://registry.npmjs.org/@xai-official/grok/1.0.112) |
| `minimax` | MiniMax Code | `code-acp acp` | 0.8.8 | [MiniMax ACP 入口](https://registry.npmjs.org/@minimax-ai/code-acp/0.8.8) |
| `deepagents` | DeepAgents ACP | `deepagents-acp` | 0.1.7 | [DeepAgents ACP](https://github.com/langchain-ai/deepagentsjs) |

## 探测结果的含义

`available` 表示执行节点找到了程序。Gemini 的标准 npm 安装会核对启动脚本指向的入口和包名，再直接读取版本，减少节点上线等待。其他安装方式会回退到 `--version`。Gemini 还会尝试上述无任务的配置元数据握手。Qoder、TRAE 也要通过 `--version` 检查。Qoder 额外检查 `--help` 中是否明确列出 `--acp`。实测本机 1.0.10 未列出，标为暂不可用。其他 ACP 项仅检查程序是否存在且可执行，空版本属于正常情况。安装或模型目录不代表账户有额度，也不能保证未来每次请求成功。

`GET /api/providers` 中没有 `capabilities` 的条目表示能力尚未确认。远程注册快照使用适配器声明的能力。通用 ACP 适配器在握手时核实原生会话加载能力，目前仅接收文本并通过 MCP 使用宿主工具。程序正常退出后，Ticket 仍要经过原有审查和交付流程。

`codex` 与 `claude-code` 继续使用原生适配器。新增 ACP 工具时，先核实厂商或上游的启动参数和可执行文件名，再维护共享目录并补充对应的命令、版本和来源。
