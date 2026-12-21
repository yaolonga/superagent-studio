# npm 发布与产物校验

本文描述公开 npm 包的发布边界。发布命令、凭据和 tag 操作必须在专门的发布流程中执行。

## 发布前提

- 工作树中的目标变更已经审查并通过对应包的类型检查、构建和测试。
- 使用根目录固定的 pnpm@10.33.2。
- 公开包的 name、version、license、repository、engines、files、exports 和 bin 已检查。
- private: true 的包不进入 npm 发布流程。
- 本地构建、pack 和发布验证不需要停止 Profile。将新版本安装到运行环境时，另按更新流程检查停止条件与快照，不能把发布验证当作部署授权。

## Pack 一次，复用同一产物

公开包应采用以下顺序：

1. 构建包。
2. 运行 pnpm pack 生成唯一 .tgz。
3. 在临时目录解包，检查 package.json、main、types、exports、bin 和 files 中的每个入口。
4. 在工作区外安装该 `.tgz`，执行公开入口 import、CLI --help 和 TypeScript 消费端检查。
5. 对同一个 .tgz 执行 npm publish，并把同一个文件作为 GitHub Release 附件。

不能先生成 Release 附件，再重新 pack 一个不同的文件发布到 npm。

## AgentHost 特别检查

AgentHost 保留公开 JS API 和独立 CLI。发布内容包含 `dist`、`lib` 和 README：

- `dist`：根入口及既有 `providers/*`、`remote/*` 等子路径，代码和 `.d.ts` 均内置私有 contracts，不要求用户安装 workspace 包。
- `lib/cli.js`：Studio 打包和独立 CLI 使用的单文件入口；保留现有路径。
- xterm 静态资源在两种产物中内置，不依赖消费者安装开发依赖。
- API 仍使用已声明的生产依赖；`node-pty` 保持可选。pack smoke 跳过原生安装脚本和可选依赖，验证缺少 PTY 时仍能导入和查看帮助，不替代真实终端功能测试。

从仓库根目录执行以下 PowerShell 命令，每步成功后再执行下一步（版本号和文件名以当前清单及 pack 输出为准）：

~~~powershell
pnpm agent-host:build
pnpm --filter @superagent-studio/agent-host typecheck
pnpm --filter @superagent-studio/agent-host test
pnpm --filter @superagent-studio/agent-host pack --pack-destination "$PWD/.artifacts/agent-host-pack"
pnpm --filter @superagent-studio/agent-host verify-pack "$PWD/.artifacts/agent-host-pack/superagent-studio-agent-host-0.2.0.tgz" 0.2.0
~~~

`verify-pack` 使用固定 pnpm，在系统临时目录解包和安装公开依赖；需要访问 npm registry。它检查包版本、所有导出路径及通配子路径配对、私有包引用、实际导入、CLI 帮助和严格类型消费；用户 HOME 与运行状态目录被隔离，完成后清理临时消费者，不启动节点或调用 Agent。

CI 对 Windows/Linux、Node 22.19.0/24 运行同一检查。独立发布仍由 `agent-host@vX.Y.Z` 触发，校验版本后只 pack 一次，并校验 SHA256SUMS；npm 和 GitHub Release 使用该同一归档。`NPM_TOKEN` 未配置时跳过 npm 发布。不要把本地 smoke 通过描述为已经发布。

## Studio 发布检查

Studio 的 .tgz 必须同时包含：

- Studio Web 和 CLI
- 与清单匹配的 dsh-superagent runtime
- Studio package.json 声明的 `@superagent-studio/agent-host` 运行时依赖
- 运行包 manifest 和校验信息

Studio 发布工作流对唯一 .tgz 执行结构和 runtime manifest 检查后，还会在系统临时目录建立独立 npm 消费者，禁用安装脚本并安装这份归档及其运行时依赖。它从安装路径运行 superagent-studio --help 和 --version，核对 CLI 版本及 runtime manifest，然后清理临时消费者。之后的 SHA256、npm 发布和 GitHub Release 都继续使用最初 pack 的同一个 .tgz；不会重新 pack，也不会启动 Studio 服务。
首次 AgentHost npm 发布前，可在本地将 AgentHost tarball 作为第三个参数传给 `pnpm --filter @superagent-studio/studio verify-pack <studio.tgz> <version> <agent-host.tgz>`；正式 Studio Release 不传此参数，以验证精确版本已可从 npm 安装。

更新失败时，Studio 和内置 runtime 必须整体回滚。发布流程不能只替换运行包目录，也不能在源码工作树中覆盖正在运行的 bundle。
