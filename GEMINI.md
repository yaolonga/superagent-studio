# Project development notes

## Build and deploy

Use the one-command PowerShell pipeline from the repository root. Start the Windows Manager first with `npm run build:start` in its own repository.

```powershell
.\scripts\build-and-deploy.ps1
```

It builds an isolated source snapshot with WSL Node, reuses matching dependencies, publishes to the Manager bundle and Windows `lib`, ensures the Windows proxy is running, then restarts Windows AgentHost and verifies its Hub connection. Profile restart and server 63 deployment are opt-in. See [Windows and WSL development](docs/windows-wsl.md).

Run these independently as needed.

```powershell
.\scripts\build-and-deploy.ps1 -CheckOnly
.\scripts\build-and-deploy.ps1 -RestartProfile
.\scripts\build-and-deploy.ps1 -ProxyAction Status
.\scripts\build-and-deploy.ps1 -DeployServer63
```

The server deployment reads SSH credentials from the existing operations credentials file. Do not put credentials or tokens in this file or in source control.

## Remote connections and routing

Remote listener, outbound direct connection, and Manager Hub discovery have independent switches and may run together with the Profile. Resolve legacy and current switches through `remoteConnectionFlags` in `src/execution/remote/connection-config.ts`; changing or disabling one connection must only stop the transports it owns.

Execution routing candidates come from local available runtimes and the registry's online nodes with available providers. Hub inventory is discovery information, not proof of an executable connection. Deduplicate candidates by executor kind, node and provider while preserving saved target IDs and rule references.
