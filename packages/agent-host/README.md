# agent-host

Standalone remote execution node runtime, local CLI discovery/installer, Model Provider configurator, and Web management console for SuperAgent Studio.

## Usage

```bash
npm install -g @superagent-studio/agent-host
agent-host start
```
## 产品边界

AgentHost 是独立的执行节点产品，负责本机 Agent CLI、Provider 适配、工作区、进程生命周期、远程连接和 Web 管理台。它可以单独运行，也可以作为 SuperAgent Studio 的远程节点使用；AgentHost 不依赖 Studio 才能启动。

AgentHost 使用 @superagent-studio/contracts 与 Studio、Execution Hub、SuperAgent 交换协议数据。它不把 DSH 作为执行节点的通用前提，现有 DSH_SUPERAGENT_* 和 DSH_WORKER_MCP_* 名称属于兼容环境变量，不能当作用户界面品牌。

## 生命周期与管理界面

~~~bash
agent-host start
agent-host restart
agent-host stop
~~~

start 启动节点服务和管理界面，地址会打印在命令输出中。管理界面可以查看节点状态、工作区、Provider、连接配置和运行日志。停止节点前应确认没有仍需执行的任务；AgentHost 不会替用户清理 SuperAgent 的 Ticket 或 Profile 状态。

## 状态与配置

默认状态目录为用户运行根下的 agent-host 目录，例如 ~/.superagent-studio/agent-host。其中包含节点配置、连接凭据引用、工作区登记、Provider 状态和审计所需的运行记录。凭据应使用配置引用或宿主凭据存储，不要提交到仓库或复制到日志。

需要修改状态目录、监听地址、连接 Token 或 Hub 配置时，应通过 AgentHost 管理界面或 CLI 配置入口完成。Studio 可以通过已建立的连接下发受授权的 Agent 配置，但不复制一套 AgentHost 本地状态目录。

## 连接模式

AgentHost 支持三类连接方式：

1. 作为服务端，接受 SuperAgent 的直接连接。
2. 作为客户端，主动连接一个 SuperAgent 服务端。
3. 作为 Hub 客户端，主动连接 Studio Execution Hub，由 Hub 复用该节点。

连接配置应为每条通道保存独立的身份、地址和能力信息。在线状态只表示连接存在，不能单独证明某个 Provider、工作区或模型已经可执行；任务开始前仍要执行能力和权限校验。

### 节点共享并发上限

在本机「运行与连接 → 共享并发上限」填写正整数，或在 `agent-host.config.json` 顶层设置 `"maxConcurrentAttempts": 2`。留空或省略时默认为 4。保存后重启执行器生效。一个节点的直连客户端、直连服务端和 Hub 下的所有项目共用这些名额。各项目自身的 Worker 上限仍独立生效。

节点在受理启动或下一轮输入时预留名额，准备工作区期间也计入。重放已受理的 `commandId` 返回原回执。节点已满时返回 `NODE_CAPACITY_EXHAUSTED`；同一会话的上一轮尚未确认结束时返回 `ATTEMPT_BUSY`，即使节点还有空位也要等上一轮结束。两种回执均为 `rejected`，`retryable` 为 `true`，不消耗命令号和序号。项目稍后用原命令重试，取消与查询可直接进行。

已确认停止的空闲或终态执行释放名额。准备失败且尚未启动进程时也会释放。断线、发出取消请求或单独收到本轮结束事件时仍保留占用。重启后如果进程状态仍未知，请在原节点停机后用 `agent-host unconfirmed --config <配置文件>` 查看记录。核实进程树和工作区后可通过 `confirm-stopped` 登记证据。

节点握手、心跳和 Hub 发现信息中的 `runningCount` 表示整节点占用，`maxConcurrentAttempts` 表示共享上限。旧节点可能只上报运行数，缺少上限时无法判断是否还有名额。负载是采样值，最终以节点对每次命令的回执为准。

### 从远程管理面板查看节点

