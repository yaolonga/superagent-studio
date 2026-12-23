<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img alt="SuperAgent Studio" src="./assets/banner-light.svg" width="660" />
  </picture>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.19%2B%20%2F%2024%2B-339933?logo=node.js&logoColor=white" alt="Node.js ^22.19.0 or >=24.0.0" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.7" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-18.3.1-61DAFB?logo=react&logoColor=black" alt="React 18.3.1" /></a>
  <a href="#architecture"><img src="https://img.shields.io/badge/Platform-Windows%20(WSL2)%20%7C%20Linux%20%7C%20macOS-informational" alt="Platform" /></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> | <strong>English</strong>
</p>

**SuperAgent Studio** is the cross-platform local web console and executor Hub in the `superagent-studio` monorepo. It manages DSH profiles, SuperAgent runtime status, and executor configuration. The official Studio package bundles the matching SuperAgent runtime and uses the public AgentHost CLI through an npm runtime dependency for local agent model tests. The `dsh-superagent` identity and DSH profile compatibility remain; AgentHost keeps its independent product and release flow.

### Why This Project?

When running the SuperAgent prototype plugin in DeepSeek Harness (`dsh`), **each DSH profile can only manage a single project**. Running multiple projects on one machine requires creating and maintaining multiple isolated profiles by hand—repeatedly configuring ports, GitHub/Feishu sources, plugins, model providers, and guarding against cross-profile resource conflicts.

`SuperAgent Studio` was built to solve exactly that: visually **creating and managing multiple per-project profiles**, dramatically **simplifying GitHub and Feishu/Lark configuration** (bot authentication, repository/chat bindings, allowlists, and scope-conflict checks), and **syncing plugins and model providers across multiple profiles** alongside health diagnostics and Studio version checks. The SuperAgent runtime ships and updates with the Studio package.

> `SuperAgent Studio` is a single-user operations console. It shares a listening address and port with the executor Hub, defaulting to `127.0.0.1:3090`. It handles project orchestration, isolation, and visual configuration; DSH and `dsh-superagent` provide profile runtime semantics, while AgentHost supports external CLI execution.

---

## Key Features

- **Multi-Project & Multi-Profile Management for `dsh-superagent`**
  - Create isolated per-repository profiles in a few clicks (dedicated port, state directory, base clone, session history, and workspace registry) to run multiple SuperAgent projects concurrently.
  - Start, stop, restart, inspect live logs, and archive-delete profiles from one UI, with embedded keep-alive DSH panels (`iframe`).
  - Automatic cross-profile scope-conflict detection across repositories, Feishu chats, clone paths, ports, and broad `@mention` policies.
- **Simplified SuperAgent Configuration (GitHub & Feishu / Lark)**
  - **Streamlined GitHub setup**: Authenticate the global bot account via browser Device Flow OAuth or PAT (isolated in `gh-agent`), automatically verify repository push permissions, and configure repository, branch, and allowlist via forms.
  - **Streamlined Feishu / Lark setup** includes credential validation and automatic `.enc` backup and rollback. Each profile lets you select chats, listen modes (`@mentions` / all), and a roster sync chat (`syncChat`) without editing YAML patches.
- **Shared Plugin Library (Multi-Profile Sync)**
  - Search and download plugins from DSH market indexes (default built-in index with 7,000+ plugins).
  - Supports `npm` specs, local `link:` paths, and direct `.zip` / `.tar.gz` uploads extracted in pure Node.js with path-traversal and size-cap protection.
  - Download once into the shared library, select during profile creation, or **sync across multiple existing profiles** without auto-restarting running services.
- **Executors & Local Agent Catalog**
  - Manage the built-in DSH worker, Codex, Claude Code, and 24 ACP CLIs under **Resources → Executors**. Uninstalled CLIs show their installation source and can be installed individually under the active runtime root at `toolchain/agents/`.
  - New runtime roots bundle Node.js 24.24.0 LTS. Existing roots can upgrade Node separately from **Administration → Environment & Updates → Setup Guide**.
- **Shared Model & Provider Management (Multi-Profile Sync)**
  - Centrally configure `openai-completions`, `openai-responses`, and `anthropic-messages` providers in `models.patch.yml`, with API keys stored separately in `env.local` (`0600`).
  - Fetch remote model lists directly from provider `/models` endpoints; **configure once and sync across profiles**, while still allowing per-profile model overrides.
