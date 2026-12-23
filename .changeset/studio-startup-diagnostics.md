---
"@superagent-studio/studio": patch
---

Studio 启动时如因项目未停止而无法切换内置 SuperAgent 运行包，会列出受影响的项目并给出查看、停止和重试步骤。保留原始失败原因，过滤 Windows 上 WSL 代理警告产生的乱码。
