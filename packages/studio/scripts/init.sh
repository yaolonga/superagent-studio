#!/usr/bin/env bash
# Creates / repairs the manager root (idempotent).
#
#   bash scripts/init.sh                 # 建骨架 + 缺什么装什么（Node / DSH / gh / Studio 内置 SuperAgent）
#   bash scripts/init.sh --with-lark     # 同时安装飞书 CLI (@larksuite/cli)
#   bash scripts/init.sh --with-browser  # 同时安装无头浏览器与中文字体（Chromium + Noto CJK，供无头截图使用）
#   bash scripts/init.sh --check         # 只报告
#   bash scripts/init.sh --upgrade       # 只刷新 shims（不动配置和数据）
#   bash scripts/init.sh --upgrade-node  # 仅升级内置 Node / npm，保留其他工具与系统 Node
#   bash scripts/init.sh --root <dir>
#
# Layout:
#   <root>/config/  dsh-home/  data/  toolchain/  bundles/  cache/  state/  logs/  bin/  _archive/
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG="$(cd "$HERE/.." && pwd)"
MODE=install
ROOT="${SUPERAGENT_STUDIO_HOME:-$HOME/.superagent-studio}"
DSH_VERSION="${DSH_VERSION:-0.2.1-rc.3}"
GH_VERSION="${GH_VERSION:-2.83.1}"
WITH_LARK="${WITH_LARK:-0}"
WITH_BROWSER="${WITH_BROWSER:-0}"

while [ $# -gt 0 ]; do
  case "$1" in
    --check) MODE=check; shift ;;
    --upgrade) MODE=upgrade; shift ;;
    --upgrade-node) MODE=upgrade-node; shift ;;
    --with-lark) WITH_LARK=1; shift ;;
    --with-browser) WITH_BROWSER=1; shift ;;
    --root) ROOT="$2"; shift 2 ;;
    --root=*) ROOT="${1#--root=}"; shift ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) shift ;;
  esac
done
case "$ROOT" in '~'*) ROOT="$HOME${ROOT#\~}" ;; esac

say() { printf '%s\n' "$*"; }
ok()  { printf '  [x] %s\n' "$*"; }
no()  { printf '  [ ] %s\n' "$*"; }
warn(){ printf '  [!] %s\n' "$*"; }

# Use explicitly configured proxy environment if provided by user/manager.
detect_proxy() {
  if [ -n "${HTTPS_PROXY:-${https_proxy:-${HTTP_PROXY:-${http_proxy:-}}}}" ]; then
    printf '%s' "${HTTPS_PROXY:-${https_proxy:-${HTTP_PROXY:-${http_proxy:-}}}}"
  fi
}

net_download() {
  local dest="$1" url="$2"
  if curl -fsSL --max-time 300 -o "$dest" "$url" 2>/dev/null; then
    return 0
  fi
  local proxy
  proxy="$(detect_proxy)"
  if [ -n "$proxy" ]; then
    say "  直连失败，尝试已配置的代理 ..."
    http_proxy="$proxy" https_proxy="$proxy" no_proxy=localhost,127.0.0.1 \
      curl -fsSL --max-time 300 -o "$dest" "$url" && return 0
  fi
  return 1
}

run_with_proxy_fallback() {
  if "$@"; then return 0; fi
  local proxy
  proxy="$(detect_proxy)"
  if [ -n "$proxy" ]; then
    say "  直连失败，尝试已配置的代理 ..."
    http_proxy="$proxy" https_proxy="$proxy" no_proxy=localhost,127.0.0.1 "$@" && return 0
  fi
  return 1
}

say "root:  $ROOT"
say "mode:  $MODE"
say ""

NODE_BIN="$ROOT/toolchain/node/bin/node"
NPM_CLI="$ROOT/toolchain/node/lib/node_modules/npm/bin/npm-cli.js"

