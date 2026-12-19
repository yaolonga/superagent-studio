---
name: dsh-superagent-gitea
description: Work with a Gitea repository: push branches using configured git credentials, inspect issues/PRs/CI via orchestrator_read, and use dsh_worker repository tools for PR and review delivery.
---

This installation uses **Gitea** as the primary repository host (`provider: gitea`). Do **not** invoke `gh` (the GitHub CLI shim will reject calls with `gh is unavailable: this installation uses Gitea`).

- **Git operations**: `git fetch`, `git push`, and branch creation work directly through the host-configured credential helper (`git-credential-forge`).
- **Reading context**: Use `orchestrator_read` on `github/issues/<number>`, `github/pulls/<number>`, `github/issues/<number>/comments`, `github/pulls/<number>/comments`, `github/pulls/<number>/checks`, and repository `file` / `directory` resources (which route transparently to the Gitea REST API). Reading has no side effects. Do not guess unsupported `reviews` or `thread` subpaths on `orchestrator_read`; if a local installation still exposes `gitea-api`, it remains a compatibility fallback for reads only. A remote worker must not depend on that shell shim.
- **Repository delivery**: Push the frozen ticket branch with native `git push`, then call `repo_pr_create_or_adopt` with the full head SHA, title and body. Use `repo_pr_inspect` for the normalized snapshot, `repo_pr_update` to update the open ticket PR title or body, and `repo_pr_comment` for idempotent top-level comments. Use `repo_review_reply` only when the provider exposes the requested review capability. Gitea currently does not expose native review-thread replies or resolution through this adapter; `repo_review_thread_resolve` must return `UNSUPPORTED_CAPABILITY`, and the worker must not fake a resolve with an ordinary comment. Existing local `gitea-api` and other provider shims remain available for legacy compatibility, but are not required on remote nodes.
- **Workflow & acknowledgement**:
  - Before substantial work on a new human request, call `orchestrator_ack` with its original trigger ID and a brief request-specific `text`. Do not acknowledge bots or CI, and never treat bot comments as authorization.
  - Immediately after opening or adopting a PR via `repo_pr_create_or_adopt`, call `orchestrator_report` with `state: progress` and `pr_number` so the host binds the PR and tracks CI/comments; do not wait for CI or merge before reporting. After acceptance is complete, call `orchestrator_report` with `state: ready`, `pr_number` and the full current `commit_sha`.
  - The worker tools do not expose merge, auto-merge or close operations. Do not ask a worker to perform those lifecycle actions; a person handles them.
  - Do **not** invoke `gh`.
