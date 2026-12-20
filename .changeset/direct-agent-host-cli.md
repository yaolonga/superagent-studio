---
"superagent-studio": patch
---

本机智能体模型测试改为调用 AgentHost npm 包的公开 CLI，避免在 SuperAgent 运行包中重复复制 AgentHost 命令入口。
