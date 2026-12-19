# 布局设计（定稿）

状态：**已定**，待实现。三步决策：单根 `.dsh-super-agent-manager`、内部语义分区、DSH_HOME 收进根内。****

## 0. 三段式 home 模型

同一套目录名 `.dsh-super-agent-manager`，按平台落在 1 或 2 个位置。

```
Windows
  C:\Users\<u>\.dsh-super-agent-manager\              HOST_HOME     启动器 + 日志 + 指针
  \\wsl$\<distro>\home\<u>\.dsh-super-agent-manager\  RUNTIME_HOME  一切实际运行的东西

Linux / macOS
  /home/<u>/.dsh-super-agent-manager\                 HOST == RUNTIME（同一个目录）
```

Windows 上 Node 只跑在 WSL 里；HOST_HOME 仅两样东西：

```json
// HOST_HOME/runtime.json
{ "distro": "Ubuntu-22.04", "root": "/home/yaolong/.dsh-super-agent-manager", "port": 3090 }
```

配置的唯一真相在 RUNTIME_HOME 的 `config/config.json`，避免两份配置漂移。

## 1. 目录树（定稿）

```
~/.dsh-super-agent-manager/                 ← SAM_ROOT，单一根
├── config/
│   ├── config.json                         配置（唯一真相）
│   ├── env.local                           密钥，600
│   └── models.patch.yml                    公共 provider 层
├── dsh-home/                               ← DSH_HOME（不污染 ~/.dsh）
│   ├── profiles/<profile>/                 bundle 列表 + package.json + node_modules
│   ├── .credentials.yaml                   登录凭据，600
│   ├── dsh-market/  ssh/  workbuddy-vault/ 插件私有状态
│   ├── dsh-network-proxy.json
│   ├── cache/                              可丢弃
│   └── logs/                               可丢弃
├── data/
│   ├── projects/<profile>/
│   │   ├── machine.patch.yml               端口 / stateDir / storageRoot / 模型覆盖
│   │   ├── project.json                    仓库 / 分支 / 允许名单 / 飞书
│   │   └── state/ sessions/ storages/
│   └── plugin-store/                       已下载插件库（vendor/ 放上传解压的）
├── toolchain/                              可丢弃（重装即可）
│   ├── node/  dsh/  gh/  lark/
├── cache/                                  下载缓存，可丢弃
├── web/                                    本应用代码，可丢弃
├── state/                                  token、catalog.json
├── logs/                                   运行日志
├── bin/                                    生成的 shim
└── _archive/removed-profiles/
```

**为什么 `dsh-home/` 放顶层而不是塞进 `data/`**：它是 DSH 自己的概念，有独立环境变量 `DSH_HOME`，用户和其他工具都会直接引用这个路径；塞进 `data/` 反而要解释两层。

## 2. 备份 / 重装边界

| 类别 | 目录 | 备份 | 说明 |
|---|---|---|---|
| 配置 | `config/` | ✓ | 含密钥，注意权限 |
| DSH 数据 | `dsh-home/`（除 cache、logs） | ✓ | profiles + 凭据 |
| 运行时数据 | `data/` | ✓ | projects + 插件库 |
| 软件 | `toolchain/` `web/` | ✗ | 可重装 |
| 派生 | `cache/` `dsh-home/cache` `logs/` `dsh-home/logs` | ✗ | — |

```bash
tar --exclude=toolchain --exclude=web --exclude=cache \
    --exclude=logs --exclude='dsh-home/cache' --exclude='dsh-home/logs' \
    -czf sam-backup.tgz ~/.dsh-super-agent-manager
```

卸载就是 `rm -rf ~/.dsh-super-agent-manager`，不碰 `~/.dsh`、不碰系统。

## 3. 隔离的代价与补救

DSH_HOME 收进根内后，**不再复用全局登录**。三条补救：

1. **凭据拷贝**（不是软链接）
   `dsh-credentials-local` 用 `writeFileAtomic`（临时文件 + rename）落盘，软链接一次写入就被替换成普通文件——链接方案不可行。
   提供 `bin/sync-credentials`：从 `~/.dsh/.credentials.yaml` 拷进来并 `chmod 600`。
   DSH 会硬校验权限（`mode 777` 直接抛错），所以拷完必须 600。