# 同一份官方 SHASUMS256.txt 摘录供安装脚本和管理台读取，首次安装及手动升级都先验包再切换。
install_node() (
  local hashes="$HERE/node-runtime.sha256" node_os node_arch version current filename expected actual
  local dest="$ROOT/toolchain/node" stage archive switching=0 committed=0
  case "$(uname -s)" in
    Linux) node_os=linux ;;
    Darwin) node_os=darwin ;;
    *) warn '内置 Node 仅支持 Linux、WSL 和 macOS'; return 1 ;;
  esac
  case "$(uname -m)" in
    x86_64) node_arch=x64 ;;
    aarch64|arm64) node_arch=arm64 ;;
    *) warn '内置 Node 仅支持 x64 和 arm64'; return 1 ;;
  esac
  version="$(awk -F- 'NR==1 {print $2}' "$hashes")"
  filename="node-$version-$node_os-$node_arch.tar.gz"
  expected="$(awk -v name="$filename" '{sub(/\r$/, ""); if ($2 == name) print $1}' "$hashes")"
  if ! [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$expected" =~ ^[a-f0-9]{64}$ ]]; then
    warn "缺少 Node 校验信息：$filename"; return 1
  fi
  if [ -x "$NODE_BIN" ]; then
    current="$("$NODE_BIN" --version 2>/dev/null)"
    if [[ "$current" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] && awk -v a="${current#v}" -v b="${version#v}" 'BEGIN {
      split(a, x, "."); split(b, y, "."); for (i=1; i<=3; i++) if (x[i]!=y[i]) exit (x[i]+0 < y[i]+0)
    }'; then
      ok "内置 Node $current 已满足目标版本 $version"; return 0
    fi
  fi

  say "== 安装内置 Node $version =="
  mkdir -p "$ROOT/toolchain" || return 1
  stage="$(mktemp -d "$ROOT/toolchain/.node-install.XXXXXXXX")" || return 1
  archive="$stage/$filename"
  cleanup_node() {
    if [ "$committed" = 0 ] && [ "$switching" = 1 ] && [ ! -e "$stage/new" ] && [ -e "$dest" ]; then
      mv "$dest" "$stage/failed" || { warn "切换失败，请检查 $stage 和 $dest"; return; }
    fi
    if [ -e "$stage/previous" ] || [ -L "$stage/previous" ]; then
      if [ "$committed" = 1 ]; then
        local backup="$ROOT/_archive/node-${stage##*.}"
        if mkdir -p "$ROOT/_archive" && mv "$stage/previous" "$backup"; then
          say "  旧版已备份至 $backup"
        else
          warn "旧版保留在 $stage/previous"; return
        fi
      else
        mv "$stage/previous" "$dest" || { warn "恢复失败，旧版保留在 $stage/previous"; return; }
        warn '已恢复原来的内置 Node'
      fi
    fi
    rm -rf -- "$stage"
  }
  trap cleanup_node EXIT
  trap 'exit 1' HUP INT TERM
  if ! net_download "$archive" "https://nodejs.org/dist/$version/$filename" &&
     ! net_download "$archive" "https://nodejs.cn/download/$version/$filename"; then
    warn 'Node 下载失败，请检查网络或代理'; return 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum < "$archive")"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 < "$archive")"
  else
    warn '缺少 sha256sum 或 shasum，无法校验安装包'; return 1
  fi
  if [ "${actual%% *}" != "$expected" ]; then
    warn 'Node 安装包 SHA-256 校验失败'; return 1
  fi
  mkdir "$stage/new" && tar -xzf "$archive" -C "$stage/new" --strip-components=1 || return 1
  verify_node() {
    local executable="$1/bin/node" npm="$1/lib/node_modules/npm/bin/npm-cli.js"
    [ "$("$executable" --version)" = "$version" ] && [ -f "$npm" ] && "$executable" "$npm" --version >/dev/null
  }
  verify_node "$stage/new" || { warn '新版本 Node 或 npm 无法运行'; return 1; }
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    mv "$dest" "$stage/previous" || return 1
  fi
  switching=1
  mv "$stage/new" "$dest" || return 1
  verify_node "$dest" || { warn '切换后 Node 或 npm 验证失败'; return 1; }
  committed=1
  ok "内置 Node $version / npm 已就绪"
)

