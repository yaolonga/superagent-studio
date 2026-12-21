#!/usr/bin/env python3
"""Configures one dsh-superagent deployment through its management API.

    configure-project.py <port> <owner/repo> <base-clone> <allowed-login> <base-branch> <provider> <base-url> <profile> <initial-executor>

Order follows SETUP.md: GitHub Source, then Policy, then Execution. Every save may
restart the service, so the client re-reads the newest token for that profile.
"""
import glob
import http.cookiejar
import json
import os
import re
import shlex
import sys
import time
import urllib.error
import urllib.request

BASE_DIR = "@ROOT@"
GH_WRAPPER = os.environ.get("GH_AGENT_BIN", "").strip() or f"{BASE_DIR}/bin/gh-agent"

DEFAULT_RULES = [
    {"id": "copy", "name": "Copy fixes", "enabled": True,
     "instruction": "Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning."},
    {"id": "visual", "name": "Visual fixes", "enabled": True,
     "instruction": "Explicit implementation requests for local spacing, alignment, overflow or styling, with a specified target or an objectively established existing standard/correct state to restore. Locating an element or calling it inconsistent, unattractive or hard to understand does not establish a target. Do not invent visual style, information hierarchy, rendering or interaction decisions. No redesign, new interaction or behavior. A known spacing defect does not authorize adjacent undefined restyling; assess only a clearly separable authorized scope. If direction or scope is unsettled, observe only: no acknowledgement, worker or unsolicited question."},
]


def initial_executor_settings(executor, prepare, skill_directory="", mcp_layout=""):
    if skill_directory and mcp_layout:
        prepare += f" --skill-dir {shlex.quote(skill_directory)} --mcp-layout {shlex.quote(mcp_layout)}"
    elif executor != "dsh":
        prepare += f" --executor {shlex.quote(executor)}"
    if executor == "dsh":
        return {"prepare": prepare}
    target = f"local-{executor}"
    return {
        "prepare": prepare,
        "routing": {
            "schemaVersion": 1,
            "defaultTargetId": target,
            "targets": [
                {"id": "builtin-dsh", "kind": "embedded-dsh", "strategy": {"kind": "fixed"}},
                {"id": target, "kind": "hosted-agent", "providerId": executor,
                 "nodeId": "self", "strategy": {"kind": "fixed"}},
            ],
            "rules": [],
        },
    }