- **Environment Diagnostics & Studio Updates**
  - Parallel 20+ item health checks covering toolchains, DSH version walls, bot credentials, API keys, disk usage, archive pruning, and workspace/session consistency.
  - Studio updates carry the matching SuperAgent runtime and declare AgentHost as an npm runtime dependency. The launcher switches or rolls back Studio and runtime together after readiness checks.
- **Cross-Platform Host Architecture**
  - Runs the HTTP control plane and React UI natively on **Windows**, **Linux**, or **macOS**.
  - On Windows, `RuntimeAdapter` transparently bridges Linux DSH commands and files into **WSL2** via safe argument arrays (`wsl.exe`) and `\\wsl.localhost\...` with symlink support.

---

## Workbench and Projects

- **Workbench** summarizes activity and tickets that need attention. Go to **Projects → All Projects** to search, filter, start, stop, or archive projects. **Cross-Project Monitoring** shows activity from reachable projects over the last 24 hours.
- Inside a project, **Project Overview** has shortcuts to the activity flow, workspaces, dispatch and routing, node connections, and diagnostics. **Main Session** opens the current project's native DSH conversation. **Runtime Panel** opens the full DSH interface.
- **Theme & Appearance** in the toolbar changes the accent color and switches between light, dark, and system modes. The browser remembers your preferences.

![All Projects (sample data)](./assets/screenshots/project-list.png)

![Project Overview and shortcuts (sample data)](./assets/screenshots/project-workspace.png)

## Feature Screenshots

### Create a Project
Create an isolated per-project profile with a single form—picking plugins from the shared library and inheriting or overriding the model configuration.

![Create New Profile](./assets/screenshots/new-profile.png)

### Shared Plugin Library (Multi-Profile Sync)
Search and download plugins from the DSH market index, import via `npm`, local `link:`, or `.zip`/`.tar.gz` archives, and sync across multiple profiles.

![Shared Plugin Library](./assets/screenshots/plugins.png)

### Shared Model & Provider Management (Multi-Profile Sync)
Centrally manage model providers, fetch remote `/models` lists, isolate API keys in `env.local (0600)`, and sync across profiles while supporting per-profile overrides.

![Shared Model & Provider Management](./assets/screenshots/models.png)

### Bot Identity Setup (GitHub & Feishu / Lark)
Configure global GitHub (Device Flow / PAT) and Feishu/Lark bot identities through guided forms with automatic credential verification.

![Bot Identity Setup](./assets/screenshots/identity.png)

### Studio & Bundled Runtime Updates
The SuperAgent runtime ships, releases, and updates with the Studio package. Studio calls AgentHost's public CLI through its npm runtime dependency. There is no separate plugin Release, branch update, or rollback flow. Before switching, users must stop every running Profile and clear automatic-recovery intent. The launcher commits only when the new Studio and matching runtime are ready; startup failure restores both together.

![Updates & Releases](./assets/screenshots/updates.png)

---

## Architecture

```text
┌─ Presentation Layer   src/web/ (React 18.3.1 + TSX + Vite -> dist/web/)
│    api/client.ts · components/{Sidebar,Dialog,Dropdown,Icons} · pages/*
│
├─ Control Plane        src/server/ (TypeScript + Node http -> dist/server/{cli,index}.mjs)
│    ├─ cli.ts / index.ts        CLI flags, HTTP routing, token/cookie auth, static serving
│    ├─ infra/runtime.ts         Cross-platform RuntimeAdapter (Win <-> WSL2 / native POSIX)
│    ├─ infra/{config,exec,dsh-client}.ts
│    └─ services/{profile,catalog,checks,identity,updates,archive}.ts
│
└─ Runtime & Data Root  ~/.superagent-studio/  (inside WSL2 on Windows)
     ├─ config/       config.json · env.local (0600) · models.patch.yml
     ├─ dsh-home/     Isolated DSH_HOME (profiles, credentials, plugin state)
     ├─ data/         projects/<profile>/ · plugin-store/ · plugins/
     ├─ toolchain/    Isolated node · dsh · gh · lark
     ├─ bundles/      dsh-superagent (prebuilt bundled runtime linked into profiles)
     ├─ state/        token (0600) · catalog.json · gh-agent-config/ · profile intent and update transactions
     ├─ bin/          Generated shims (dsh · gh-agent · lark-bot · new-project · ...)
     └─ _archive/     Archived removed profiles
```