if [ "$MODE" = upgrade-node ]; then
  install_node || exit 1
  exit 0
fi

# ---------- 0. system prerequisites ----------
say "== 检查系统基础工具 =="
for sysbin in python3 git curl tar xz tmux; do
  if command -v "$sysbin" >/dev/null 2>&1; then
    ok "$sysbin ($(command -v "$sysbin"))"
  else
    warn "缺少系统工具 $sysbin（Ubuntu/Debian: sudo apt-get install -y python3 git curl xz-utils tmux；麒麟/RHEL: yum install -y python3 git curl xz tmux）"
    if [ "$sysbin" = python3 ]; then exit 1; fi
  fi
done
say ""

# ---------- 1. skeleton ----------
DIRS="config dsh-home dsh-home/profiles data/projects data/plugin-store data/plugins \
      bundles toolchain cache state logs bin _archive/removed-profiles"
if [ "$MODE" != check ]; then
  [ ! -L "$ROOT" ] || { warn '运行根不能是符号链接'; exit 1; }
  mkdir -p "$ROOT" || exit 1
  for dir in $DIRS; do
    [ ! -L "$ROOT/$dir" ] || { warn "运行目录不能是符号链接：$dir"; exit 1; }
    mkdir -p "$ROOT/$dir" || exit 1
  done
  chmod 700 "$ROOT/dsh-home"
fi

for dir in $DIRS; do
  if [ -d "$ROOT/$dir" ]; then ok "$dir/"; else no "$dir/"; fi
done

# ---------- 2. toolchain ----------
DSH_BIN="$ROOT/toolchain/dsh/bin/dsh"
GH_BIN="$ROOT/toolchain/gh/bin/gh"
LARK_BIN="$ROOT/toolchain/lark/bin/lark-cli"

arch="$(uname -m)"
case "$arch" in
  aarch64|arm64) garch=arm64 ;;
  *) garch=amd64 ;;
esac

if [ -x "$NODE_BIN" ]; then
  ok "node $("$NODE_BIN" --version)"
else
  no "node"
  if [ "$MODE" = install ]; then
    install_node || exit 1
  fi
fi
[ -x "$NODE_BIN" ] && export PATH="$ROOT/toolchain/node/bin:$PATH"

if [ -x "$DSH_BIN" ]; then
  ok "dsh $("$DSH_BIN" --version 2>/dev/null | tail -1)"
else
  no "dsh"
  if [ "$MODE" = install ] && [ -x "$NODE_BIN" ]; then
    say ""
    say "== 安装 DSH CLI $DSH_VERSION =="
    mkdir -p "$ROOT/toolchain/dsh"
    run_with_proxy_fallback "$NODE_BIN" "$NPM_CLI" \
      install --global --prefix "$ROOT/toolchain/dsh" \
      "@deepseek-ai/dsh@$DSH_VERSION" pnpm 2>&1 | tail -5 | sed 's/^/  /'
    [ -x "$DSH_BIN" ] && ok "dsh $("$DSH_BIN" --version 2>/dev/null | tail -1)"
  fi
fi

# Bundled pnpm is for the plugin library; Studio ships a prebuilt SuperAgent.
resolve_pnpm() {
  if [ -f "$ROOT/toolchain/dsh/lib/node_modules/pnpm/bin/pnpm.cjs" ]; then
    printf '%s' "$ROOT/toolchain/dsh/lib/node_modules/pnpm/bin/pnpm.cjs"
  elif [ -f "$ROOT/toolchain/dsh/lib/node_modules/pnpm/bin/pnpm.mjs" ]; then
    printf '%s' "$ROOT/toolchain/dsh/lib/node_modules/pnpm/bin/pnpm.mjs"
  elif [ -x "$ROOT/toolchain/dsh/bin/pnpm" ]; then
    printf '%s' "$ROOT/toolchain/dsh/bin/pnpm"
  fi
}
run_pnpm_cmd() {
  local entry="$1"; shift
  if [ -x "$entry" ] && [ "${entry%.cjs}" = "$entry" ] && [ "${entry%.mjs}" = "$entry" ]; then
    "$entry" "$@"
  else
    "$NODE_BIN" "$entry" "$@"
  fi
}