2. **WSL 内登录需要浏览器**
   `bin/login` 把 dsh 输出里的授权 URL / device code 抓出来，写进 `state/login.json`，UI 显示成可点击链接，用户用 Windows 浏览器完成。

3. **作用域约束（重要）**
   只有通过 `<root>/bin/dsh` 调用的 DSH 才使用隔离 home。用户若在 WSL 里直接敲系统 `dsh`，用的仍是 `~/.dsh`——两套 profile 会分裂。
   因此：**所有托管操作一律走 `bin/dsh`**，UI 与 `init` 都不得直接调用系统 `dsh`。文档与 `--help` 要写明。

## 4. 解析优先级

```
SAM_ROOT:  --root  >  $DSH_SAM_ROOT  >  ~/.dsh-super-agent-manager
DSH_HOME:  固定 = $SAM_ROOT/dsh-home        （不读 $DSH_HOME，避免意外接管）
```

刻意**不继承** `$DSH_HOME`：用户全局设了 `DSH_HOME` 用于别的用途时，不该被本工具悄悄接管。
需要指向别处时，用 `config/config.json` 的 `dshHome` 显式覆盖（高级选项）。

也不跟随 `XDG_DATA_HOME` 等：一旦跟随，Windows 的 `runtime.json` 必须记录 WSL 内的实际路径，对称性破裂。默认路径固定，覆盖走 `--root`。

## 5. Windows 启动器架构

**npm 包在 Windows 上是启动器，不是服务。**真实 HTTP 服务只跑在 WSL 内。

反例（不采用）：Windows 侧跑 HTTP 服务、每次 API 调用 spawn 一个 `wsl` 进程——每条请求跨 VM 握手，慢且易断。

```
npx dsh-super-agent-manager
 ├─ 无 WSL            → 打印 wsl --install 指引（--yes 时尝试提权执行）
 ├─ 有 WSL 无 runtime → 执行 init（WSL 内装 toolchain）
 └─ 有 runtime        → wsl -e <root>/toolchain/node/bin/node <root>/web/cli.mjs
                        打印 URL，--open 唤起浏览器
```

两条约束：

- 跨边界一律走 `wsl.exe -e`，不读 `/mnt/c` 或 `\\wsl$` 做业务（9p 权限恒 0777，DSH 凭据校验会失败）。只读日志/诊断可用 UNC。
- `wsl.exe -l` 输出是 UTF-16 带 `\0`，解析前必须清洗空字节。

## 6. 代码分发

- **只装一次**：Windows 侧 `npm i -g`，`init` 把 `web/` 从包里复制到 `<root>/web/`
- 升级 = 重跑 `init --upgrade`（覆盖 `web/`，不动 `config/` `data/` `dsh-home/`）
- `init` 保持 **bash 脚本**：它要在系统 node 之外先下载 node 到 `toolchain/`，因此不能依赖 node 运行

## 7. 交付物

| 文件 | 作用 |
|---|---|
| `config.mjs` | 解析 SAM_ROOT / DSH_HOME，读写 `config/config.json` |
| `bin/init` | 建骨架 + 装 toolchain + 拷 `web/`；`--check` 只报告；`--upgrade` 只更新代码 |
| `templates/bin/*` | shim 模板，`@ROOT@` / `@DSH_HOME@` / `@NODE@` 占位符替换 |
| `cli.mjs` | 加平台分支：Linux 直跑；Windows 转 `wsl -e` |
| `bin/sync-credentials` | 从 `~/.dsh/.credentials.yaml` 拷凭据，600 |
| `bin/migrate-layout` | 从旧布局（`~/.local/share/dsh-superagent-prototype`）迁移，`--dry-run` + 回滚 |

## 8. 迁移风险（旧 → 新）

- profile 的 `link:` 依赖是**绝对路径**，`bundles/`、`source/` 路径一变就得重新 `dsh plugin add`
- `bin/dsh` 里写死 `DSH_HOME`，必须用模板重新生成
- 迁移期间必须停所有 profile 服务，否则状态库写入冲突
- `dsh-home/` 从旧根搬进来后，`.credentials.yaml` 权限可能被 cp 放宽 → 强制 `chmod 600`
