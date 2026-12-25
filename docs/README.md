# 文档导航

仓库范围、包路径和常用命令见根目录 [AGENTS.md](../AGENTS.md)。本页维护现行规范和包文档入口。

## 产品与架构

[SuperAgent Studio 蓝图](architecture/superagent-studio-blueprint.md) 记录产品定位、项目运行方式、已有能力、待办优先级和验收场景。规划新功能时从这里开始。

## 仓库治理

- [仓库结构与包边界](architecture/repository-structure.md)
- [产品术语与命名规则](terminology.md)
- [工具链与支持矩阵](toolchain.md)
- [版本与发布单元](versioning.md)
- [Changesets 版本工作流](changesets.md)
- [npm 发布与产物校验](publishing.md)
- [发版指南](releasing.md)
- [贡献指南](../CONTRIBUTING.md)

## 验收记录

- [P2 工单恢复、多项目总览与调度基准](acceptance/runtime-recovery-performance.md)
- [P2 长会话、工作区分页与巡检基准](acceptance/runtime-history-performance.md)
- [Studio 执行工作区与界面性能优化](acceptance/studio-workspaces-ui-performance.md)

## 包文档

- [contracts](../packages/contracts/README.md)
- [core](../packages/core/README.md)
- [Studio](../packages/studio/README.md)
- [SuperAgent runtime](../packages/superagent/README.md)
- [AgentHost](../packages/agent-host/README.md)

## 文档维护规则

根 README 负责产品入口和快速开始；包 README 负责包的职责、入口、运行要求和发布边界；架构、术语、工具链和发布规则以本目录中的文档为准。历史评审和 references/ 资料用于追溯，不作为当前操作手册。
