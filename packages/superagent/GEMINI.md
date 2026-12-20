# Project development notes

## Canonical monorepo entry point

All SuperAgent development, builds, tests, and releases run from the `superagent-studio` monorepo root. Do not treat `packages/superagent` as an independent checkout or install. From `仓库根目录`, use the package scripts or the script path below.

## Build and deploy

This source pipeline is for local DSH compatibility work, source-mode development, and explicitly authorized runtime synchronization. It is **not** the official Studio release or update path, and it must not create an independent SuperAgent plugin Release, branch upgrade, or rollback. The official Studio package is built by `packages/studio` `prepack`; its `.tgz` carries the matching SuperAgent runtime, while Studio uses AgentHost through a direct npm runtime dependency.

Start the Windows SuperAgent Studio first with `pnpm studio:build:start` from the monorepo root only when a live local Studio is explicitly needed. The isolated WSL source pipeline is:


```powershell
.\packages\superagent\scripts\build-and-deploy.ps1
```

The source pipeline can produce two runtime components for local compatibility checks:

- Bundled SuperAgent runtime: `packages/superagent/lib`, synchronized to `~/.superagent-studio/bundles/dsh-superagent` and mirrored back to the workspace package for source mode.
- AgentHost modules imported by SuperAgent are bundled into `packages/superagent/lib` at build time. The AgentHost CLI is not synchronized into the DSH bundle; Studio resolves the package's public `./cli` export directly for local model tests.

This source split does not change the official release unit: npm and GitHub Release consume the same Studio `.tgz`.

The source pipeline uses the monorepo root `pnpm-lock.yaml` and workspace snapshot. It must not depend on a sibling `superagent-studio` or `dsh-superagent-prototype-verify` checkout. Formal package installation and update do not require a client-side SuperAgent checkout, Git, or pnpm.

Run optional actions explicitly:

```powershell
.\packages\superagent\scripts\build-and-deploy.ps1 -CheckOnly
.\packages\superagent\scripts\build-and-deploy.ps1 -RestartProfile
.\packages\superagent\scripts\build-and-deploy.ps1 -ProxyAction Status
.\packages\superagent\scripts\build-and-deploy.ps1 -DeployServer63
```

`-CheckOnly` only verifies the WSL monorepo build and does not publish, restart a Profile, restart Windows AgentHost, or deploy Server 63. Profile restart, Windows AgentHost restart, and Server 63 deployment are separate opt-in actions. The ignored root `agent-host.config.json` must be supplied or created locally before restarting Windows AgentHost; never commit credentials or tokens.

The server deployment reads SSH credentials from the existing operations credentials file. Do not put credentials or tokens in source control.

## Remote connections and routing

Remote listener, outbound direct connection, and SuperAgent Studio Hub discovery have independent switches and may run together with the Profile. Resolve legacy and current switches through `remoteConnectionFlags` in `../contracts/src/connection-config.ts`; changing or disabling one connection must only stop the transports it owns.

Execution routing candidates come from local available runtimes and the registry's online nodes with available providers. Hub inventory is discovery information, not proof of an executable connection. Deduplicate candidates by executor kind, node and provider while preserving saved target IDs and rule references.
