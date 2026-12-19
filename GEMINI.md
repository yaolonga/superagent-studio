# Development Conventions

- **Do NOT push (`git push`) or deploy to remote servers automatically after completing development.** Wait for the user to test and confirm before pushing.
- Use Chinese for non-technical prose in user responses.
- On Windows PowerShell 5.1, use `; if ($LASTEXITCODE -eq 0) { ... }` instead of `&&` when chaining commands.

## Monorepo Layout

- `references/` holds baseline imports of `dsh-superagent-manager` and `dsh-superagent` (with full Git history) for reference only. Do not edit code directly under `references/`.
- `packages/contracts` (`@superagent-studio/contracts`) holds shared protocol, git policy, environment, and agent configuration contracts (zero `@deepseek-ai/*` dependencies).
- `packages/agent-host` (`dsh-agent-host`) is the standalone, npm-publishable AgentHost runtime, local CLI management UI, and execution provider package (zero `@deepseek-ai/*` dependencies).
- `packages/superagent` (`dsh-superagent`) is the SuperAgent orchestration and DSH host bundle adapter, consuming `@superagent-studio/contracts` and `dsh-agent-host`.
- `packages/manager` (`dsh-superagent-manager`) is the unified Manager web console and Hub server (aligned to React 18.3.1), sharing `@superagent-studio/contracts`.