PNPM_BIN="$(resolve_pnpm)"
if [ -n "$PNPM_BIN" ]; then
  ok "pnpm $(run_pnpm_cmd "$PNPM_BIN" --version 2>/dev/null | tail -1)"
else
  no "pnpm"
  if [ "$MODE" = install ] && [ -x "$NODE_BIN" ]; then
    say ""
    say "== 安装内置 pnpm =="
    mkdir -p "$ROOT/toolchain/dsh"
    run_with_proxy_fallback "$NODE_BIN" "$NPM_CLI" \
      install --global --prefix "$ROOT/toolchain/dsh" pnpm 2>&1 | tail -5 | sed 's/^/  /'
    PNPM_BIN="$(resolve_pnpm)"
    [ -n "$PNPM_BIN" ] && ok "pnpm $(run_pnpm_cmd "$PNPM_BIN" --version 2>/dev/null | tail -1)"
  fi
fi

# GitHub CLI: reuse system binary if present, otherwise download release tarball.
if [ -x "$GH_BIN" ]; then
  ok "gh $("$GH_BIN" --version 2>/dev/null | head -1)"
else
  no "gh"
  if [ "$MODE" = install ]; then
    SYS_GH="$(command -v gh 2>/dev/null || true)"
    if [ -n "$SYS_GH" ] && [ -x "$SYS_GH" ]; then
      mkdir -p "$ROOT/toolchain/gh/bin"
      ln -sfn "$SYS_GH" "$GH_BIN"
      ok "gh（复用系统二进制：$SYS_GH）"
    else
      say ""
      say "== 安装 GitHub CLI $GH_VERSION =="
      mkdir -p "$ROOT/toolchain/gh" "$ROOT/cache"
      gh_tgz="$ROOT/cache/gh.tar.gz"
      gh_url="https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${garch}.tar.gz"
      say "  $gh_url"
      if net_download "$gh_tgz" "$gh_url" && [ -s "$gh_tgz" ]; then
        tar -xzf "$gh_tgz" -C "$ROOT/toolchain/gh" --strip-components=1 && rm -f "$gh_tgz"
        [ -x "$GH_BIN" ] && ok "gh $("$GH_BIN" --version 2>/dev/null | head -1)"
      else
        warn "GitHub CLI 下载失败，请检查网络或代理后重试"
      fi
    fi
  fi
fi

# Feishu CLI (optional, installed when --with-lark is passed).
if [ -x "$LARK_BIN" ]; then
  ok "lark-cli $("$LARK_BIN" --version 2>/dev/null | tail -1)"
else
  no "lark-cli（可选，启用飞书来源时需要）"
  if [ "$MODE" = install ] && [ "$WITH_LARK" = "1" ] && [ -x "$NODE_BIN" ]; then
    say ""
    say "== 安装飞书 CLI (@larksuite/cli) =="
    mkdir -p "$ROOT/toolchain/lark"
    run_with_proxy_fallback "$NODE_BIN" "$NPM_CLI" \
      install --global --prefix "$ROOT/toolchain/lark" @larksuite/cli 2>&1 | tail -5 | sed 's/^/  /'
    [ -x "$LARK_BIN" ] && ok "lark-cli $("$LARK_BIN" --version 2>/dev/null | tail -1)"
  fi
fi

# Headless browser + CJK fonts (optional, installed when --with-browser is passed).
SYS_BROWSER="$(command -v chromium || command -v chromium-browser || command -v google-chrome || command -v google-chrome-stable || true)"
if [ -n "$SYS_BROWSER" ]; then
  ok "无头浏览器（复用系统：$SYS_BROWSER）"