在 Studio「执行器 → 远程执行器」或 SuperAgent 的在线节点卡片点击「访问管理页」，可在新标签页查看节点概览、工作区和智能体探测结果。数据走已绑定的 WebSocket；无需公开本机 Web 管理端口。两种直连方向均支持。通过 Hub 使用时，Studio 可查看归属于该 Hub 的项目，SuperAgent 只可查看当前项目。未绑定归属的目录只在节点本机展示。

现有连接默认只读。要在远程页面操作，先在执行机本机打开 AgentHost →「运行与连接」，找到对应连接，选择「智能体管理」并保存。直连按服务端监听或每个客户端地址授权；Hub 的「Studio 管理页权限」与「经 Hub 接入的项目管理页权限」分别设置。仅修改连接权限时，运行中的执行器会重新建立受影响的连接，请回到节点列表重新打开管理页。

- 「智能体管理」可重新检测、安装或更新已支持的 CLI、修改执行默认值和测试模型。CLI 登录和模型 Provider 还需受保护的页面和节点连接。操作影响节点上的共享智能体；只想让 Studio 管理时，项目权限保留只读。
- 「完整管理」还可卸载节点托管的 CLI、逐个清理本连接有权访问且确认已结束的干净工作区。「禁止访问」关闭该连接的管理页入口。
- 跨机器的明文 `ws://` 连接不传登录终端和 Provider 密钥。请使用受保护的通道，或在执行机本机操作。无需公开 AgentHost 的 Web 端口。详见 [管理协议与权限](../studio/docs/execution-hub.md#通过已有连接预览-agenthost)。

## Provider 与工作区

Provider 适配器负责探测、认证、模型配置、启动参数、输出解析和取消行为。AgentHost 只向 SuperAgent 发布适配器声明的能力，不假设所有 CLI 都支持实时输入、原生恢复、图片、子 Agent 或相同的审批方式。

每次执行都绑定一个隔离工作区和 attempt 标识。节点重启、连接重连或进程崩溃后，旧 attempt 的事件不能污染新的 Ticket 运行；恢复策略由控制面依据授权和执行协议决定。

## 开发与独立发布

Node.js 要求为 `^22.19.0 || >=24.0.0`，推荐 Node 22 或 24 LTS；开发使用仓库固定的 pnpm@10.33.2。以下命令从 monorepo 根目录执行。

~~~bash
pnpm --filter @superagent-studio/agent-host typecheck
pnpm agent-host:build
pnpm --filter @superagent-studio/agent-host test
~~~

@superagent-studio/agent-host 保持独立版本、CLI 和 npm 发布边界。Studio 通过 npm 运行时依赖调用公开的 AgentHost CLI 子路径，不会取消 AgentHost 的独立产品身份。发布前必须对同一个 .tgz 执行解包入口检查和 CLI smoke test，详见根目录的 [npm 发布与产物校验](../../docs/publishing.md)。

在 monorepo 根目录可运行 `pnpm agent-host:build:start`，为当前系统构建 Contracts 与 AgentHost 并重启本机后台 AgentHost；源码已构建时可运行 `pnpm agent-host:start` 启动后台实例。两个命令都可追加 `-- --config <文件>` 指定配置，默认读取当前用户运行根下的 AgentHost 配置，不会启动 Studio 或 Profile。

## JavaScript API

包同时提供 ESM API 和类型声明，保留根入口及 `ledger`、`host`、`providers/*`、`remote/*` 等现有导出路径。导入模块不会自动启动 AgentHost；启动服务必须显式调用对应 API。

~~~ts
import { ExecutionLedgerStore } from '@superagent-studio/agent-host/ledger'
import { cliTitle } from '@superagent-studio/agent-host/providers/shared/cli-presentation'
~~~

`dist` 中的代码和声明在构建时内置私有 contracts；外部消费者无需安装该 workspace 包。`lib/cli.js` 保持单文件 CLI 入口。发布验证会在工作区外安装实际归档并检查所有公开导出和声明，避免本地 workspace 链接掩盖漏依赖。
