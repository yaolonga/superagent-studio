# 工具链与支持矩阵

本文记录仓库统一的工具链基线。版本声明、CI 验证矩阵和本次实际执行的验证结果需要分别说明。

## 固定工具

| 工具 | 规则 |
| --- | --- |
| pnpm | 根目录 packageStudio 固定为 pnpm@10.33.2；CI 必须使用同一精确版本 |
| Node.js | 所有包统一声明 `^22.19.0` 或 `>=24.0.0`；推荐 Node 22 或 24 LTS，不支持 Node 20/23 |
| TypeScript | 允许包级版本不同，但公共类型检查必须在 CI 运行 |
| Vitest | 允许包级版本不同，但测试命令和 Node 版本必须记录在包 README |

## Node 基线与兼容性

根项目、contracts、core、AgentHost、SuperAgent 和 Studio 使用同一 Node engines。AgentHost 使用 `node:sqlite`；统一基线也让 Studio 宿主与它的 AgentHost npm 运行时依赖使用相同 Node 支持范围。这是产品支持范围的收窄，不代表已证明 Studio 的每条代码路径都需要 Node 22。

CI 的 AgentHost pack smoke 覆盖 Windows/Linux、Node 22.19.0 与 Node 24；工作区完整检查使用 Node 22。配置了矩阵不代表本机已经执行所有组合，实际结果以每次 CI 和验证报告为准。engines 允许的后续 Node 版本尚不等于已逐一认证。

已有安装使用 Node 20 时，升级软件前应先升级宿主 Node；Profile 内受管理的 Node 与宿主 Node 分开检查。本次治理不会修改用户运行根、自动升级 Node 或重启 Profile。回退软件时保留原软件包及与其兼容的状态快照，不自动降级运行时。

Studio 当前使用 TypeScript 5.7/Vitest 2，其他包存在 TypeScript 6/Vitest 4；本轮保留这些包级选择，通过跨包 typecheck 和消费者验证约束公共类型。

## 最小验证矩阵

每次涉及包边界、构建入口或发布配置的变更，至少运行对应范围的：

~~~text
pnpm --filter <package> typecheck
pnpm --filter <package> build
pnpm --filter <package> test
~~~

公开包还需要在工作区之外安装实际 `.tgz`，验证导出入口、CLI 和类型声明；AgentHost 的命令见 [发布说明](publishing.md)。全新检出需要先生成上游包声明，再检查下游类型。完整 workspace 测试只在跨包改动或发布前运行，避免把无关的旧失败混入局部变更。

## 版本集中管理方向

公共依赖版本后续可以使用 pnpm catalog 集中声明，减少 TypeScript、Vitest 和构建工具的漂移。引入 catalog 前先确认现有包的 Node 兼容需求，不为了统一版本强行破坏独立 AgentHost 的发布边界。
