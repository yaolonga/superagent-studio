# dsh-superagent runtime

`dsh-superagent` 是 SuperAgent Studio 当前使用的编排和 DSH 兼容运行时。它保留 DSH Profile、Cordis patch 和相关持久化标识，作为与 Studio 版本匹配的 runtime 随 `@superagent-studio/studio` 一起交付；它不是独立发布、安装、升级或回滚的插件产品。

Studio 用户从仓库根目录运行：

```sh
pnpm studio:build:start
```

## 开发命令

所有命令从 monorepo 根目录运行，使用根锁文件和 `pnpm@10.33.2`：

| 目的 | 命令 |
|---|---|
| 类型检查 | `pnpm --filter dsh-superagent typecheck` |
| 运行 SuperAgent 测试 | `pnpm superagent:test` |
| 构建 runtime | `pnpm superagent:build` |
| 构建并同步到本机 Studio 运行根 | `pnpm superagent:build:sync` |

测试夹具含 POSIX 命令，完整 SuperAgent 测试在 Linux 或 WSL 运行。Windows 本机测试失败不能直接说明运行时代码有缺陷。

## 边界与文档

- 领域和跨进程契约见 [仓库结构与包边界](../../docs/architecture/repository-structure.md)。
- 运行设计见 [SuperAgent 架构文档](docs/007-architecture.md)，专题文档按编号从 `docs/000-philosophy.md` 开始。
- [Windows 与 WSL 本地开发](docs/windows-wsl.md)说明源码构建和测试环境。
- `SETUP.md` 与 [部署说明](docs/006-deployment.md)只服务于直接 DSH 兼容开发；它们不是 Studio 安装指南。

Studio 的正式安装和更新入口见根目录 [README](../../README.md)。
