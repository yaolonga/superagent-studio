# 发版指南

`superagent-studio` 使用独立的 Git Tag 前缀分别发布三个产物，互不拖累：

| 包 | Tag 格式 | 发布渠道 |
|---|---|---|
| `packages/agent-host` (`dsh-agent-host`) | `agent-host@v0.2.1` | npm + GitHub Release (`.tgz` + `SHA256SUMS.txt`) |
| `packages/manager` (`dsh-superagent-manager`) | `manager@v0.3.1` | npm + GitHub Release (`.tgz` + `SHA256SUMS.txt`) |
| `packages/superagent` (`dsh-superagent`) | `superagent@v0.2.1` | GitHub Release (`.tgz` + `SHA256SUMS.txt`) |

## 前置配置

在 GitHub 仓库 `Settings -> Secrets and variables -> Actions` 中配置：

- `NPM_TOKEN`：具有 `dsh-agent-host` 与 `dsh-superagent-manager` 发布权限的 npm Automation Token（未配置时工作流仍会打包并创建 GitHub Release，跳过 npm 上传）。

## 发版步骤

1. 更新对应包的 `package.json` `version` 字段并提交到 `main`。
2. 打标签并推送：

```bash
git tag agent-host@v0.2.1
git push origin agent-host@v0.2.1
```

`packages/contracts` (`@superagent-studio/contracts`) 为仓库内部私有包，构建发布时会自动内联到 `dsh-agent-host/lib/cli.js`、`dsh-superagent-manager/dist/server/*` 与 `dsh-superagent/lib/*` 中，无需单独发布到 npm。
