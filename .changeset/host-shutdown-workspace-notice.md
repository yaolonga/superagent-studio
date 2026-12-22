---
"@superagent-studio/agent-host": patch
"@superagent-studio/studio": patch
---

修正 AgentHost 关闭会话时误写为 Studio 停止的原因；工作区识别新旧关闭记录，已结束工单不再显示正常清理告警，同时保留执行失败和停止未确认提示。
