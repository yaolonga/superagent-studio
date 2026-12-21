# Development Conventions

- **Do NOT push (`git push`) or deploy to remote servers automatically after completing development.** Wait for the user to test and confirm before pushing.
- Use Chinese for non-technical prose in user responses.
- On Windows PowerShell 5.1, use `; if ($LASTEXITCODE -eq 0) { ... }` instead of `&&` when chaining commands.

## Monorepo Layout

- `references/` holds baseline imports of `dsh-superagent-manager` and `dsh-superagent` (with full Git history) for reference only. Do not edit code directly under `references/`.
- `packages/contracts` (`@superagent-studio/contracts`) holds shared protocol, git policy, environment, and agent configuration contracts (zero `@deepseek-ai/*` dependencies).
- `packages/agent-host` (`@superagent-studio/agent-host`) is the standalone, npm-publishable AgentHost runtime, local CLI management UI, and execution provider package (zero `@deepseek-ai/*` dependencies).
- `packages/superagent` (`dsh-superagent`) is the SuperAgent orchestration and DSH host bundle adapter, consuming `@superagent-studio/contracts` and `@superagent-studio/agent-host`.
- `packages/studio` (`@superagent-studio/studio`; CLI: `superagent-studio`) is the SuperAgent Studio web console and Hub server (aligned to React 18.3.1), sharing `@superagent-studio/contracts`.

## Canonical Development Root

- `superagent-studio/` is the only supported development, build, test, and release entry point. Run package commands from the monorepo root with the pinned `pnpm@10.33.2`; do not depend on former sibling checkouts.
- Scripts under `packages/*` must resolve the monorepo root from their own location or Git metadata, not from the caller's current directory.
- WSL builds use the root `pnpm-lock.yaml` and workspace packages. Do not treat `packages/superagent` as an independent install or build repository.
- Keep runtime state under `~/.superagent-studio` separate from source paths. Studio does not read, migrate, rename, delete, or fall back to legacy `.dsh-*` runtime directories; existing legacy installs remain untouched for the old program. The ignored root `agent-host.config.json` is local configuration and must not contain committed credentials.

## Remote connections and forwarding

- Keep Profile remote-listener configuration in the existing Orchestrator settings; do not duplicate it in a generic Studio UI. Studio's host-side TCP forwarder is opt-in, disabled by default, and must require an explicitly configured non-loopback listen address. It is a transparent relay without source filtering or authentication; document that boundary and never bind all interfaces by default.
- The forwarder follows Studio process lifecycle. Keep per-port bind failures isolated and logged so one occupied port does not disable all other configured forwards. Do not deploy or push automatically.

## Studio Package and Bundled Runtime

- The official Studio npm package is `@superagent-studio/studio`, exposed as CLI `superagent-studio`. Its prepack builds the Studio and packages the version-matched SuperAgent runtime and built-in AgentHost CLI entry point. Do not create separate SuperAgent plugin release, update, branch, or rollback flows. Preserve the `dsh-superagent` identity and DSH compatibility; the standalone `@superagent-studio/agent-host` product and its release flow remain independent and unchanged.
- Formal Studio releases use tag `superagent-studio@vX.Y.Z`, exactly matching the package version. Retain the full tag in GitHub Release metadata; pass only the plain version (`X.Y.Z`) as the download target `job.to`.
- For Studio release CI, install the root-pinned `pnpm@10.33.2` and run `python3 packages/studio/tests/bundled-runtime.test.py` in isolation. Let the single Studio `pnpm pack` invoke `prepack`; validate the outer tarball and the bundled runtime with `python3 packages/studio/scripts/install-bundled-superagent.py --package <unpacked-package-directory> --verify`, then generate and verify `SHA256SUMS.txt`. Run workspace-dependent typechecks after prepack has emitted declaration files. Publish that exact `.tgz` to npm with `--ignore-scripts` and attach the same file and checksum to GitHub Release; do not pack or rebuild during publish. Keep the existing tag trigger and optional `NPM_TOKEN` publish condition.
- Runtime version matching is manifest-based: `studioVersion` equals the outer Studio package version, and `pluginVersion` equals the bundled `dsh-superagent` version; these two version strings need not be identical. Run the Python bundle verifier and isolated tests with POSIX Python (Linux, WSL, or macOS), not Windows Python; verification must not access an actual runtime root.
- Updates install only a SuperAgent runtime whose version matches its Studio package. The formal package and its update path must not require an independent SuperAgent repository, Git, or pnpm. Before an update, the user must stop every running Profile and clear any automatic-recovery intent; never stop Profiles automatically. Web and CLI launch flows commit both Studio and runtime only after the launcher confirms the new version is ready; on startup failure, restore both. If an update migrates a database or other persistent state, also restore a pre-update snapshot compatible with the restored version; never open newer-schema state with older runtime code. CLI update prepares the version, and the next `superagent-studio start` through the same entry point performs the switch. Source mode is built explicitly with root `pnpm build` or `pnpm studio:build`; formal self-update must not replace a development runtime.
