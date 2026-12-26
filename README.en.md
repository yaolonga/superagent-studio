<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img alt="SuperAgent Studio" src="./assets/banner-light.svg" width="660" />
  </picture>
</p>

<p align="center">
  <strong>Multi-Project AI Engineering Control Plane, DSH Visual Console &amp; Execution Hub Built on the SuperAgent Paradigm</strong>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.19%2B%20%2F%2024%2B-339933?logo=node.js&logoColor=white" alt="Node.js ^22.19.0 or >=24.0.0" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.7" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-18.3.1-61DAFB?logo=react&logoColor=black" alt="React 18.3.1" /></a>
  <a href="#requirements"><img src="https://img.shields.io/badge/Platform-Windows%20(WSL2)%20%7C%20Linux%20%7C%20macOS-informational" alt="Platform" /></a>
  <a href="#cli--mcp-integration"><img src="https://img.shields.io/badge/MCP-stdio%20%26%20Streamable%20HTTP-6942b7" alt="MCP Server" /></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> | <strong>English</strong>
</p>

<p align="center">
  <img src="./assets/screenshots/studio-tour.gif" alt="SuperAgent Studio with DSH and SuperAgent interactive tour" width="100%" />
</p>

---

## Overview

**SuperAgent Studio** is a local and self-hosted multi-project AI engineering control plane and Execution Hub inspired by and extended from the open-source **`dsh-superagent` research prototype** by the DeepSeek Harness team.

In native **DeepSeek Harness (`dsh`)**, **SuperAgent** runs as a plugin inside a single DSH Profile dedicated to one repository. Running multiple projects in parallel across heterogeneous executors (Claude Code, Codex, OpenCode, Gemini CLI, etc.) while keeping unattended message delivery reliable quickly turns into repetitive manual operations and subtle failure modes.

SuperAgent Studio organizes this into a clean three-layer architecture:

- **DSH (DeepSeek Harness)**: the underlying agent runtime host and web session environment (one isolated Profile per project);
- **SuperAgent (`dsh-superagent` plugin)**: the proactive project orchestrator **embedded inside DSH** that listens, evaluates, opens tickets, dispatches workers, reviews results, and replies in-thread;
- **SuperAgent Studio**: the control plane coordinating multiple DSH Profiles and SuperAgent instances with a global flow map, shared resources & scaffolds, Execution Hub, global assistant approvals, CLI, and an MCP server.

> **Scope & positioning**: SuperAgent Studio is designed as a single-operator local / self-hosted operations console, not a multi-tenant SaaS. The console and Execution Hub share one listen address and port (default: `127.0.0.1:3090`).

---

## Table of Contents

