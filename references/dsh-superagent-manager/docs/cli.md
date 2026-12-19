# CLI 与 npm 分发

管理台使用 `dsh-superagent-manager` 作为统一 CLI 入口。网页负责配置与操作，CLI 负责启动和管理台版本切换；网页更新与 CLI 更新共用下载、校验、隔离安装和启动验证逻辑。

## 安装与启动

npm 正式发布后，可使用以下命令全局安装：

```sh
npm install -g dsh-superagent-manager
dsh-superagent-manager start --open
```

临时启动或固定 CLI 安装版本：

```sh
npx --yes dsh-superagent-manager@latest start --open
npm install -g dsh-superagent-manager@0.4.0
```

以上 npm 安装命令需要 registry 已发布对应版本，文档中的 `0.4.0` 为参数示例。未发布时可下载 GitHub Release 中的 `dsh-superagent-manager-<版本>.tgz`，运行 `npm install -g <本地软件包路径>`，也可解包后用 `node <包目录>/dist/server/cli.mjs start` 启动。源码开发仍可使用 `npm install`、`npm run build`、`npm start`。

省略 `start` 时默认启动。运行环境、监听地址、端口和 WSL 发行版都可以显式指定：

```sh
dsh-superagent-manager start --root /home/user/manager --port 3090 --host 127.0.0.1 --wsl-distro Ubuntu-22.04
dsh-superagent-manager --help
dsh-superagent-manager --version
```

`--help`、`version` 和 `--version` 在运行环境探测前返回，可在没有 WSL 的机器上执行。版本命令显示当前 CLI 安装包的版本；网页显示实际运行的管理台版本，两者在隔离自更新后可能不同。

## 更改监听地址和端口

在「系统 → 服务器配置」编辑 Manager 与执行器 Hub 共用的地址和端口。配置保存在当前运行根的 `config/server.json`，Windows 宿主机模式下位于所选 WSL 发行版中。仅本机访问可用 `127.0.0.1`，局域网可用本机网卡 IP 或 `0.0.0.0`。IPv6 地址直接填写 `::1` 等地址，浏览器访问时使用 `http://[::1]:3090` 形式。端口须为 1024 至 65535 之间的整数。

保存后，当前 Manager 继续监听旧地址。按以下步骤应用新配置。

1. 在服务器配置页面复制启动命令。该命令保留原运行根和 WSL 发行版，省略 `--host`、`--port`。若终端设置了 `HOST`、`PORT`，需要取消对应的环境变量覆盖。
2. 在运行 Manager 的终端按 `Ctrl+C`，等待整个 Manager 退出，再执行刚复制的命令。使用默认实例时，全局安装可用 `dsh-superagent-manager start`，源码构建后可用 `npm start`。单独重启 Profile、agent-host 或通过版本更新切换管理台子进程都不会重新加载监听配置。
3. 从启动日志打开管理台，确认「当前监听」和「已保存」一致。在「执行器」页面查看实际地址，更新 agent-host 和 SuperAgent 的连接配置。`0.0.0.0` 用于监听，客户端使用对应网卡的实际 IP。

地址和端口各自按以下优先级选择。命令行 `--host`、`--port` 优先，其次为环境变量 `HOST`、`PORT`，再其次为已保存的值，缺省使用 `127.0.0.1` 和 `3090`。例如仅指定 `--port 4090` 时，地址仍会读取 `HOST` 或已保存的值。新地址无法绑定时，可用 `dsh-superagent-manager start --host 127.0.0.1 --port 3090` 临时启动原实例，按需保留原 `--root` 和 `--wsl-distro`，再从页面修正并重启。

管理台的隔离更新记录按运行根、宿主安装、监听地址、端口和 WSL 发行版区分。更改监听配置后请在新地址核对运行版本。

## 管理台更新

当前默认来源为 GitHub Release，要求正式稳定版本和完整构建资产，不在用户机器上执行源码构建：

```sh
dsh-superagent-manager update
dsh-superagent-manager update 0.4.0
dsh-superagent-manager update --tag v0.4.0 --repo yaolonga/dsh-superagent-manager
```

位置版本和 `--version` 选项按 `v<版本>` 查找 Release。`--tag` 保留仓库实际标签，适用于无 `v` 前缀的标签。

npm 发布后，可以从 npm registry 更新：

```sh
dsh-superagent-manager update --source npm
dsh-superagent-manager update 0.4.0 --source npm
dsh-superagent-manager update --source npm --registry https://registry.npmjs.org
```

npm 来源固定为 `dsh-superagent-manager`，仅接受 `latest` 或完整的稳定版本号。默认 registry 为 `https://registry.npmjs.org`；可显式指定 `--registry`，或沿用环境变量 `npm_config_registry`。自更新读取公开 registry 元数据，不读取本地 `.npmrc` 的认证令牌，不支持需要 npm 登录的私有 registry。