---

## Prerequisites

### Host Machine (runs the Web Console)
- **Node.js** `^22.19.0 || >=24.0.0`
- **Windows only**: **WSL2** with a Linux distribution (e.g. `Ubuntu-22.04`)

### Linux / WSL2 Runtime Environment
| Dependency | Required | Sharing / Isolation Strategy |
|---|---|---|
| `python3` | Yes | Shared from system `PATH` (used by `dsh-superagent` service scripts) |
| `git` (`>= 2.32`) | For project repositories | Shared from system `PATH`; not required to install or update the Studio package |
| `node` (`24.24.0` LTS) | Yes | Installed in `<root>/toolchain/node` during initial setup |
| `dsh` (`0.2.1-rc.3`) | Yes | Isolated in `<root>/toolchain/dsh` (pinned to satisfy `engines.dsh`) |
| `gh` (GitHub CLI) | For GitHub source | Binary placed/linked at `<root>/toolchain/gh/bin/gh`; auth isolated in `state/gh-agent-config` |
| `@larksuite/cli` | Optional (Feishu) | Installed in `<root>/toolchain/lark`; config isolated in `~/.lark-cli-dsh-superagent` |

Existing environments keep their current bundled Node version. Choose **Administration → Environment & Updates → Setup Guide → Upgrade Bundled Node** or run `bash scripts/init.sh --upgrade-node` on Linux, WSL2, or macOS. Append `--root <directory>` for a custom runtime root. The upgrade verifies the archive, backs up the old version under `<root>/_archive/`, and updates only the bundled Node and npm. Running services pick up the new version on their next start.

---

## Quick Start

> On Windows, just make sure WSL2 is installed (`wsl --install -d Ubuntu-22.04` in an elevated PowerShell). No manual toolchain commands inside WSL are required.

### 1. Install and Start Studio on the Host Machine

Once the requested version is published to npm, run in your **host terminal** (Windows PowerShell, macOS, or Linux):

```sh
npm install -g @superagent-studio/studio
superagent-studio start --open
```

The official package contains Studio and its matching SuperAgent runtime, with AgentHost installed as an npm runtime dependency. Installation and updates do not require a separate repository, Git, or pnpm.

For source development only, clone the monorepo and build explicitly using the root-pinned `pnpm@10.33.2`:

```bash
git clone https://github.com/yaolonga/superagent-studio.git
cd superagent-studio
pnpm install
pnpm studio:build
pnpm studio:start
```

The server prints an authenticated local URL (`http://127.0.0.1:3090/?token=...`). Root `pnpm build` builds the full workspace; `pnpm studio:build` builds Studio and its bundled runtime. Source mode keeps the development runtime, which formal self-update never replaces. After changing runtime sources, rerun one of these explicit builds.

### 2. One-Click Environment Initialization in the Web UI

Open the URL in your browser, go to **Administration → Environment & Updates → Setup Guide**, and click **Initialize Runtime Environment** (optionally check Feishu CLI):

- Automatically creates the `~/.superagent-studio` runtime layout
- Installs isolated Node, `DSH CLI`, `GitHub CLI` (reusing system `gh` if present), and optional Feishu CLI
- Verifies and installs the matching runtime bundled with Studio, generates shims, and seeds the plugin library; it does not clone or build a separate plugin repository
- Streams live logs in the browser and is fully idempotent

> If a minimal Linux/WSL image lacks `python3` / `curl` / `xz`, run `sudo apt-get update && sudo apt-get install -y python3 curl xz-utils` once and retry. Project cloning, workspaces, and version control additionally require Git; Studio software installation and updates do not.

### 3. Configure Models and Bot Identities, Then Create a Project

Follow the Setup Guide checklist: add a provider under **Resources → Models**, connect the GitHub or Feishu bot under **Administration → Identity & Channels**, then open **Projects → New Project**. To set a default worker or routing rules later, open **Settings → Execution Settings** inside the project.

