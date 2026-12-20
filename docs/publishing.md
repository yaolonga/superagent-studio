# npm 发布与产物校验

本文描述公开 npm 包的发布边界。发布命令、凭据和 tag 操作必须在专门的发布流程中执行。

## 发布前提

- 工作树中的目标变更已经审查并通过对应包的类型检查、构建和测试。
- 使用根目录固定的 pnpm@10.33.2。
- 公开包的 name、version、license、repository、engines、files、exports 和 bin 已检查。
- private: true 的包不进入 npm 发布流程。
- 当前运行中的 Profile 和具有自动恢复意图的 Profile 已由用户在维护窗口中停止。

## Pack 一次，复用同一产物

公开包应采用以下顺序：

1. 构建包。
2. 运行 pnpm pack 生成唯一 .tgz。
3. 在临时目录解包，检查 package.json、main、types、exports、bin 和 files 中的每个入口。
4. 执行最小 import 或 CLI --help smoke test。
5. 对同一个 .tgz 执行 npm publish，并把同一个文件作为 GitHub Release 附件。

不能先生成 Release 附件，再重新 pack 一个不同的文件发布到 npm。

## AgentHost 特别检查

AgentHost 当前的 package metadata 将入口指向 dist/*，而 files 只列出 lib 和 README.md。在没有通过 pack 解包验证之前，该包不能被视为发布就绪。

如果保留公开 JS API，dist 必须进入发布清单；如果只支持 CLI，则应删除误导性的根 exports，并在 README 中明确 CLI-only 约束。

## Studio 发布检查

Studio 的 .tgz 必须同时包含：

- Manager Web 和 CLI
- 与清单匹配的 dsh-superagent runtime
- 内置 AgentHost CLI 入口
- 运行包 manifest 和校验信息

更新失败时，Studio 和内置 runtime 必须整体回滚。发布流程不能只替换运行包目录，也不能在源码工作树中覆盖正在运行的 bundle。
