#!/usr/bin/env bash
# Generates <root>/bin/* from templates/bin by substituting paths.
#
#   bash bin/gen-shims [--root DIR]
#
# Templates keep the old flat layout's $BASE/<sub> names; this script rewrites them
# to the current layout (toolchain/, data/, bundles/, config/, state/).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATES="$HERE/../templates/bin"

ROOT="${SUPERAGENT_STUDIO_HOME:-$HOME/.superagent-studio}"
while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT="$2"; shift 2 ;;
    --root=*) ROOT="${1#--root=}"; shift ;;
    *) shift ;;
  esac
done
case "$ROOT" in '~'*) ROOT="$HOME${ROOT#\~}" ;; esac
ROOT="$(cd "$ROOT" 2>/dev/null && pwd || echo "$ROOT")"

DSH_HOME="$ROOT/dsh-home"
NODE="$ROOT/toolchain/node/bin/node"
mkdir -p "$ROOT/bin"

# Longest / most specific first so a shorter prefix never eats them.
rewrite() {
  sed \
    -e "s#\@ROOT\@#$ROOT#g" \
    -e "s#\@DSH_HOME\@#$DSH_HOME#g" \
    -e "s#\@NODE\@#$NODE#g" \
    -e 's#\$BASE/env\.local#$BASE/config/env.local#g' \
    -e 's#\$BASE/models\.patch\.yml#$BASE/config/models.patch.yml#g' \
    -e 's#\$BASE/machine-#$BASE/config/machine-#g' \
    -e 's#\$BASE/gh-agent-config#$BASE/state/gh-agent-config#g' \
    -e 's#\$BASE/cli#$BASE/toolchain/dsh#g' \
    -e 's#\$BASE/node#$BASE/toolchain/node#g' \
    -e 's#\$BASE/gh#$BASE/toolchain/gh#g' \
    -e 's#\$BASE/lark#$BASE/toolchain/lark#g' \
    -e 's#\$BASE/source#$BASE/bundles/dsh-superagent#g' \
    -e 's#\$BASE/projects#$BASE/data/projects#g' \
    -e 's#\$BASE/plugins#$BASE/data/plugins#g' \
    "$1"
}

count=0
for template in "$TEMPLATES"/*; do
  name="$(basename "$template")"
  rewrite "$template" > "$ROOT/bin/$name"
  chmod 700 "$ROOT/bin/$name"
  count=$((count + 1))
done

# gh is a symlink into the toolchain, created only when the binary exists.
if [ -x "$ROOT/toolchain/gh/bin/gh" ]; then
  ln -sfn "$ROOT/toolchain/gh/bin/gh" "$ROOT/bin/gh"
fi

echo "  generated $count shims in $ROOT/bin"