For existing profiles, check `data/projects/<profile>/project.json`. The `repository` object holds `provider`, `baseUrl`, `repo` (`owner/name`), and `branch`. Each entry in `feishu.chats` or `dingtalk.chats` includes `chatId` and optionally `name` and `listen`. SuperAgent Studio does not automatically migrate the old top-level `repo` and `branch` fields or the old `chatId` and `chatIds` fields on each source.

### CLI Options

```bash
superagent-studio [start] [options]
superagent-studio update [version|latest] --source release|npm
superagent-studio version

Options:
  --port <port>     HTTP listen port (default: 3090, or env PORT)
  --host <addr>     HTTP listen address (default: 127.0.0.1, or env HOST; use 0.0.0.0 for LAN access)
  --root <dir>      Runtime root directory (default: ~/.superagent-studio, or env SUPERAGENT_STUDIO_HOME)
  --print-token     Print the authenticated URL and exit
  --open            Open the browser after startup
  --wsl-distro <d>  Select the WSL distribution on Windows
  -v, --version     Print the installed CLI version without starting the runtime
  -h, --help        Show help
```

---

`update` defaults to the latest stable GitHub Release; `update --source npm` uses npm registry metadata. Both prepare a prebuilt package without overwriting the global CLI. Stop Profiles and clear recovery intent first, then use the same `superagent-studio start` entry point to switch. See [CLI and npm distribution](docs/cli.md) for version selection, registries, and release checks.

## Updates

`@superagent-studio/studio` (CLI: `superagent-studio`) is the single Studio release and update unit. The `superagent-studio@vX.Y.Z` GitHub Release and npm package use the same `.tgz`, which includes a version-matched SuperAgent runtime and declares AgentHost as an npm runtime dependency. The `dsh-superagent` identity and DSH compatibility remain. The independent `@superagent-studio/agent-host` product and its existing release flow are unchanged.

Keep the real GitHub tag as `superagent-studio@vX.Y.Z`; the download task's `job.to` value is the plain version `X.Y.Z`. Formal package installation and updates do not require a separate SuperAgent repository, Git, or pnpm on the client.

Before an update, users must stop every running Profile and clear automatic-recovery intent. The updater never stops or changes Profiles and refuses to continue if the precondition is unmet. Web and CLI updates commit Studio and its matching runtime only after the launcher confirms the new version is ready; startup failure rolls both back together. CLI `update` prepares the version; the next switch occurs through the same `superagent-studio start` entry point.

For source development, run root `pnpm build` for the full workspace or `pnpm studio:build` for Studio and the runtime. Formal self-update does not replace a development runtime or fetch a separate SuperAgent branch.

---

## Development

```bash
pnpm --filter @superagent-studio/studio dev        # Vite frontend dev server (proxies /api to 127.0.0.1:3090)
pnpm --filter @superagent-studio/studio typecheck  # TypeScript type checking
pnpm --filter @superagent-studio/studio lint       # Biome linting
pnpm --filter @superagent-studio/studio format     # Biome formatting
pnpm --filter @superagent-studio/studio test       # Vitest unit & API smoke tests
pnpm studio:build                                  # Production build (tsup + Vite)
```

---

## Security Model

- **Network access** defaults to localhost. For LAN access, set the host to a network interface IP or `0.0.0.0` under **System → Server settings**, save, and restart SuperAgent Studio. The CLI resolves each setting independently, checking command-line options, environment variables, `config/server.json`, then defaults. Clients connect to the actual interface IP.
- **Authentication**: Constant-time token comparison (`timingSafeEqual`) exchanged for an `HttpOnly; SameSite=Strict` cookie.
- **Secret isolation**: API keys (`config/env.local`) and access token (`state/token`) use `0600` permissions (synchronized via `chmod 600` inside WSL2 on Windows).
- **Safe process execution**: All WSL and runtime subprocess calls use argument arrays (`execFile` / `spawn`), never shell string interpolation.
- **Safe archive extraction**: Pure-Node `.zip` / `.tar.gz` extractor blocks path traversal (`../`, absolute paths), caps file count and total extracted size (512 MB), and skips symlinks.

---

## License

This project is licensed under the [MIT License](./LICENSE).
