#!/usr/bin/env bash
set -euo pipefail

fail() { printf 'AgentHost: %s\n' "$*" >&2; exit 1; }
[[ $# == 3 ]] || fail 'usage: build-agent-host-wsl.sh <monorepo-root> <manager-root> normal|force|check'
repo=$(realpath -e -- "$1")
root=$(realpath -e -- "$2")
mode=$3
case "$mode" in normal|force|check) ;; *) fail "Unknown build mode: $mode" ;; esac
[[ -f $repo/pnpm-workspace.yaml && -f $repo/pnpm-lock.yaml && -d $repo/packages/agent-host/src && -d $repo/packages/contracts/src ]] || fail 'Expected the superagent-studio monorepo root'
bundle="$root/bundles/dsh-superagent"
toolchain="$root/toolchain/node"
export PATH="$toolchain/bin:/usr/local/bin:/usr/bin:/bin"
pnpm_node="$toolchain/bin/node"
corepack="$toolchain/lib/node_modules/corepack/dist/corepack.js"
[[ -x $pnpm_node && -f $corepack ]] || fail 'Manager Node/Corepack toolchain is missing'
[[ $mode == check || ( -d $bundle && -w $bundle && ! -L $bundle ) ]] || fail 'Bundle is missing or not writable'

cache="$HOME/.cache/superagent-studio/$(printf '%s' "$root" | sha256sum | cut -c1-16)"
mkdir -p -- "$cache"
exec 9>"$cache/build.lock"
flock -n 9 || fail 'Another SuperAgent build is running for this manager'
work="$cache/agent-host-workspace"
mkdir -p -- "$work"

cd "$repo"
rsync -rcR --delete --delay-updates \
  --exclude='.git' --exclude='.artifacts' --exclude='node_modules' \
  --exclude='lib' --exclude='dist' --exclude='coverage' \
  -- packages/agent-host/ packages/contracts/ package.json pnpm-lock.yaml pnpm-workspace.yaml "$work/"
find "$work/packages" -type d \( -name lib -o -name dist \) -prune -exec rm -rf -- {} +
cd "$work"
if [[ $mode == force ]]; then
  "$pnpm_node" "$corepack" pnpm install --frozen-lockfile --ignore-scripts --force --filter @superagent-studio/contracts --filter @superagent-studio/agent-host
else
  "$pnpm_node" "$corepack" pnpm install --frozen-lockfile --ignore-scripts --filter @superagent-studio/contracts --filter @superagent-studio/agent-host
fi
"$pnpm_node" "$corepack" pnpm --filter @superagent-studio/contracts build
"$pnpm_node" "$corepack" pnpm --filter @superagent-studio/agent-host build

source="$work/packages/agent-host"
[[ -s $source/lib/cli.js && -s $source/package.json ]] || fail 'AgentHost build output is incomplete'
if [[ $mode == check ]]; then
  echo 'WSL AgentHost build verified without deployment'
  exit 0
fi

[[ $(stat -c %d "$cache") == "$(stat -c %d "$bundle")" ]] || fail 'Build cache and bundle must share a Linux filesystem'
stage_root=$(mktemp -d "$cache/agent-host-deploy.XXXXXXXX")
stage="$stage_root/agent-host"
mkdir -p -- "$stage/lib"
cp -a -- "$source/lib/." "$stage/lib/"
cp -- "$source/package.json" "$stage/package.json"
cp -- "$source/lib/cli.js" "$stage/lib/agent-host.js"
python3 - "$stage" <<'PY'
import pathlib, sys
root = pathlib.Path(sys.argv[1])
for path in root.rglob('*'):
    if path.is_symlink():
        raise SystemExit(f'Build output contains a symbolic link: {path}')
PY

target="$bundle/agent-host"
if [[ -L $target ]]; then fail 'AgentHost bundle target must not be a symbolic link'; fi
if [[ -e $target ]]; then
  python3 - "$stage" "$target" "$cache" <<'PY'
import ctypes, os, pathlib, sys, time
source, target, cache = map(pathlib.Path, sys.argv[1:])
libc = ctypes.CDLL(None, use_errno=True)
AT_FDCWD, RENAME_EXCHANGE = -100, 2
if libc.renameat2(AT_FDCWD, os.fsencode(source), AT_FDCWD, os.fsencode(target), RENAME_EXCHANGE):
    code = ctypes.get_errno()
    raise OSError(code, os.strerror(code), target)
previous = cache / f'previous-agent-host.{time.strftime("%Y%m%d-%H%M%S")}'
if os.path.lexists(previous): previous = cache / f'previous-agent-host.{time.time_ns()}'
os.rename(source, previous)
print(f'Previous AgentHost bundle retained at {previous}')
PY
else
  mv -- "$stage" "$target"
fi
echo 'Published only the AgentHost bundle from the monorepo snapshot'
