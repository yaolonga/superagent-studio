# Studio 布局与运行包设计

状态：现行布局、分发与更新边界。早期“Windows 只做启动器、HTTP 服务全在 WSL”“初始化克隆插件仓库”和“重跑 init 升级代码”的方案已废弃，不应作为现行操作指引。安装参数见 [CLI 与 npm 分发](docs/cli.md)，发布流程见[发版指南](../../docs/releasing.md)。

## 1. 宿主与运行环境

- Studio 的 HTTP 控制面、网页服务和执行器 Hub 在宿主机运行，支持 Windows、Linux 和 macOS。
- Linux / macOS 直接调用本机运行环境；Windows 通过 `RuntimeAdapter` 桥接所选 WSL2 发行版中的 DSH、Profile 与运行文件。
- 正式包为 `@superagent-studio/studio`，统一 CLI 为 `superagent-studio`。包内包含构建好的 Studio 和匹配的 `dsh-superagent` 运行包；本机 Agent 模型测试通过 `@superagent-studio/agent-host` npm 运行时依赖调用其公开 CLI。
- `@superagent-studio/agent-host` 保留独立产品、CLI、版本和发布边界，不复制进 `dsh-superagent` runtime。

## 2. 源码与运行根分离

唯一开发位置是 `superagent-studio` monorepo；`references/` 仅为历史基线。运行根默认 `~/.superagent-studio`，可通过 `--root` 或 `SUPERAGENT_STUDIO_HOME` 显式指定。Windows 的 DSH 运行根位于所选 WSL 发行版中；宿主安装、下载版本及启动选择记录与运行数据分开管理。

运行根主要职责如下：

```text
~/.superagent-studio/
├── config/          共享配置、模型与密钥
├── dsh-home/        隔离 DSH_HOME：Profile、凭据与插件状态
├── data/            项目配置、共享插件库与项目数据
├── toolchain/       内置 Node、DSH、gh、可选飞书 CLI
├── bundles/
│   └── dsh-superagent/  与当前 Studio 匹配的预构建运行包
├── state/           登录令牌、目录登记、Profile 意图与运行包事务记录
├── bin/             生成的命令垫片
└── _archive/        归档数据
```

`dsh-superagent` 名称与 DSH Profile 兼容状态继续保留。Profile 通过既有 DSH bundle 机制使用运行包，不因统一发行而重命名插件身份。正式运行包目录不是独立 Git 工作树，不能直接切换分支、拉取提交或覆盖构建文件。

Studio 不读取、迁移、重命名、删除或回退到旧 `.dsh-*` 运行目录；旧程序的环境保持不动。运行根中的密钥、项目、会话、插件配置和 `.artifacts` 等用户状态不是可随意丢弃的软件缓存，不应通过删根目录实现升级或回滚。

## 3. 正式包分发与初始化

Studio 的 `prepack` 从 monorepo 构建完整交付物。外层 `.tgz` 包含服务端、网页、初始化脚本和 `runtime/` 下的运行包归档与清单；内层归档只提供 SuperAgent 运行所需文件。AgentHost 模型测试 CLI 由外层包的 `@superagent-studio/agent-host` 运行时依赖提供。

清单的 `studioVersion` 绑定外层 Studio 版本，`pluginVersion` 绑定内层 `dsh-superagent` 版本。匹配不是要求两者版本字符串相等，而是禁止混用其他 Studio 版本的运行包。安装时验证归档摘要、大小、路径、必要入口和版本绑定，再把匹配运行包安装到运行根。

正式安装和更新不获取独立 SuperAgent 仓库，不使用客户端 Git 或 pnpm 编译运行包。初始化仍按需安装 Node、DSH、gh 等工具链并生成垫片；项目仓库操作所需 Git 与 Studio 软件安装、更新的依赖边界不同。普通 DSH 公共插件库也不属于 SuperAgent 独立升级入口。

## 4. 整包更新事务

1. **用户确认停机条件**：先停止所有正在运行或有自动恢复意图的 Profile。更新器不能替用户停止 Profile、清除恢复意图或自动重启 Profile；条件不满足时拒绝继续。
2. **准备**：下载并验证完整 Studio 包及其匹配运行包，写入隔离版本存储，不覆盖全局 npm 安装或源码工作树。
3. **切换**：网页更新与 CLI 启动均由启动器协调。CLI `update` 只准备版本，下一次经同一 `superagent-studio start` 入口启动时才执行切换。
4. **提交**：只有新版 Studio 和匹配运行包均就绪后，启动器才提交整包更新并完成事务清理。
5. **失败恢复**：任何启动失败均恢复旧 Studio 和旧运行包，不允许仅提交其中一个，也不提供独立插件回滚入口。

GitHub 正式标签保留真实的 `superagent-studio@vX.Y.Z`，下载任务 `job.to` 为纯版本 `X.Y.Z`。npm 与 GitHub Release 使用同一个经过校验的 `.tgz`。独立 AgentHost 沿用 `agent-host@vX.Y.Z` 和自己的发布流程。

## 5. 源码开发边界

从 monorepo 根目录使用固定 `pnpm@10.33.2`，显式运行 `pnpm build` 构建完整工作区，或运行 `pnpm studio:build` 构建 Studio 与匹配运行包，再用 `pnpm studio:start` 启动。不能将 Studio 单包的局部构建当作完整 Studio 交付物。

源码模式继续使用开发工作树生成的运行包；正式自更新不得自动替换开发运行包，也不能借助独立 SuperAgent 分支或旧平级仓库补齐缺失产物。

## 6. 备份与验证边界

备份至少覆盖共享配置、DSH Profile 与凭据、项目数据、会话与工作区登记，以及运行包旁需保留的用户状态。恢复前停止相关实例，并保持代码版本与数据兼容；整包更新回滚不是任意数据库降级工具。

运行包验证使用 `python3 packages/studio/scripts/install-bundled-superagent.py --package <解包后的-package-目录> --verify`；隔离测试使用 `python3 packages/studio/tests/bundled-runtime.test.py`。二者在支持 `fcntl` 的 POSIX Python 下执行，不需要访问实际运行根或启动服务。
