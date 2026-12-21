# dsh-network-proxy

让 DeepSeek Harness 桌面端走代理访问外网的插件。

桌面启动器只在插件加载前读取一次 `HTTP_PROXY` / `HTTPS_PROXY` 等环境变量；Clash 等工具把代理写进 Windows 注册表而不是环境变量，所以桌面端一直直连。本插件在启动后接管进程级出站代理，提供三种模式：

- **直连（direct）**：不使用代理。
- **跟随系统（system）**：读取 Windows 系统代理（`HKCU\...\Internet Settings`），每 20 秒自动重读，Clash 开关/换端口后自动跟随。
- **手动设置（manual）**：填写 `http://host:port`（如 Clash 混合端口 `http://127.0.0.1:7897`）与可选的 `no_proxy` 绕过列表。

## 生效范围

通过 `@deepseek-ai/dsh-http-proxy` 替换 undici 的全局 dispatcher —— 也就是 Node 内置 `fetch` 所解析的 dispatcher。因此模型 SDK 的流式请求与 `dsh-web-fetch-http` 的网页抓取都会走代理，无需它们感知本插件。回环地址（localhost / 127.0.0.1 / ::1）始终直连。

不支持 PAC（自动配置脚本）；系统代理为 PAC 时会在诊断里说明并回退直连，请改用手动模式。Windows `ProxyOverride` 中的 IP 段通配（如 `192.168.*`）无法精确表达，会被丢弃并在诊断中提示（回环始终绕过）。

## 界面与工具

- **设置 → 网络代理**：三模式选择、手动地址/绕过列表、当前生效代理与诊断、连通性测试（默认抓取 `https://www.google.com/generate_204`）。
- **`network_proxy` 工具**：`action=status` 查看状态，`action=test` 测试外网可达性。修改代理属于授权操作，仅限用户在设置页完成，工具不可修改。

配置持久化在 `$DSH_HOME/dsh-network-proxy.json`，重启后保留。卸载/禁用插件会恢复之前的 dispatcher 与环境变量。

## 安装

```
plugin_manager install_bundle <本目录绝对路径>
```

## 结构

- `index.js` — Host 半：模式解析、注册表读取、全局代理安装/恢复、Web 路由、工具。
- `client.js` — Client 半：设置页与导航图标（仅用主题令牌 `--dsw-*`）。
- `cordis.patch.yml` — 组合补丁（insert 一行）。
- `locale/{en,zh}.json` — 插件元信息。