def main() -> None:
    if len(sys.argv) != 10:
        sys.exit(__doc__)
    port = int(sys.argv[1])
    repo = sys.argv[2]
    clone = sys.argv[3]
    allowed = sys.argv[4].strip()
    branch = sys.argv[5]
    if not re.fullmatch(r"[A-Za-z0-9._/-]+", branch) or ".." in branch:
        raise SystemExit("invalid base branch")
    profile = sys.argv[8]
    if not re.fullmatch(r"[a-z][a-z0-9-]*", profile):
        raise SystemExit("invalid profile name")
    executor = sys.argv[9]
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,31}", executor):
        raise SystemExit("unsupported initial executor")
    provider = sys.argv[6]
    forge_base = sys.argv[7].rstrip("/")
    token = os.environ.get("REPOSITORY_TOKEN", "").strip()
    if provider not in ("github", "gitea"):
        raise SystemExit("unsupported repository provider")
    if not re.fullmatch(r"[A-Za-z0-9._-]+", allowed):
        raise SystemExit("allowed account must be explicitly provided")

    bind_host = os.environ.get("BIND_HOST", "127.0.0.1").strip() or "127.0.0.1"
    base = f"http://{bind_host}:{port}"
    api = base + "/orchestrator/api"
    log_glob = f"{BASE_DIR}/bundles/dsh-superagent/.artifacts/*-{port}-*.log"
    # Tokens appear in the startup log of the profile that owns this port.
    opener = {"h": None}

    def connect(timeout=240):
        nonlocal base, api
        deadline = time.time() + timeout
        pat = re.compile(rf"http://([^/\s:]+):{port}/\?token=([A-Za-z0-9_-]+)")
        while time.time() < deadline:
            for candidate in sorted(glob.glob(f"{BASE_DIR}/bundles/dsh-superagent/.artifacts/*.log"), key=os.path.getmtime, reverse=True):
                text = open(candidate, encoding="utf-8", errors="replace").read()
                m = pat.search(text)
                if not m:
                    continue
                found_host, tok = m.group(1), m.group(2)
                base = f"http://{found_host}:{port}"
                api = base + "/orchestrator/api"
                jar = http.cookiejar.CookieJar()
                candidate_opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
                try:
                    candidate_opener.open(f"{base}/?token={tok}", timeout=15).read()
                    opener["h"] = candidate_opener
                    return
                except Exception:
                    continue
            time.sleep(2)
        raise SystemExit(f"panel on {port} did not come back")

    def call(method, path, body=None):
        req = urllib.request.Request(api + path, method=method)
        req.add_header("x-orchestrator-request", "1")
        req.add_header("Origin", base)
        req.add_header("Referer", base + "/")
        req.data = None
        if body is not None:
            req.data = json.dumps(body).encode()
            req.add_header("content-type", "application/json")
        try:
            with opener["h"].open(req, timeout=90) as r:
                return r.status, json.loads(r.read().decode() or "{}")
        except urllib.error.HTTPError as e:
            raw = e.read().decode()
            try:
                return e.code, json.loads(raw)
            except ValueError:
                return e.code, {"error": raw[:400]}

    def settings():
        status, body = call("GET", "/settings")
        if status != 200:
            raise SystemExit(f"GET settings failed: {status} {body}")
        return body

    def revision_of(block):
        body = settings()
        if block in ("policy", "eval", "executor"):
            return body["blocks"][block]["revision"]
        return next(s["revision"] for s in body["sources"] if f"source:{s['id']}" == block)

    def save(block, value):
        for attempt in range(1, 4):
            revision = revision_of(block)
            status, result = call("PUT", f"/settings/{block}", {"value": value, "revision": revision})
            print(f"  PUT settings/{block} (rev {revision}) -> {status}")
            if status == 200:
                return
            if status == 409 and attempt < 3:
                time.sleep(3)
                continue
            raise SystemExit(f"save of {block} failed: {status} {result}")

    def wait_setup(timeout=240):
        connect()
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            status, body = call("GET", "/state")
            if status == 200:
                last = body.get("setup", {}).get("problem")
                if last is None:
                    print("  setup: resolved")
                    return
                print(f"  setup still: {last.get('place')}/{last.get('code')} — {last.get('detail')}")
            time.sleep(5)
            try:
                connect(timeout=30)
            except SystemExit:
                pass
        raise SystemExit(f"setup did not resolve: {last}")

    print(f"== port {port}: {repo} ==")
    connect()
    settings_view = settings()
    registered = settings_view.get("executionProviders")
    if executor != "dsh" and isinstance(registered, list) and not any(item.get("id") == executor for item in registered):
        raise SystemExit(f"installed dsh-superagent does not support executor {executor}")
    source_entry = next((item for item in settings_view.get("sources", []) if item.get("id") == "github"), None)
    if not source_entry or source_entry.get("installed") is False:
        raise SystemExit("repository Source is not installed; update dsh-superagent first")
    if provider == "gitea":
        field_keys = {item.get("key") for item in source_entry.get("fields", []) if isinstance(item, dict)}
        if not {"provider", "baseUrl", "token"}.issubset(field_keys):
            raise SystemExit("installed dsh-superagent does not support Gitea; update it before creating this profile")
        path = forge_base.split("://", 1)[-1].partition("/")[2]
        if path:
            raise SystemExit("this dsh-superagent revision cannot use Gitea sites deployed under a URL path")
    base_branch = "" if not branch or branch == "HEAD" else branch.strip()
    source_config = {
        "repository": repo, "cli": GH_WRAPPER,
        "provider": provider,
        "baseUrl": forge_base,
        "baseBranch": base_branch,
        "pollSeconds": 60, "failuresBeforeError": 3,
        "observeIssues": False, "observePulls": False, "observeComments": False, "observeCi": False,
    }
    if provider == "gitea" and token:
        source_config["token"] = token
        source_config["cli"] = ""
    save("source:github", {"enabled": True, "config": source_config})
    wait_setup()
    save("policy", {"rules": DEFAULT_RULES, "sources": {"github": {"allowed": [{"id": allowed}], "admission": {}}}})
    wait_setup()
    clone_arg = shlex.quote(clone)
    fetch_url = shlex.quote(f"{forge_base}/{repo}.git")
    helper = shlex.quote(f"{BASE_DIR}/bin/prepare-profile-workspace")
    prepare = (f'git -C {clone_arg} fetch --no-tags {fetch_url} '
               f'"${{DSH_SUPERAGENT_GITHUB_PR_HEAD:-{branch}}}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" && '
               f'git -C {clone_arg} worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" '
               f'"refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"')
    prepare += f' && {helper} --profile {shlex.quote(profile)} --dir "$DSH_SUPERAGENT_DIR"'
    save("executor", initial_executor_settings(
        executor, prepare, os.environ.get("PROFILE_SKILL_DIRECTORY", ""), os.environ.get("PROFILE_MCP_LAYOUT", ""),
    ))
    wait_setup()
    print(f"  ready: allowlist=[{allowed}], base branch={branch}, clone={clone}")


if __name__ == "__main__":
    main()