两种来源都先下载到宿主机用户目录的独立版本存储中，验证包名、版本、Node.js 要求、完整性摘要、服务端入口、网页资产及自更新协议，再等待应用。npm 校验使用 registry 提供的 SRI，旧元数据可使用 SHA-1 `shasum`；GitHub Release 使用 SHA256。自更新不执行包内安装脚本，也不覆盖全局 npm 包或源码工作树。仅接受支持管理台自更新协议的版本；旧包会在停止服务前被拒绝。

更新命令应使用与启动时相同的 `--root`、`--port`、`--host` 和 `--wsl-distro`。不同实例的更新状态独立。下载和安装完成后，停止原 CLI，再用原启动命令重新启动；或在网页“环境 → 版本与更新”点击“重启并应用”。网页直接更新会自动完成管理台切换，短暂断开后验证运行版本并刷新。新版无法启动时，CLI 恢复先前管理台。

进入或刷新管理台网页时，会自动检查 Manager 的正式 Release。发现高于实际运行版本的稳定版后，弹窗显示当前版本、更新目标和发布说明；点击“前往更新”进入“环境 → 版本与更新”，再按页面提示执行升级。已有未完成的更新任务时，弹窗提供“查看更新进度”。弹窗不会自动安装或重启。

点击“稍后”、关闭按钮或按 Esc，仅关闭本次页面的提示，浏览器刷新后仍会检查并提示。同一页面内切换栏目不会重复弹出；检查失败或没有新版时不弹窗。自动检查只查询管理台版本，不额外探测插件或 DSH 环境，结果最多缓存 10 分钟；更新页的“重新检测”可立即重查。

正在运行的项目 Profile 保持运行。正在执行配置写入、插件更新、环境安装、项目创建或登录时，网页更新会提示等待。

如果需要更新全局 npm 的 CLI 本身，应先停止 CLI，再运行：

```sh
npm install -g dsh-superagent-manager@latest
dsh-superagent-manager start
```

只有 `active.json` 中的 `launcherVersion` 与当前 CLI 版本完全一致时，启动器才会加载记录指定的隔离版本。版本不符或缺失时，启动器使用当前 CLI 自带的管理台，并取消指向该隔离版本的待应用任务。缺少 `launcherVersion` 的旧记录会原样保留。

`npx` 不同版本一般使用不同缓存目录，各自保存版本选择。需要长期运行时建议使用全局安装并固定运行参数。

## SuperAgent 插件更新

在网页“环境 → 版本与更新”中，插件的 **Release 更新 / 重新部署** 下载所选版本的 `dsh-superagent-<版本>.tgz` 预构建包，校验发布状态、资产归属、大小、SHA256、包内版本和运行入口。正式包必须完整，缺包或校验失败时停止更新，不会转为本地编译。

插件更新继续同步同一 tag 的源码与控制脚本，以保留版本记录和已有回滚能力；`lib` 直接使用发布包的编译产物。提示词、技能、语言文件及插件配置必须与该 tag 一致，文本只允许 Windows / Linux 换行差异，并检查 DSH 版本要求。`v0.2.0` 的旧包未携带控制脚本时，使用同一 tag 的脚本；后续发布包包含该脚本。

依赖清单和锁文件没有变化时复用现有完整依赖；首次安装、依赖或锁文件变化时在隔离目录安装依赖，禁用安装生命周期脚本，仍不执行插件构建。当前 DSH peer 包同时声明在开发依赖中，因此保留完整依赖解析，避免遗漏运行必需模块。

**源码拉取构建** 保留源码开发更新行为：拉取指定分支，按需安装依赖并构建。从预构建 Release 切回源码时，即使 commit 相同也会重新构建。

推广失败时恢复原源码、编译产物、依赖及更新记录。回滚上一版会使用保存的原仓库、tag 和包摘要；旧更新记录中未保存发布包来源的版本，继续使用原有源码回滚方式。成功后按页面提示重启相关 Profile 生效，更新过程不会自动重启正在运行的 Profile。

## 打包与发布检查

`package.json` 的 `bin` 指向 `dist/server/cli.mjs`，发布文件包含服务端模块、网页资源、运行脚本和模板。`prepack` 在普通 `npm pack`、`npm publish` 前构建完整产物。正式发布前应完成：

```sh
npm ci
npm run typecheck
npm test
npm pack --dry-run
```

`--ignore-scripts` 会跳过构建钩子；使用该选项前必须自行构建。打包检查应核对 CLI、所有动态模块与前端资源，并在临时 npm prefix 中安装本地 tgz 验证命令入口。npm registry 发布、Git 标签和 GitHub Release 由正式发版流程执行，CLI 自更新不会发布任何版本。
