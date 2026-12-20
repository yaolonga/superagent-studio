#!/usr/bin/env bash
set -euo pipefail
command -v python3 >/dev/null || { echo 'Studio 随包运行时需要 Python 3' >&2; exit 1; }
exec python3 "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/install-bundled-superagent.py" "$@"