else
  no "无头浏览器（可选，Linux 服务器无头截图需要 chromium + fonts-noto-cjk）"
  if [ "$MODE" = install ] && [ "$WITH_BROWSER" = "1" ]; then
    say ""
    say "== 安装无头浏览器与中文字体 =="
    SUDO_CMD=""
    if [ "$(id -u)" -ne 0 ]; then
      if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
        SUDO_CMD="sudo -n"
      else
        warn "当前用户无免密 sudo 权限，跳过系统包安装；请手动执行："
        warn "  sudo apt install -y chromium fonts-noto-cjk"
        SUDO_CMD="__SKIP__"
      fi
    fi
    if [ "$SUDO_CMD" != "__SKIP__" ]; then
      if command -v apt-get >/dev/null 2>&1; then
        run_with_proxy_fallback sh -c "${SUDO_CMD} DEBIAN_FRONTEND=noninteractive apt-get update -qq && ${SUDO_CMD} DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends chromium fonts-noto-cjk" 2>&1 | tail -8 | sed 's/^/  /' \
          || warn "apt-get 安装 chromium 失败，请手动执行：sudo apt install -y chromium fonts-noto-cjk（Ubuntu 可尝试 chromium-browser）"
      elif command -v dnf >/dev/null 2>&1; then
        run_with_proxy_fallback ${SUDO_CMD:+$SUDO_CMD }dnf install -y chromium google-noto-sans-cjk-fonts 2>&1 | tail -8 | sed 's/^/  /' \
          || warn "dnf 安装 chromium 失败，请手动安装 chromium 与中文字体"
      elif command -v yum >/dev/null 2>&1; then
        run_with_proxy_fallback ${SUDO_CMD:+$SUDO_CMD }yum install -y chromium google-noto-sans-cjk-fonts 2>&1 | tail -8 | sed 's/^/  /' \
          || warn "yum 安装 chromium 失败，请手动安装 chromium 与中文字体"
      elif command -v apk >/dev/null 2>&1; then
        run_with_proxy_fallback ${SUDO_CMD:+$SUDO_CMD }apk add --no-cache chromium font-noto-cjk 2>&1 | tail -8 | sed 's/^/  /' \
          || warn "apk 安装 chromium 失败，请手动执行：apk add chromium font-noto-cjk"
      elif [ "$(uname -s)" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
        brew install --cask chromium 2>&1 | tail -8 | sed 's/^/  /' \
          || warn "brew 安装 chromium 失败，请手动安装 Chrome / Chromium"
      else
        warn "未识别系统包管理器，请手动安装 Chromium 与中文字体（或设置环境变量 STUDIO_SCREENSHOT_BROWSER）"
      fi
      SYS_BROWSER="$(command -v chromium || command -v chromium-browser || command -v google-chrome || command -v google-chrome-stable || true)"
      [ -n "$SYS_BROWSER" ] && ok "无头浏览器已就绪：$SYS_BROWSER"
    fi
  fi
fi

# ---------- 2.5 Studio-bundled SuperAgent runtime ----------
BUNDLE_INSTALLER="$PKG/scripts/install-bundled-superagent.sh"
say "== 检查 Studio 随包 SuperAgent =="
if [ "$MODE" = check ]; then
  bash "$BUNDLE_INSTALLER" --root "$ROOT" --package "$PKG" --check || exit 1
elif [ "$MODE" = install ]; then
  bash "$BUNDLE_INSTALLER" --root "$ROOT" --package "$PKG" || exit 1
fi

# ---------- 3. shims ----------
if [ "$MODE" != check ]; then
  say ""
  say "== 生成 bin/ =="
  bash "$PKG/scripts/gen-shims.sh" --root "$ROOT" || exit 1
fi

# ---------- 4. config ----------
if [ -f "$ROOT/config/config.json" ]; then
  ok "config/config.json"
else
  no "config/config.json"
fi
if [ "$MODE" != check ] && [ -x "$NODE_BIN" ]; then
  NODE_V=$("$NODE_BIN" --version 2>/dev/null | tr -d '\n')
  DSH_V=$("$DSH_BIN" --version 2>/dev/null | tail -1 | tr -d '\n')
  PNPM_V=""
  if [ -n "$PNPM_BIN" ] && [ -x "$PNPM_BIN" ]; then
    PNPM_V=$("$PNPM_BIN" --version 2>/dev/null | tr -d '\n')
  elif [ -n "$PNPM_BIN" ]; then
    PNPM_V=$("$NODE_BIN" "$PNPM_BIN" --version 2>/dev/null | tr -d '\n')
  fi
  GH_V=""
  [ -x "$GH_BIN" ] && GH_V=$("$GH_BIN" --version 2>/dev/null | head -1 | awk '{print $3}')
  "$NODE_BIN" -e '
    const { readFileSync, writeFileSync, existsSync } = require("node:fs")
    const [file, node, dsh, pnpm, gh] = process.argv.slice(1)
    const config = existsSync(file)
      ? JSON.parse(readFileSync(file, "utf8"))
      : { version: 1, port: 3090, dshHome: null, market: { indexes: ["https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json"] }, managedProfiles: [] }
    config.toolchain = { node: node || null, dsh: dsh || null, pnpm: pnpm || null, gh: gh || null }
    config.updates = {
      studioRepo: config.updates?.studioRepo ?? "yaolonga/superagent-studio",
    }
    config.updatedAt = new Date().toISOString()
    writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
  ' "$ROOT/config/config.json" "$NODE_V" "$DSH_V" "$PNPM_V" "$GH_V" 2>/dev/null \
    && ok "config.json 已记录工具链版本（node $NODE_V / dsh $DSH_V）"
fi

for file in config/env.local config/models.patch.yml; do
  if [ -f "$ROOT/$file" ]; then ok "$file"; else no "$file（首次启动后按需创建）"; fi
done

# ---------- 4.5 bundled local plugins ----------
if [ "$MODE" != check ] && [ -d "$PKG/templates/plugins" ]; then
  say ""
  say "== 同步内置本地插件 =="
  mkdir -p "$ROOT/data/plugins"
  for pdir in "$PKG/templates/plugins"/*; do
    [ -d "$pdir" ] || continue
    pname="$(basename "$pdir")"
    dest="$ROOT/data/plugins/$pname"
    if [ ! -d "$dest" ]; then
      cp -R "$pdir" "$dest"
      ok "已安装内置插件 data/plugins/$pname"
    else
      ok "内置插件已存在 data/plugins/$pname"
    fi
    if [ -x "$NODE_BIN" ] && [ -f "$dest/package.json" ]; then
      "$NODE_BIN" -e '
        const { readFileSync, writeFileSync, existsSync, mkdirSync } = require("node:fs")
        const { dirname } = require("node:path")
        const [catalogFile, pluginDir] = process.argv.slice(1)
        const pkg = JSON.parse(readFileSync(pluginDir + "/package.json", "utf8"))
        const name = pkg.name
        if (!name) process.exit(0)
        const spec = "link:" + pluginDir
        const catalog = existsSync(catalogFile)
          ? JSON.parse(readFileSync(catalogFile, "utf8"))
          : { version: 1, downloaded: [], market: { indexes: ["https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json"] }, updatedAt: null }
        if (!Array.isArray(catalog.downloaded)) catalog.downloaded = []
        const entry = {
          name,
          version: pkg.version || "0.0.0",
          spec,
          title: pkg.description || name,
          source: "bundled",
          note: "内置本地插件",
          core: false,
        }
        const idx = catalog.downloaded.findIndex(item => item.name === name)
        if (idx >= 0) catalog.downloaded[idx] = { ...catalog.downloaded[idx], ...entry }
        else catalog.downloaded.push(entry)
        catalog.updatedAt = new Date().toISOString()
        mkdirSync(dirname(catalogFile), { recursive: true })
        writeFileSync(catalogFile, JSON.stringify(catalog, null, 2) + "\n")
      ' "$ROOT/state/catalog.json" "$dest" 2>/dev/null && ok "已登记到插件库：$pname"
    fi
  done
fi

# ---------- 5. summary ----------
say ""
if [ "$MODE" = check ]; then
  say "检查完成。运行不带 --check 的同一命令进行安装。"
else
  say "初始化完成！现在可以配置共享模型、机器人身份并在「插件」页按需下载插件。"
fi
