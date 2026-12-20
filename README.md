<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img alt="SuperAgent Studio" src="./assets/banner-light.svg" width="660" />
  </picture>
</p>

# SuperAgent Studio

Unified Monorepo combining the Manager control console, standalone AgentHost runtime, shared contracts, and SuperAgent orchestration/host adapters.

## Workspace Layout

- `packages/contracts` — Shared execution, remote protocol, git policy, and agent configuration contracts (`@superagent-studio/contracts`)
- `packages/agent-host` — Standalone remote execution node runtime, CLI management Web UI, and provider adapters (`dsh-agent-host`)
- `packages/manager` — Local Web management console & Execution Hub (`dsh-superagent-manager`, React 18.3.1)
- `packages/superagent` — SuperAgent orchestration & DSH host bundle adapter (`dsh-superagent`)
- `references/` — Baseline snapshots imported with full Git history from `dsh-superagent-manager` and `dsh-superagent`

## 环境要求

| 项目 | 要求 |
|---|---|
| Node.js | `^22.19.0` 或 `>=24.0.0`；与所有包的 `engines` 一致，推荐 Node 22/24 LTS |
