/** Host (local POSIX or bridged WSL) read-only disk and worktree scanner; runs natively inside WSL to avoid 9P overhead. */
import { parseNodeStorageUsageSnapshot, type NodeStorageUsageSnapshot } from '@superagent-studio/contracts/storage-usage'
import { IS_WIN_HOST, rtExecWithInput } from '../../infra/runtime.js'
import { PATHS } from '../../infra/exec.js'

const SCAN_SCRIPT = String.raw`
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const DEPS_DIRS = new Set(['node_modules', '.venv', 'venv', '.pnpm-store', '.yarn', 'vendor']);
const BUILD_DIRS = new Set(['dist', 'build', '.next', '.nuxt', '.turbo', '.output', 'out', 'target', 'coverage']);
const MAX_FILES_TOTAL = 220000;
const SCAN_BUDGET_MS = 25000;
const MAX_WORKTREES_PER_PROJECT = 80;
const SHARED_ID = '__studio_shared__';

const root = process.argv[1] && process.argv[1] !== '-' ? process.argv[1] : process.argv[2];
if (!root) { process.stderr.write('Missing runtime root argument'); process.exit(2); }
const startedAt = Date.now();
const state = { seenInodes: new Set(), filesVisited: 0, deadline: startedAt + SCAN_BUDGET_MS, truncated: false };

function classify(name, cur) {
  if (cur === 'deps') return 'deps';
  if (DEPS_DIRS.has(name)) return 'deps';
  if (BUILD_DIRS.has(name)) return 'build';
  return cur;
}

function fileBytes(stat) {
  const size = Number(stat.size);
  if (process.platform !== 'win32' && stat.blocks !== undefined) {
    const blocks = Number(stat.blocks);
    if (Number.isFinite(blocks) && blocks >= 0) return Math.min(size, blocks * 512);
  }
  return Number.isFinite(size) && size > 0 ? size : 0;
}

async function scanTree(dir, initial = 'source') {
  let sourceBytes = 0, depsBytes = 0, buildBytes = 0, truncated = false;
  if (!fs.existsSync(dir)) return { sourceBytes, depsBytes, buildBytes, truncated };
  const stack = [{ dir, bucket: initial }];
  while (stack.length) {
    if (Date.now() > state.deadline || state.filesVisited >= MAX_FILES_TOTAL) {
      state.truncated = true;
      truncated = true;
      break;
    }
    const cur = stack.pop();
    let entries;
    try { entries = await fsp.readdir(cur.dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (Date.now() > state.deadline || state.filesVisited >= MAX_FILES_TOTAL) {
        state.truncated = true;
        truncated = true;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(cur.dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: full, bucket: classify(entry.name, cur.bucket) });
        continue;
      }
      if (!entry.isFile()) continue;
      state.filesVisited++;
      try {
        const info = await fsp.lstat(full, { bigint: true });
        if (info.isSymbolicLink() || !info.isFile()) continue;
        if (info.ino > 0n) {
          const key = info.dev + ':' + info.ino;
          if (state.seenInodes.has(key)) continue;
          state.seenInodes.add(key);
        }
        const b = fileBytes(info);
        if (cur.bucket === 'deps') depsBytes += b;
        else if (cur.bucket === 'build') buildBytes += b;
        else sourceBytes += b;
      } catch {}
    }
  }
  return { sourceBytes, depsBytes, buildBytes, truncated };
}

function readGitState(dir) {
  if (!fs.existsSync(path.join(dir, '.git'))) return { state: 'unknown' };
  try {
    const out = execFileSync('git', ['-C', dir, 'status', '--porcelain=v1', '--branch', '--untracked-files=normal'], {
      encoding: 'utf8', timeout: 2500, maxBuffer: 512 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    const lines = out.split(/\r?\n/);
    const header = lines.shift() || '';
    const branch = header.startsWith('## ') ? header.slice(3).split('...')[0].trim() : undefined;
    const dirty = lines.some(l => l.length >= 3);
    return { state: dirty ? 'dirty' : 'clean', branch };
  } catch {
    return { state: 'unknown' };
  }
}

function ratioHint(deps, build, total) {
  if (total <= 0) return '空目录';
  const dp = Math.round((deps / total) * 100);
  const bp = Math.round((build / total) * 100);
  if (dp >= 20 && bp >= 10) return '依赖约 ' + dp + '% · 产物约 ' + bp + '%';
  if (dp >= 20) return 'node_modules 等依赖约 ' + dp + '%';
  if (bp >= 15) return '构建产物约 ' + bp + '%';
  return '以仓库源码为主';
}

function readActiveHints(stateDir) {
  const activeNames = new Set();
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const dbFile = path.join(stateDir, 'orchestrator.sqlite');
    if (fs.existsSync(dbFile)) {
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const rows = db.prepare("SELECT worktree_name, state FROM ticket WHERE state != 'ended'").all();
        for (const r of rows) {
          if (r && typeof r.worktree_name === 'string' && r.worktree_name) activeNames.add(r.worktree_name);
        }
      } finally { db.close(); }
    }
  } catch {}
  return activeNames;
}

(async () => {
  let disk;
  try {
    const info = await fsp.statfs(root);
    const bs = Number(info.bsize);
    const totalBytes = Math.round(Number(info.blocks) * bs);
    const freeBytes = Math.round(Number(info.bavail) * bs);
    if (Number.isFinite(totalBytes) && totalBytes > 0 && Number.isFinite(freeBytes) && freeBytes >= 0) {
      disk = { totalBytes, freeBytes };
    }
  } catch {}

  const projects = [];
  const projectsRoot = path.join(root, 'data', 'projects');
  if (fs.existsSync(projectsRoot)) {
    let ids = [];
    try { ids = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch {}
    for (const profileId of ids) {
      const pDir = path.join(projectsRoot, profileId);
      const pStateDir = path.join(pDir, 'state');
      const categories = [];
      const activeNames = readActiveHints(pStateDir);

      // 1. Worktrees under state/work/*
      const workRoot = path.join(pStateDir, 'work');
      if (fs.existsSync(workRoot)) {
        let workDirs = [];
        try { workDirs = fs.readdirSync(workRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch {}
        const items = [];
        for (const name of workDirs) {
          const full = path.join(workRoot, name);
          const scanned = await scanTree(full, 'source');
          const total = scanned.sourceBytes + scanned.depsBytes + scanned.buildBytes;
          const git = readGitState(full);
          let mtime;
          try { mtime = fs.statSync(full).mtime.toISOString(); } catch {}
          const isActive = activeNames.has(name);
          items.push({
            id: crypto.createHash('sha256').update(full).digest('hex').slice(0, 20),
            path: full,
            name: git.branch || name,
            profileId,
            ...(git.branch ? { branch: git.branch } : {}),
            state: isActive ? 'active' : git.state,
            bytes: total,
            sourceBytes: scanned.sourceBytes,
            depsBytes: scanned.depsBytes,
            buildBytes: scanned.buildBytes,
            ...(mtime ? { lastActivityAt: mtime } : {}),
            ...(scanned.truncated ? { truncated: true } : {}),
          });
        }
        items.sort((a, b) => b.bytes - a.bytes);
        if (items.length) {
          const totalBytes = items.reduce((s, x) => s + x.bytes, 0);
          const totalDeps = items.reduce((s, x) => s + x.depsBytes, 0);
          const totalBuild = items.reduce((s, x) => s + x.buildBytes, 0);
          if (items.length > MAX_WORKTREES_PER_PROJECT) state.truncated = true;
          categories.push({
            kind: 'worktrees',
            label: 'Worktree 工作树',
            bytes: totalBytes,
            count: items.length,
            hint: ratioHint(totalDeps, totalBuild, totalBytes),
            worktrees: items.slice(0, MAX_WORKTREES_PER_PROJECT),
          });
        }
      }

      // 2. Base repo(s) under project dir
      let repoBytes = 0, repoCount = 0;
      for (const candidate of ['repo', 'repos', 'repository']) {
        const rd = path.join(pDir, candidate);
        if (fs.existsSync(rd)) {
          const res = await scanTree(rd, 'source');
          const b = res.sourceBytes + res.depsBytes + res.buildBytes;
          if (b > 0) { repoBytes += b; repoCount++; }
        }
      }
      if (repoBytes > 0) {
        categories.push({ kind: 'repos', label: '基础仓库与 .git 对象', bytes: repoBytes, count: repoCount, hint: '多 Worktree 共享对象池' });
      }

      // 3. Artifacts under state/remote-artifacts
      const artDir = path.join(pStateDir, 'remote-artifacts');
      if (fs.existsSync(artDir)) {
        const res = await scanTree(artDir, 'source');
        const b = res.sourceBytes + res.depsBytes + res.buildBytes;
        if (b > 0) {
          let cnt = 0;
          try { cnt = fs.readdirSync(artDir).length; } catch {}
          categories.push({ kind: 'artifacts', label: '产物与附件缓存', bytes: b, count: cnt, hint: 'state/remote-artifacts/' });
        }
      }

      // 4. State DB, logs, and remaining project config files
      let stateBytes = 0;
      for (const sub of ['logs']) {
        const d = path.join(pDir, sub);
        if (fs.existsSync(d)) {
          const res = await scanTree(d, 'source');
          stateBytes += res.sourceBytes + res.depsBytes + res.buildBytes;
        }
      }
      for (const base of [pDir, pStateDir]) {
        try {
          for (const e of fs.readdirSync(base, { withFileTypes: true })) {
            if (!e.isFile()) continue;
            try { stateBytes += fs.statSync(path.join(base, e.name)).size; } catch {}
          }
        } catch {}
      }
      if (stateBytes > 0) {
        categories.push({ kind: 'state', label: 'SQLite 与日志', bytes: stateBytes, count: 1, hint: 'orchestrator.sqlite / logs' });
      }

      if (categories.length) projects.push({ profileId, categories });
    }
  }

  // Shared Studio runtime / updates / toolchain
  const sharedCats = [];
  let runtimeBytes = 0, runtimeCnt = 0;
  for (const name of ['runtime', 'studio-updates', 'manager-updates', 'state']) {
    const d = path.join(root, name);
    if (fs.existsSync(d)) {
      const res = await scanTree(d, 'source');
      const b = res.sourceBytes + res.depsBytes + res.buildBytes;
      if (b > 0) { runtimeBytes += b; runtimeCnt++; }
    }
  }
  if (runtimeBytes > 0) {
    sharedCats.push({ kind: 'runtime', label: '随包与更新缓存', bytes: runtimeBytes, count: runtimeCnt, hint: 'runtime / updates / state' });
  }
  const tcDir = path.join(root, 'toolchain');
  if (fs.existsSync(tcDir)) {
    const res = await scanTree(tcDir, 'source');
    const b = res.sourceBytes + res.depsBytes + res.buildBytes;
    if (b > 0) {
      sharedCats.push({ kind: 'toolchain', label: 'Toolchain 与运行环境', bytes: b, count: 1, hint: 'Node / pnpm / Chromium' });
    }
  }
  if (sharedCats.length) projects.push({ profileId: SHARED_ID, categories: sharedCats });

  process.stdout.write(JSON.stringify({
    version: 1,
    scannedAt: new Date().toISOString(),
    scanDurationMs: Math.max(0, Date.now() - startedAt),
    stateDir: root,
    ...(disk ? { disk } : {}),
    projects,
    ...(state.truncated ? { truncated: true } : {}),
  }));
})();
`

