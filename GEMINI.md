# Development Conventions

- **Do NOT push (`git push`) or deploy to remote servers automatically after completing development.** Wait for the user to test and confirm before pushing.
- Use Chinese for non-technical prose in user responses.
- On Windows PowerShell 5.1, use `; if ($LASTEXITCODE -eq 0) { ... }` instead of `&&` when chaining commands.

## Monorepo Layout

- `references/` holds baseline imports of `dsh-superagent-manager` and `dsh-superagent` (with full Git history) for reference only. Do not edit code directly under `references/`.
- `packages/manager` is the unified Manager web console and Hub server (aligned to React 18.3.1).
- `packages/superagent` is the SuperAgent runtime, DSH bundle adapter, and AgentHost CLI (`dsh-agent-host`).
