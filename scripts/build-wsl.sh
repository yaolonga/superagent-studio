#!/usr/bin/env bash
set -euo pipefail

fail() { printf 'SuperAgent: %s\n' "$*" >&2; exit 1; }
[[ $# == 3 ]] || fail 'usage: build-wsl.sh <repository> <manager-root> normal|force|check'
repo=$(realpath -e -- "$1")
root=$(realpath -e -- "$2")
mode=$3
case "$mode" in normal|force|check) ;; *) fail "Unknown build mode: $mode" ;; esac

bundle="$root/bundles/dsh-superagent"
toolchain="$root/toolchain/node"
export PATH="$toolchain/bin:/usr/local/bin:/usr/bin:/bin"
pnpm=("$toolchain/bin/node" "$toolchain/lib/node_modules/corepack/dist/corepack.js" pnpm)
[[ -x ${pnpm[0]} && -f ${pnpm[1]} ]] || fail 'Manager Node/Corepack toolchain is missing'
[[ -d $repo/src && -f $repo/package.json ]] || fail 'Missing SuperAgent sources'
[[ $mode == check || ( -d $bundle && -w $bundle && ! -L $bundle ) ]] || fail 'Bundle is missing or not writable'

cache="$HOME/.cache/dsh-superagent-manager/$(printf '%s' "$root" | sha256sum | cut -c1-16)"
mkdir -p -- "$cache"
exec 9>"$cache/build.lock"
flock -n 9 || fail 'Another SuperAgent build is running for this manager'
work=$(mktemp -d "$cache/build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT

sources=(src locale prompts skills scripts/dsh-superagent package.json pnpm-lock.yaml tsdown.config.ts tsconfig.json cordis.patch.yml)
sync_sources() {
  rsync -rcR --delay-updates --exclude=.git --exclude=.artifacts --exclude=node_modules -- "${sources[@]}" "$1/"
}

cd "$repo"
sync_sources "$work"
cd "$work"
sed -i 's/\r$//' scripts/dsh-superagent
chmod +x scripts/dsh-superagent

can_reuse_dependencies() {
  [[ $mode != force && -x $bundle/node_modules/.bin/tsdown ]] || return 1
  cmp -s package.json "$bundle/package.json" && cmp -s pnpm-lock.yaml "$bundle/pnpm-lock.yaml" || return 1
  python3 - "$bundle/node_modules" <<'PY'
import json, pathlib, sys

modules = pathlib.Path(sys.argv[1])
manifest = json.loads(pathlib.Path('package.json').read_text())
for name, version in (manifest['dependencies'] | manifest['devDependencies']).items():
    installed = modules / name / 'package.json'
    if not installed.is_file() or json.loads(installed.read_text()).get('version') != version:
        sys.exit(1)
PY
}

if can_reuse_dependencies; then
  echo 'Reusing installed WSL dependencies'
  if [[ $mode == check ]]; then
    cp -a --reflink=auto "$bundle/node_modules/./" node_modules
  else
    ln -s -- "$bundle/node_modules" node_modules
  fi
else
  echo 'Installing locked dependencies in the WSL build cache'
  install_flags=(--frozen-lockfile --ignore-scripts)
  if [[ $mode == force ]]; then install_flags+=(--force); fi
  "${pnpm[@]}" install "${install_flags[@]}"
fi
"${pnpm[@]}" build
for entry in lib/index.js lib/client.js lib/agent-host.js; do
  [[ -s $entry ]] || fail "Missing build output: $entry"
done
if [[ $mode == check ]]; then
  echo 'WSL build verified without publishing'
  exit 0
fi

[[ $(stat -c %d "$work") == "$(stat -c %d "$bundle")" ]] || fail 'Build cache and bundle must share a Linux filesystem'
sync_sources "$bundle"
python3 - "$bundle" "$cache" <<'PY'
import ctypes, os, pathlib, sys, tempfile

bundle, cache = map(pathlib.Path, sys.argv[1:])
libc = ctypes.CDLL(None, use_errno=True)
AT_FDCWD, RENAME_EXCHANGE = -100, 2

def publish(source, target):
    if not os.path.lexists(target):
        os.rename(source, target)
    elif libc.renameat2(AT_FDCWD, os.fsencode(source), AT_FDCWD, os.fsencode(target), RENAME_EXCHANGE):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), target)

modules = pathlib.Path('node_modules')
if not modules.is_symlink():
    backup = pathlib.Path(tempfile.mkdtemp(dir=cache, prefix='previous.')) / 'node_modules'
    modules.rename(backup)
    publish(backup, bundle / 'node_modules')
    if os.path.lexists(backup):
        print(f'Previous dependencies retained at {backup}')
try:
    publish('lib', bundle / 'lib')
except OSError:
    if not modules.is_symlink() and os.path.lexists(backup):
        publish(backup, bundle / 'node_modules')
    raise
PY
echo 'Published SuperAgent sources and lib to the WSL bundle'