/** Scans the host runtime root (directly on POSIX, or inside WSL natively on Windows). */
export async function scanHostStorageUsage(): Promise<NodeStorageUsageSnapshot> {
  const root = PATHS.root
  const nodeBin = IS_WIN_HOST ? `${root}/toolchain/node/bin/node` : process.execPath
  const result = await rtExecWithInput(nodeBin, ['-', root], SCAN_SCRIPT, { timeout: 35_000, maxBuffer: 4 * 1024 * 1024 })
  if (result.code !== 0) {
    // Fall back to `node` on PATH if the managed toolchain binary isn't present yet.
    const fallback = IS_WIN_HOST
      ? await rtExecWithInput('node', ['-', root], SCAN_SCRIPT, { timeout: 35_000, maxBuffer: 4 * 1024 * 1024 })
      : result
    if (fallback.code !== 0) {
      throw new Error(fallback.stderr?.trim() || result.stderr?.trim() || `主机空间扫描失败（exit ${fallback.code}）`)
    }
    const parsed = parseNodeStorageUsageSnapshot(JSON.parse(fallback.stdout))
    if (!parsed) throw new Error('主机空间扫描返回了无效结果')
    return parsed
  }
  const parsed = parseNodeStorageUsageSnapshot(JSON.parse(result.stdout))
  if (!parsed) throw new Error('主机空间扫描返回了无效结果')
  return parsed
}
