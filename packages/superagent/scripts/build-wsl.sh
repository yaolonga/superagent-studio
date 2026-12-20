#!/usr/bin/env bash
set -euo pipefail

fail() { printf 'SuperAgent: %s\n' "$*" >&2; exit 1; }
[[ $# == 3 ]] || fail 'usage: build-wsl.sh <monorepo-root> <manager-root> normal|force|check'
repo=$(realpath -e -- "$1")
root=$(realpath -e -- "$2")
mode=$3
case "$mode" in normal|force|check) ;; *) fail "Unknown build mode: $mode" ;; esac

[[ -f $repo/pnpm-workspace.yaml && -f $repo/pnpm-lock.yaml && -d $repo/packages/superagent/src && -d $repo/packages/agent-host/src ]] || fail 'Expected the superagent-studio monorepo root'
bundle="$root/bundles/dsh-superagent"
toolchain="$root/toolchain/node"
export PATH="$toolchain/bin:/usr/local/bin:/usr/bin:/bin"
pnpm=("$toolchain/bin/node" "$toolchain/lib/node_modules/corepack/dist/corepack.js" pnpm)
[[ -x ${pnpm[0]} && -f ${pnpm[1]} ]] || fail 'Manager Node/Corepack toolchain is missing'
[[ $mode == check || ( -d $bundle && -w $bundle && ! -L $bundle ) ]] || fail 'Bundle is missing or not writable'

cache="$HOME/.cache/superagent-studio/$(printf '%s' "$root" | sha256sum | cut -c1-16)"
mkdir -p -- "$cache"
exec 9>"$cache/build.lock"
flock -n 9 || fail 'Another SuperAgent build is running for this manager'
work="$cache/workspace"
mkdir -p -- "$work"

sync_sources() {
  cd "$repo"
  rsync -rcR --delete --delay-updates \
    --exclude='.git' --exclude='.artifacts' --exclude='node_modules' \
    --exclude='lib' --exclude='dist' --exclude='coverage' \
    --exclude='docs' --exclude='discuss' --exclude='tests' \
    -- package.json pnpm-lock.yaml pnpm-workspace.yaml packages/ "$work/"
}

sync_sources
# Build outputs in this private snapshot are disposable; never reuse stale generated files.
find "$work/packages" -type d \( -name lib -o -name dist \) -prune -exec rm -rf -- {} +
cd "$work"
install_flags=(install --frozen-lockfile --ignore-scripts
  --filter @superagent-studio/contracts
  --filter @superagent-studio/core
  --filter agent-host
  --filter dsh-superagent)
if [[ $mode == force ]]; then install_flags+=(--force); fi
"${pnpm[@]}" "${install_flags[@]}"

"${pnpm[@]}" --filter @superagent-studio/contracts build
"${pnpm[@]}" --filter @superagent-studio/core build
"${pnpm[@]}" --filter agent-host build
"${pnpm[@]}" --filter dsh-superagent build

for entry in \
  packages/superagent/lib/index.js \
  packages/superagent/lib/client.js \
  packages/superagent/lib/github-watch.js \
  packages/superagent/lib/feishu-watch.js \
  packages/superagent/lib/dingtalk-watch.js; do
  [[ -s $entry ]] || fail "Missing SuperAgent build output: $entry"
done
[[ -s packages/agent-host/lib/cli.js ]] || fail 'Missing AgentHost build output: packages/agent-host/lib/cli.js'
if [[ $mode == check ]]; then
  echo 'WSL monorepo build verified without publishing'
  exit 0
fi

[[ $(stat -c %d "$cache") == "$(stat -c %d "$bundle")" ]] || fail 'Build cache and bundle must share a Linux filesystem'
stage_root=$(mktemp -d "$cache/deploy.XXXXXXXX")
stage="$stage_root/package"
cleanup() {
  if [[ -d $stage_root && -z $(find "$stage_root" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
    rmdir -- "$stage_root"
  fi
}
trap cleanup EXIT

# pnpm deploy creates the standalone SuperAgent package layout and its runtime node_modules from the monorepo lockfile.
"${pnpm[@]}" --filter dsh-superagent deploy --legacy "$stage"
for entry in \
  lib/index.js \
  lib/client.js \
  lib/github-watch.js \
  lib/feishu-watch.js \
  lib/dingtalk-watch.js \
  package.json; do
  [[ -s $stage/$entry ]] || fail "Standalone SuperAgent package is incomplete: $entry"
done
mkdir -p -- "$stage/agent-host/lib"
cp -- "$work/packages/agent-host/lib/cli.js" "$stage/agent-host/lib/cli.js"
cp -- "$work/packages/agent-host/lib/cli.js" "$stage/agent-host/lib/agent-host.js"
cp -- "$work/packages/agent-host/package.json" "$stage/agent-host/package.json"
for entry in agent-host/lib/cli.js agent-host/lib/agent-host.js agent-host/package.json; do
  [[ -s $stage/$entry ]] || fail "Standalone AgentHost bundle is incomplete: $entry"
done

python3 - "$stage/lib" "$stage/agent-host" <<'PY'
import pathlib, sys

for name in sys.argv[1:]:
    root = pathlib.Path(name)
    for path in root.rglob('*'):
        if path.is_symlink():
            raise SystemExit(f'Build output contains a symbolic link: {path}')
PY

python3 - "$stage" "$bundle" "$cache" <<'PY'
import ctypes, os, pathlib, sys, time

source, target, cache = map(pathlib.Path, sys.argv[1:])
if target.is_symlink():
    raise SystemExit('Bundle target must not be a symbolic link')
libc = ctypes.CDLL(None, use_errno=True)
AT_FDCWD, RENAME_EXCHANGE = -100, 2

if not os.path.lexists(target):
    os.rename(source, target)
elif libc.renameat2(AT_FDCWD, os.fsencode(source), AT_FDCWD, os.fsencode(target), RENAME_EXCHANGE):
    code = ctypes.get_errno()
    raise OSError(code, os.strerror(code), target)

if os.path.lexists(source):
    previous = cache / f'previous.{time.strftime("%Y%m%d-%H%M%S")}'
    if os.path.lexists(previous):
        previous = cache / f'previous.{time.time_ns()}'
    os.rename(source, previous)
    print(f'Previous bundle retained at {previous}')
PY

echo 'Published the SuperAgent and AgentHost bundles from the monorepo snapshot'
