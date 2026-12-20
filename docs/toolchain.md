# 工具链与支持矩阵

本文记录仓库当前声明和目标策略。未经过兼容性验证前，不把目标版本写成已经支持的版本。

## 固定工具

| 工具 | 规则 |
| --- | --- |
| pnpm | 根目录 packageManager 固定为 pnpm@10.33.2；CI 必须使用同一精确版本 |
| Node.js | CI 使用固定主版本；公开包的 engines 必须与实际测试矩阵一致 |
| TypeScript | 允许包级版本不同，但公共类型检查必须在 CI 运行 |
| Vitest | 允许包级版本不同，但测试命令和 Node 版本必须记录在包 README |

## 当前需要统一的地方

- 根项目、contracts、core、AgentHost 和 SuperAgent 多数声明 Node ^22.19.0 || >=24.0.0。
- Manager 目前声明 Node >=20.11。
- 部分 workflow 使用 pnpm/action-setup 的宽泛 10，没有锁定 10.33.2。
- Manager 使用 TypeScript 5.7/Vitest 2，其他包存在 TypeScript 6/Vitest 4。

这些差异目前只作为事实记录。仓库默认目标是统一到 Node 22 LTS 基线；是否继续支持 Manager 的 Node 20，需要完成兼容性验证后再改 engines 和文档。

## 最小验证矩阵

每次涉及包边界、构建入口或发布配置的变更，至少运行对应范围的：

~~~text
pnpm --filter <package> typecheck
pnpm --filter <package> build
pnpm --filter <package> test
~~~

公开包还需要执行 pack 预览和解包入口检查。完整 workspace 测试只在跨包改动或发布前运行，避免把无关的旧失败混入局部变更。

## 版本集中管理方向

公共依赖版本后续可以使用 pnpm catalog 集中声明，减少 TypeScript、Vitest 和构建工具的漂移。引入 catalog 前先确认现有包的 Node 兼容需求，不为了统一版本强行破坏独立 AgentHost 的发布边界。