- [What Is SuperAgent?](#what-is-superagent)
- [Relationship to the Upstream Prototype & Extensions](#relationship-to-the-upstream-prototype--extensions)
- [Key Capabilities](#key-capabilities)
- [Screenshots](#screenshots)
- [Architecture](#architecture)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [CLI & MCP Integration](#cli--mcp-integration)
- [Installation, Updates & Development](#installation-updates--development)
- [Security & Operational Boundaries](#security--operational-boundaries)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Acknowledgements & License](#acknowledgements--license)

---

## What Is SuperAgent?

**SuperAgent** is more than a chatbot—it is a **proactive coding-agent paradigm** built around the core principle from the upstream prototype ([000 Philosophy](packages/superagent/docs/000-philosophy.md)):

> **Take as little human attention as possible, and give as much value as possible.**

In practice, that means:

- **Acts only when asked or permitted by written rules**: requests must explicitly address the agent and originate from authorized operators or opened conversations;
- **Speaks only when action is required or a result is ready**: it acknowledges once, stays quiet while working, and reports back in the original conversation when ready, blocked, or failed (e.g., with a PR link);
- **Stops by impact, not by effort**: local edits run through to reviewable output, while design decisions pause with one concrete question;
- **Reports honestly**: drafts are clearly labeled, failures stay visible, and control-plane guardrails are never bypassed.

### Domain Concepts & Workflow

```mermaid
flowchart LR
    Source["Source<br/>GitHub / Feishu / DingTalk / Studio Assistant"] --> Thread["Thread & Trigger"]
    Thread -- "Existing subscription" --> Worker["Executor & Worktree<br/>Built-in DSH / Remote CLI"]
    Thread -- "New request" --> Eval["Evaluation & Policy<br/>Master session & authorization"]
    Eval --> Ticket["Ticket<br/>Queued · Running · Blocked · Waiting"]
    Ticket --> Worker
    Worker --> Review["Report & Review<br/>Commit / PR / CI / Acceptance"]
    Review --> Reply["In-thread Reply & Watchdog"]
```

| Concept | Description |
| --- | --- |
| **Source** | Unified inbound event adapter—GitHub (Issues / PRs / comments), Feishu (group chats / `@` / DMs), DingTalk, and the built-in `Studio` assistant source. |
| **Evaluation & Policy** | Evaluates whether an inbound message is an authorized task using allowlists, source rules, and prompts; proactive rules can start in observe-only mode. |
| **Thread & Subscription** | Links follow-ups to the original conversation thread. Once a Worker subscribes to a thread, subsequent messages route directly to it without duplicating tickets. |
| **Ticket** | Structured lifecycle record tracking origin, execution base branch, linked PR, CI checks, and state (queued, running, waiting for human, completed). |
| **Executor & Workspace** | Runs each ticket in an isolated git worktree and session via built-in DSH Workers, local CLIs, or remote AgentHost nodes (Claude Code, Codex, OpenCode, Gemini CLI). |
| **Report & Review** | Workers report progress, artifacts, commits, and acceptance evidence via structured tools (`orchestrator_report`), verified before replying or opening PRs. |
| **Watchdog** | Monitors stalled tickets, master-session anomalies, and completed-but-unreplied reports (`report_unanswered`) to prevent silent delivery drops. |

---

## Relationship to the Upstream Prototype & Extensions

This repository **draws from and builds upon the open-source `dsh-superagent` research prototype** by the DeepSeek Harness team (MIT License). While preserving its core domain model (`Source` / `Policy` / `Ticket` / thread subscription / DSH Cordis plugin), SuperAgent Studio systematically extends it for multi-project management, hybrid remote execution, and long-running reliability:

| Dimension | Upstream `dsh-superagent` Prototype | SuperAgent Studio Extensions |
| --- | --- | --- |
| **Multi-project scale** | One DSH Profile per GitHub repository | Isolated multi-project Profiles with conflict detection (repo, chat, port, directory), global flow map, and cross-project monitoring |
| **Sources & IM UX** | GitHub and optional Feishu | Adds DingTalk and `Studio` as a first-class source; Feishu supports long-lived Stream mode and interactive approval cards |
| **Configuration & ops** | Guided setup via `SETUP.md` and manual config files | Full visual web console (wizard, GitHub Device Flow / PAT, Feishu identity, separated model keys, skills, MCPs, 9,000+ plugin marketplace) |
| **Executors & routing** | Built-in DSH session Workers | Adds **Execution Hub** and standalone **`@superagent-studio/agent-host`** to schedule DSH, local CLI/ACP, and remote nodes with routing and concurrency limits |
| **Reliability & safety** | Research prototype baseline | Watchdog `report_unanswered` recovery, persistent SSE acks & notification Outbox retries, source-authorization consistency checks, upgrade mutex & atomic rollback |
| **Tooling & ecosystem** | Single-project DSH plugin panel | Embedded DSH panel & native main session plus **global assistant drawer** (tiered approvals), **Development Scaffolds**, and **hierarchical storage monitoring** |
| **External interop** | Internal to DSH host | Unified `superagent-studio` ops CLI plus **`stdio` & Streamable HTTP MCP server** with scoped `ssm_` tokens |
| **Packaging & layout** | Single research repository | Structured monorepo (`contracts`, `core`, `superagent`, `studio`, `agent-host`) shipping matched `dsh-superagent` bundles with Studio releases |

---

## Key Capabilities

| Area | Highlights |
| --- | --- |
| **Global Flow Map** | Default home displaying the dual-track topology (*Studio control plane* vs. *project direct sources*), fullscreen mode, project filtering, Watchdog health, and light/dark themes. |
| **Multi-Project Profiles** | Spawn isolated Profiles per repository (port, state directory, baseline clone, sessions, worktrees) with lifecycle controls and cross-Profile conflict checks. |
| **Embedded DSH & SuperAgent** | Embeds the real DSH runtime panel (with the `Superagent` plugin active in the left rail), native main session, tickets list, and multi-executor workspaces. |
| **Global Assistant & IM Approvals** | Cross-project diagnostics and dispatch from a slide-over drawer; risky operations require approval via web or Feishu interactive cards, plus headless page screenshots. |
| **Development Scaffolds** | Built-in `Rust / Tauri` desktop and `React + Node` fullstack starters (with `AGENTS.md`); 16:10 cover gallery, Git / ZIP / project export, lazy-loaded syntax-highlighted code tree, variable preview, toolchain preflight, and safe empty-repo initialization. |
| **Execution Hub & Nodes** | Manage built-in DSH Workers, local CLI / ACP agents, and remote AgentHost nodes with live discovery and Provider status. |
| **Storage Monitoring** | Phase 1 read-only breakdown across the host runtime root and online remote nodes (`Project → Host → Category → Worktree`), deduplicating shared git mirrors/hardlinks and flagging reclaimable clean worktrees. |
| **Shared Resources & Market** | Centralize model Providers (keys isolated from non-sensitive config), skills, MCP servers, and the DSH plugin index; sync selectively across projects. |
| **CLI & MCP Server** | Full ops CLI and `stdio` / `POST /mcp` (Streamable HTTP) endpoints with cumulative `read` (13) / `dispatch` (16) / `ops` (19) permission scopes. |

---

## Screenshots

> All screenshots were captured from a live local instance with private IPs, chat IDs, and tokens masked.

### Global Flow Map (Light / Dark Adaptive)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/screenshots/flow-map-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/screenshots/flow-map-light.png" />
    <img alt="Global Flow Map" src="./assets/screenshots/flow-map-light.png" width="100%" />
  </picture>
</p>

<details>
<summary>Compare light and dark themes</summary>

| Light Theme | Dark Theme |
| --- | --- |
| ![Global Flow Map - Light](./assets/screenshots/flow-map-light.png) | ![Global Flow Map - Dark](./assets/screenshots/flow-map-dark.png) |

</details>

### Inside a Project: SuperAgent Embedded in DSH

The screenshots below show the **`Superagent` plugin running directly inside DeepSeek Harness (`dsh`)**, orchestrated alongside tickets, multi-executor workspaces, and the native main session:

#### Embedded DSH Runtime Panel (`Superagent` Plugin)

The left DSH navigation loads the **`Superagent` plugin**, while the canvas shows live sources, triggers & threads, direct subscriptions, master-session evaluation, ticket routing, and the worker pool.

![Embedded DSH runtime panel with SuperAgent plugin](./assets/screenshots/project-dsh-panel.png)

#### Project Overview & Multi-Executor Workspaces

| Project Overview (Live Execution Flow) | Multi-Executor Workspaces (DSH / Claude Code / OpenCode) |
| --- | --- |
| ![Project Overview](./assets/screenshots/project-overview.png) | ![Multi-Executor Workspaces](./assets/screenshots/project-workspaces.png) |

#### Tickets Lifecycle & Native Master Session

| Tickets List (Sources · PR · CI Checks) | Native `dsh-superagent` Main Session |
| --- | --- |
| ![Tickets List](./assets/screenshots/project-tickets.png) | ![Native DSH Main Session](./assets/screenshots/project-dsh-session.png) |

### Global Assistant & Approval Cards

Invoke the assistant drawer from any page for cross-project diagnostics and task dispatch. Sensitive operations generate structured approval cards synced with Feishu interactive cards.

![Global Assistant and approval cards](./assets/screenshots/assistant-drawer.png)

### Projects & Remote Execution Hub

| All Projects | Remote Executors & Nodes (Execution Hub) |
| --- | --- |
| ![All Projects](./assets/screenshots/projects.png) | ![Remote Executors and Nodes](./assets/screenshots/execution-hub.png) |

### Development Scaffolds

Features a 16:10 app-window cover gallery, full-height adaptive code viewer (lazy directory loading, collapsed by default, vector file icons, syntax highlighting, sticky line numbers, and `{{var}}` placeholder highlights), and a unified import/export modal.

![Scaffolds Cover Gallery](./assets/screenshots/scaffolds-gallery.png)

| Lazy File Tree & Syntax Highlighting | Import / Export Scaffold Modal |
| --- | --- |
| ![Scaffold detail and syntax highlighting](./assets/screenshots/scaffolds-detail.png) | ![Import or export scaffold modal](./assets/screenshots/scaffolds-import.png) |

### Storage Monitoring & MCP Integration

| Hierarchical Storage Breakdown | MCP Server Settings & Scoped Tokens |
| --- | --- |
| ![Storage Monitoring](./assets/screenshots/storage.png) | ![MCP Server Settings](./assets/screenshots/mcp-settings.png) |

### Shared Models & Plugin Marketplace

| Shared Models & Providers | DSH Plugin Marketplace |
| --- | --- |
| ![Shared Models and Providers](./assets/screenshots/models.png) | ![DSH Plugin Marketplace](./assets/screenshots/plugins.png) |

---

## Architecture

```mermaid
flowchart TD
    User["Web Browser / Feishu Bot"] --> Studio
    AI["External AI Tools (Cursor / Claude / Codex / Antigravity)"] -- "stdio / Streamable HTTP (POST /mcp)" --> Studio
    CLI["superagent-studio CLI"] --> Studio

    subgraph Studio["packages/studio — Control Plane & Execution Hub"]
        Web["React Console (src/web)"]
        API["HTTP API / SSE / MCP (src/server)"]
        Assistant["Global Assistant & Approvals"]
        Hub["Execution Hub"]
        Scaffolds["Scaffold Engine"]
        Web <--> API
        Assistant --> API
        API --> Hub
        API --> Scaffolds
    end

    API -- "Local / WSL2 Runtime Root" --> DSH["DSH Profiles (Host Runtime)"]
    DSH -- "Cordis Plugin" --> SA["packages/superagent (dsh-superagent)"]
    SA --> Core["packages/core Tickets · Policy · Dispatch · Review"]
    Hub -- "WebSocket" --> Nodes["packages/agent-host Remote Nodes (CLI / ACP Providers)"]
```

### Monorepo Packages

| Path | Version | Responsibility | Distribution |
| --- | --- | --- | --- |
| `packages/studio` | `0.4.0` | Web console, Execution Hub, MCP server, `superagent-studio` CLI & release bundle | `@superagent-studio/studio` (includes matched SuperAgent runtime) |
| `packages/agent-host` | `0.3.0` | Standalone AgentHost runtime, local CLI management UI & Provider adapters | `@superagent-studio/agent-host` (independent versioning & release) |
| `packages/superagent` | `0.2.0` | `dsh-superagent` orchestrator plugin & DSH host adapter evolved from upstream | Bundled with Studio releases; not published separately |
| `packages/core` | — | Host-agnostic Ticket, Assignment, Policy & Engine domain core | Internal workspace package |
| `packages/contracts` | — | Shared execution protocol, remote messaging, Git policy & config contracts | Inlined at build time; not published separately |
| `references/` | — | Historical upstream snapshots and read-only baselines | Reference only |

Runtime state is separated from source code under `~/.superagent-studio` by default (bridged into the selected WSL distro on Windows hosts).

---

## Requirements

### Host Machine

| Requirement | Specification |
| --- | --- |
| **Node.js** | `^22.19.0` or `>=24.0.0` (Node 22 / 24 LTS recommended) |
| **Package manager (source builds)** | `pnpm@10.33.2` pinned at repository root |
| **Windows** | WSL2 with a Linux distribution (e.g., `Ubuntu-22.04`) when using a WSL runtime root |
| **Linux / macOS** | Native host execution with DSH runtime as needed |

### Runtime Dependencies

- `git`: repository cloning, worktrees, Git scaffold import, and empty-repo initialization;
- `python3`: helper Profile scripts and bundled-runtime verification;
- `@superagent-studio/agent-host` plus target CLI Providers on remote execution hosts;
- Chromium and CJK fonts for optional headless page screenshot support.

---

## Quick Start

### Option 1: Install Globally via npm (Recommended)

Once the corresponding version is published to npm:

```sh
npm install -g @superagent-studio/studio
superagent-studio start --open
```

Or run ephemerally with `npx`:

```sh
npx --yes --package @superagent-studio/studio@latest -- superagent-studio start --open
```

The startup log prints a local URL containing a session token (default: `http://127.0.0.1:3090/?token=...`). Keep that token private and never share full tokenized URLs publicly.

### Option 2: Run from Source

From the monorepo root:

```powershell
pnpm install
pnpm studio:build
pnpm studio:start
```

Managed background build/start and stop:

```powershell
pnpm studio:build:start
pnpm studio:stop
```

### First-Time Setup Checklist

1. Open the local Studio URL printed at startup.
2. Go to **Management → Env & Updates** to initialize the runtime root and toolchain.
3. Configure model Providers and API keys under **Resources → Models**, and GitHub / Feishu identities under **Management → Identity & Channels**.
4. Optionally pick or import a starter under **Resources → Scaffolds** and hand it off directly to New Project.
5. Create isolated project Profiles via **Projects → New Project**, and connect remote AgentHost nodes under **Resources → Executors**.

---

## CLI & MCP Integration

### Common CLI Commands

```sh
# Status & diagnostics
superagent-studio status --json
superagent-studio doctor --json

# Project operations
superagent-studio project list
superagent-studio project restart <project> --json
superagent-studio project tickets <project> --state open --limit 20
superagent-studio project logs <project> --lines 200

# Task dispatch & follow-ups
superagent-studio dispatch send --project <project> --title "Title" --text "Goal and acceptance criteria"
superagent-studio dispatch followup --project <project> --dispatch <dispatchId> --text "Additional requirement"

# Scaffolds, executors & storage
superagent-studio scaffold list --json
superagent-studio scaffold check-tools <scaffoldId> --json
superagent-studio executor list --json
superagent-studio storage status --json
```

### MCP Server (Cursor / Claude Desktop / Codex / Antigravity)

Tools are gated across three cumulative least-privilege scopes:

- `read` (13 tools): status, projects, tickets, threads, logs, scaffolds, executors, storage, and diagnostics;
- `dispatch` (16 tools, default for local `stdio`): adds task dispatch, follow-ups, and operation proposals (high-risk writes wait in the human approval queue);
- `ops` (19 tools): adds project lifecycle controls, ticket actions, and storage scans.

**Local `stdio` configuration:**

```json
{
  "mcpServers": {
    "superagent-studio": {
      "command": "superagent-studio",
      "args": ["mcp"]
    }
  }
}
```

**Remote Streamable HTTP (`POST /mcp`) scoped tokens:**

```sh
superagent-studio token create --label "cursor-remote" --scope dispatch
superagent-studio token list
superagent-studio token revoke <tok_id>
```

Remote clients connect to `http://<studio-host>/mcp` with `Authorization: Bearer ssm_...`, or bridge over a local `stdio` proxy. See [CLI & npm Distribution](packages/studio/docs/cli.md) for full details.

---

## Installation, Updates & Development

### Release & Upgrade Notes

- Studio releases use tag format `superagent-studio@vX.Y.Z`; standalone AgentHost uses `agent-host@vX.Y.Z`.
- `superagent-studio update` only downloads and verifies the target Studio bundle and matched runtime—it never stops Profiles automatically. Stop all running or auto-resume Profiles first, then run `superagent-studio start` from the same entrypoint to commit or roll back atomically.
- Source-mode checkouts are not overwritten by official self-updates.

### Common Development Commands

```powershell
# Package checks & builds
pnpm --filter @superagent-studio/studio typecheck
pnpm --filter @superagent-studio/studio test
pnpm --filter @superagent-studio/studio run build
pnpm hub:test

# Frontend Vite dev server
pnpm --filter @superagent-studio/studio dev

# Build standalone AgentHost
pnpm agent-host:build
```

For Windows + WSL2 workflows, see [Windows & WSL Local Development](packages/superagent/docs/windows-wsl.md).

---

## Security & Operational Boundaries

- **Loopback by default**: Studio and Execution Hub default to `127.0.0.1:3090`. Bind LAN interfaces explicitly under **Management → Server Settings** and restrict access with firewall rules; when binding `0.0.0.0`, clients should connect to the actual interface IP.
- **Credential isolation**: Keep access tokens, model API keys, GitHub / Feishu credentials, and MCP tokens (stored as SHA-256 digests on disk) out of Git commits, public issues, and screenshots.
- **MCP protections**: `/mcp` rejects cross-origin browser `Origin` requests and scoped tokens cannot access management cookies or token-management endpoints. Use TLS reverse proxies over untrusted networks.
- **Port forwarding caveat**: Windows / WSL TCP forwarding is disabled by default, requires a concrete private interface IP (never `0.0.0.0` or `::`), and provides no source filtering or auth layer.
- **Scaffold safety**: Export automatically excludes `.git`, `node_modules`, `target`, `dist`, `.env`, and common private keys. Empty-repo initialization checks `git ls-remote` first and never executes scripts embedded in templates.

---

## Documentation

| Topic | Link |
| --- | --- |
| Product blueprint & roadmap | [SuperAgent Studio Blueprint](docs/architecture/superagent-studio-blueprint.md) |
| SuperAgent philosophy & design | [000 Philosophy](packages/superagent/docs/000-philosophy.md) · [SuperAgent README](packages/superagent/README.md) |
| Repository structure & boundaries | [Repository Structure](docs/architecture/repository-structure.md) |
| CLI, MCP & port forwarding | [CLI & npm Distribution](packages/studio/docs/cli.md) |
| Execution Hub & routing | [Execution Hub](packages/studio/docs/execution-hub.md) |
| Profile lifecycle & recovery | [Profile Recovery](packages/studio/docs/profile-recovery.md) |
| Release & versioning | [Releasing Guide](docs/releasing.md) · [Studio Release Workflow](packages/studio/docs/release-workflow.md) |
| Windows & WSL development | [Windows & WSL Local Dev](packages/superagent/docs/windows-wsl.md) |
| Toolchain & terminology | [Toolchain](docs/toolchain.md) · [Terminology](docs/terminology.md) |
| Package READMEs | [AgentHost README](packages/agent-host/README.md) · [Studio README](packages/studio/README.en.md) · [Core README](packages/core/README.md) |

---

## Contributing

Issues and Pull Requests are welcome. Before opening a PR:

1. Run `typecheck`, relevant tests, and build checks for the packages you touch.
2. Never commit local runtime-root data, credentials, or unmasked screenshots containing tokens.
3. Follow [Changesets](docs/changesets.md) and the [Releasing Guide](docs/releasing.md) when preparing releases.

---

## Acknowledgements & License

- **Upstream prototype**: Inspired by and evolved from the open-source **`dsh-superagent`** research prototype by the DeepSeek Harness team. Sincere thanks to the original authors for their work on proactive coding-agent design.
- **License**: Released under the **[MIT License](./LICENSE)** (`Copyright (c) 2026 yaolonga`). `packages/superagent` retains the upstream copyright notice and MIT license text in [packages/superagent/LICENSE](./packages/superagent/LICENSE) (`Copyright (c) 2026 DeepSeek Harness Team`).
