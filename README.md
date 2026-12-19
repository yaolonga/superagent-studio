<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img alt="SuperAgent Studio" src="./assets/banner-light.svg" width="660" />
  </picture>
</p>

# SuperAgent Studio

Unified Monorepo combining the Manager control console, AgentHost remote execution runtime, and SuperAgent orchestration/host adapters.

## Workspace Layout

- `packages/` — Active Monorepo packages (`manager`, `agent-host`, `plugin-dsh`, and shared layers)
- `references/` — Historical baseline snapshots imported with full Git history from `dsh-superagent-manager` and `dsh-superagent-prototype`
