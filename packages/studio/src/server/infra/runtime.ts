/**
 * Cross-platform RuntimeAdapter:
 *   - On Linux / macOS: executes commands and accesses files natively.
 *   - On Windows: runs the HTTP server & React UI natively on the Windows host,
 *     bridging DSH runtime commands via `wsl.exe` (argument array, never shell-interpolated)
 *     and small config file I/O via `\\wsl.localhost\<distro>\...`. Heavy directory ops
 *     (rm/mv/cp) execute inside WSL natively so they stay fast and avoid 9P overhead.
 */
import { type ChildProcess, execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  type Dirent,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, posix } from 'node:path'

export interface WslDetection {
  available: boolean
  distro: string | null
  distros: string[]
  user: string | null
  defaultUser: string | null
  home: string
}

function detectWsl(): WslDetection {
  const preferred = process.env.SUPERAGENT_MANAGER_WSL_DISTRO?.trim() || ''
  const preferredUser = process.env.SUPERAGENT_MANAGER_WSL_USER?.trim() || ''
  const winUser = (process.env.USERNAME ?? 'user').toLowerCase()
  const listed = spawnSync('wsl.exe', ['-l', '-q'], { encoding: 'buffer', timeout: 10_000 })
  if (listed.status !== 0) {
    return {
      available: false,
      distro: null,
      distros: [],
      user: null,
      defaultUser: null,
      home: `/home/${winUser}`,
    }
  }
  const distros = listed.stdout
    .toString('utf16le')
    .replace(/\0/g, '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (!distros.length) {
    return {
      available: false,
      distro: null,
      distros: [],
      user: null,
      defaultUser: null,
      home: `/home/${winUser}`,
    }
  }
  const distro = (preferred && distros.includes(preferred) ? preferred : distros[0]) ?? distros[0]

  // Auto-detect the target Linux user: explicit env > user owning the Studio runtime > matching winUser > default WSL user.
  let user: string | null = preferredUser || null
  let home = `/home/${winUser}`
  if (!user) {
    const uncHomeRoot = `\\\\wsl.localhost\\${distro}\\home`
    try {
      const homeUsers = readdirSync(uncHomeRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
      const owner =
        homeUsers.find(
          u => existsSync(`${uncHomeRoot}\\${u}\\.superagent-studio`),
        ) ?? homeUsers.find((u) => u.toLowerCase() === winUser)
      if (owner) {
        user = owner
        home = `/home/${owner}`
      }
    } catch {
      /* fall through to sh $HOME probe */
    }
  }
  if (!user) {
    const homeRes = spawnSync('wsl.exe', ['-d', distro, '--', 'sh', '-c', 'printf %s "$HOME"'], {
      encoding: 'utf8',
      timeout: 10_000,
    })
    if (homeRes.status === 0 && homeRes.stdout.trim().startsWith('/')) {
      home = homeRes.stdout.trim()
    }
  } else {
    home = user === 'root' ? '/root' : `/home/${user}`
  }
  let defaultUser: string | null = null
  if (user) {
    const defRes = spawnSync('wsl.exe', ['-d', distro, '--', 'id', '-un'], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    if (defRes.status === 0 && defRes.stdout.trim()) {
      defaultUser = defRes.stdout.trim()
    }
  }
  return { available: true, distro, distros, user, defaultUser, home }
}

export const IS_WIN_HOST = process.platform === 'win32'
export const WSL_INFO: WslDetection = IS_WIN_HOST
  ? detectWsl()
  : { available: false, distro: null, distros: [], user: null, defaultUser: null, home: homedir() }
const NEEDS_WSL_CHOWN = Boolean(
  IS_WIN_HOST &&
    WSL_INFO.available &&
    WSL_INFO.distro &&
    WSL_INFO.user &&
    WSL_INFO.defaultUser &&
    WSL_INFO.defaultUser !== WSL_INFO.user,
)

export const RUNTIME_HOME: string = IS_WIN_HOST ? WSL_INFO.home : homedir()

export function isRunningInWslLinux(): boolean {
  if (process.platform !== 'linux') return false
  try {
    return /microsoft/i.test(readFileSync('/proc/version', 'utf8'))
  } catch {
    return false
  }
}

/** Converts a host package path to the POSIX path used by the managed runtime. */
export function toRuntimePath(hostPath: string): string {
  if (!IS_WIN_HOST) return hostPath
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(hostPath)
  if (drive) return `/mnt/${drive[1]!.toLowerCase()}/${drive[2]!.replace(/\\/g, '/')}`
  return hostPath.replace(/\\/g, '/')
}

/** True when DSH runs inside WSL (either Windows host bridging to WSL, or running directly inside WSL). */
export const USES_WSL = IS_WIN_HOST || isRunningInWslLinux()

/** Converts a POSIX runtime path (e.g. `/home/yaolong/...`) to a host-accessible fs path. */
export function toHostPath(runtimePath: string): string {
  if (!IS_WIN_HOST) return runtimePath
  if (!WSL_INFO.distro) return runtimePath
  if (/^[A-Za-z]:\\|^\\\\/.test(runtimePath)) return runtimePath
  const normalized = runtimePath.startsWith('/') ? runtimePath : `/${runtimePath}`
  return `\\\\wsl.localhost\\${WSL_INFO.distro}${normalized.replace(/\//g, '\\')}`
}

/** Safe filesystem helpers that transparently map POSIX runtime paths on Windows. */
export const rtExists = (p: string): boolean => {
  if (IS_WIN_HOST && !WSL_INFO.available) return false
  const host = toHostPath(p)
  try {
    if (existsSync(host)) return true
    if (IS_WIN_HOST) {
      // On Windows, Node's existsSync/lstatSync returns false/EISDIR for Linux symlinks
      // exposed over \\wsl.localhost\... (9P reparse points). Fall back to parent readdir.
      const parent = dirname(host)
      const name = basename(host)
      if (parent && parent !== host && name && existsSync(parent)) {
        return readdirSync(parent).includes(name)
      }
    }
    return false
  } catch {
    return false
  }
}

export const rtReadText = (p: string): string => readFileSync(toHostPath(p), 'utf8')
export const rtReadBuffer = (p: string): Buffer => readFileSync(toHostPath(p))

export function rtReadJson<T = any>(p: string): T | undefined {
  try {
    return JSON.parse(rtReadText(p)) as T
  } catch {
    return undefined
  }
}

function wslChownAndChmod(p: string, mode?: number): void {
  // 宿主机临时文件仍由 Windows 管理；只有 POSIX 运行时路径送入 WSL。
  if (!IS_WIN_HOST || !WSL_INFO.available || !WSL_INFO.distro || !p.startsWith('/')) return
  const owner = WSL_INFO.user ? `${WSL_INFO.user}:${WSL_INFO.user}` : ''
  // wsl.exe 对 sh -c 的位置参数会再解析；直接传命令数组，避免条件被静默展开为空。
  const apply = (command: string, args: string[]) => {
    const result = spawnSync('wsl.exe', ['-d', WSL_INFO.distro!, '--', command, ...args], {
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    })
    if (result.status !== 0) {
      throw new Error(`设置运行时文件权限失败（${p}）：${result.error?.message || result.stderr?.trim() || command}`)
    }
  }
  if (owner) apply('chown', ['-h', '--', owner, p])
  if (mode !== undefined) apply('chmod', [mode.toString(8), '--', p])
}

export function rtMkdir(p: string): void {
  const host = toHostPath(p)
  if (existsSync(host)) return
  if (NEEDS_WSL_CHOWN && p.startsWith('/') && WSL_INFO.distro && WSL_INFO.user) {
    try {
      rtExecSync('mkdir', ['-p', '--', p])
      return
    } catch {
      const created = spawnSync('wsl.exe', ['-d', WSL_INFO.distro, '--', 'mkdir', '-p', '--', p], {
        stdio: 'ignore', timeout: 5000, windowsHide: true,
      })
      if (created.status === 0 && existsSync(host)) {
        wslChownAndChmod(p)
        return
      }
    }
  }
  mkdirSync(host, { recursive: true })
}

export function rtChmod(p: string, mode: number): void {
  if (IS_WIN_HOST) {
    if (!p.startsWith('/')) return
    if (WSL_INFO.available && WSL_INFO.distro) {
      const modeStr = mode.toString(8)
      const userArgs = WSL_INFO.user ? ['-u', WSL_INFO.user] : []
      const res = spawnSync('wsl.exe', ['-d', WSL_INFO.distro, ...userArgs, '--', 'chmod', modeStr, p], {
        stdio: 'ignore',
        timeout: 5000,
      })
      if (res.status !== 0 && WSL_INFO.user) {
        wslChownAndChmod(p, mode)
      }
    }
    return
  }
  try {
    chmodSync(toHostPath(p), mode)
  } catch {
    /* ignore */
  }
}

export function rtWriteText(p: string, content: string, mode?: number): void {
  rtMkdir(posix.dirname(p))
  const host = toHostPath(p)
  writeFileSync(host, content, !IS_WIN_HOST && mode ? { mode } : undefined)
  if (NEEDS_WSL_CHOWN) wslChownAndChmod(p, mode)
  else if (mode) rtChmod(p, mode)
}

/** Replace the old file only after the new contents and permissions are ready. */
export function rtWriteTextAtomic(p: string, content: string, mode?: number): void {
  const temporary = `${p}.${randomUUID()}.tmp`
  try {
    rtWriteText(temporary, content, mode)
    renameSync(toHostPath(temporary), toHostPath(p))
  } finally {
    rtRemoveFileSync(temporary)
  }
}

export function rtWriteBuffer(p: string, data: Buffer, mode?: number): void {
  rtMkdir(posix.dirname(p))
  const host = toHostPath(p)
  writeFileSync(host, data, !IS_WIN_HOST && mode ? { mode } : undefined)
  if (NEEDS_WSL_CHOWN) wslChownAndChmod(p, mode)
  else if (mode) rtChmod(p, mode)
}

const REPAIR_REPOSITORY_OWNERSHIP = `
import os, pwd, stat, sys
root, repository, user = sys.argv[1:]
relative = os.path.relpath(repository, root)
if (not os.path.isabs(root) or root == '/' or os.path.normpath(root) != root
    or not os.path.isabs(repository) or os.path.normpath(repository) != repository
    or relative == '.' or relative == '..' or relative.startswith('../')):
    raise RuntimeError('repository path is outside the runtime root')
actual_root = os.path.realpath(root)
actual_repository = os.path.realpath(repository)
if actual_root == '/' or actual_repository != os.path.join(actual_root, relative):
    raise RuntimeError('repository path contains a symbolic link')
git = os.path.join(repository, '.git')
if os.path.islink(repository) or os.path.islink(git) or not os.path.isdir(git):
    raise RuntimeError('repository and .git must be ordinary directories')
account = pwd.getpwnam(user)
device = os.lstat(repository).st_dev
def fail(error):
    raise error
for parent, directories, files in os.walk(repository, followlinks=False, onerror=fail):
    # 活跃日志不参与修复；不跨挂载点，也不沿 pnpm 等叶符号链接访问外部目录。
    directories[:] = [name for name in directories
                      if not (parent == repository and name == '.artifacts')
                      and os.lstat(os.path.join(parent, name)).st_dev == device]
    links = [name for name in directories if os.path.islink(os.path.join(parent, name))]
    for path in [parent] + [os.path.join(parent, name) for name in files + links]:
        entry = os.lstat(path)
        if entry.st_dev != device or entry.st_uid != 0:
            continue
        # pnpm store 等可能在目录外共享 inode，避免通过硬链接修改外部所有者。
        if stat.S_ISREG(entry.st_mode) and entry.st_nlink > 1:
            continue
        os.chown(path, account.pw_uid, account.pw_gid, follow_symlinks=False)
`

/** 仅修复 WSL 受管仓库内历史 root 文件；不更改全局 Git 配置或原生 Linux 权限。 */
export async function rtEnsureWslRepositoryOwnership(runtimeRoot: string, repositoryDir: string): Promise<void> {
  if (!IS_WIN_HOST || !WSL_INFO.available || !WSL_INFO.distro || !WSL_INFO.user || WSL_INFO.user === 'root') return
  if (!posix.isAbsolute(runtimeRoot) || runtimeRoot === '/' || posix.resolve(runtimeRoot) !== runtimeRoot ||
    !posix.isAbsolute(repositoryDir) || posix.resolve(repositoryDir) !== repositoryDir ||
    !repositoryDir.startsWith(`${runtimeRoot}/`))
    throw new Error(`插件权限修复路径越界：${repositoryDir}`)
  await new Promise<void>((resolve, reject) => {
    execFile('wsl.exe', ['-d', WSL_INFO.distro!, '-u', 'root', '--', 'python3', '-c',
      REPAIR_REPOSITORY_OWNERSHIP, runtimeRoot, repositoryDir, WSL_INFO.user!],
    { encoding: 'utf8', timeout: 60_000, maxBuffer: 128 * 1024, windowsHide: true }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`修复插件仓库权限失败（${repositoryDir}）：${sanitizeWslText(stderr) || error.message}`))
      else resolve()
    })
  })
}

export function rtListDir(p: string): Dirent[] {
  if (IS_WIN_HOST && !WSL_INFO.available) return []
  try {
    return readdirSync(toHostPath(p), { withFileTypes: true })
  } catch {
    return []
  }
}

export const rtStat = (p: string) => statSync(toHostPath(p))

export function rtRemoveFileSync(p: string): void {
  try {
    rmSync(toHostPath(p), { force: true })
  } catch {
    /* ignore */
  }
}

/** Async recursive remove: runs `rm -rf` inside WSL on Windows, falling back to 9P `rmSync` if 9P ownership blocks `-u` removal. */
export async function rtRemoveTree(p: string): Promise<void> {
  if (IS_WIN_HOST) {
    if (!WSL_INFO.available || !WSL_INFO.distro) return
    const res = await rtExec('rm', ['-rf', '--', p], { timeout: 120_000 })
    if (!res.ok || rtExists(p)) {
      try {
        rmSync(toHostPath(p), { recursive: true, force: true })
      } catch (err: any) {
        if (rtExists(p)) {
          throw new Error(`删除目录失败（${p}）：${err?.message || res.stderr || '权限不足'}`)
        }
      }
    }
    if (rtExists(p)) {
      throw new Error(`删除目录失败（${p}）：${res.stderr || '目录仍存在，请检查文件系统权限'}`)
    }
    return
  }
  await rm(p, { recursive: true, force: true })
}

export function rtSymlink(target: string, linkPath: string): void {
  if (IS_WIN_HOST) {
    const parent = posix.dirname(linkPath)
    rtMkdir(parent)
    try {
      rtExecSync('ln', ['-sfn', target, linkPath])
    } catch (err) {
      if (!NEEDS_WSL_CHOWN || !WSL_INFO.distro || !WSL_INFO.user) throw err
      // Repair parent directory ownership if it was created earlier under WSL default UID (9P), then retry.
      wslChownAndChmod(parent)
      try {
        rtExecSync('ln', ['-sfn', target, linkPath])
      } catch {
        execFileSync(
          'wsl.exe',
          ['-d', WSL_INFO.distro, '--', 'ln', '-sfn', '--', target, linkPath],
          { stdio: 'pipe', timeout: 10_000, windowsHide: true },
        )
        wslChownAndChmod(linkPath)
      }
    }
    return
  }
  mkdirSync(posix.dirname(linkPath), { recursive: true })
  try {
    const st = lstatSync(linkPath)
    if (st.isSymbolicLink() || st.isFile()) rmSync(linkPath, { force: true })
    else if (st.isDirectory()) rmSync(linkPath, { recursive: true, force: true })
  } catch {
    /* absent */
  }
  symlinkSync(target, linkPath, 'dir')
}

export function rtIsSymlink(p: string): boolean {
  if (IS_WIN_HOST) {
    if (!WSL_INFO.available || !WSL_INFO.distro) return false
    const userArgs = WSL_INFO.user ? ['-u', WSL_INFO.user] : []
    const res = spawnSync('wsl.exe', ['-d', WSL_INFO.distro, ...userArgs, '--', 'test', '-L', p], {
      stdio: 'ignore',
      timeout: 5000,
    })
    return res.status === 0
  }
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

export function rtReadLink(p: string): string | null {
  if (IS_WIN_HOST) {
    if (!WSL_INFO.available || !WSL_INFO.distro) return null
    const userArgs = WSL_INFO.user ? ['-u', WSL_INFO.user] : []
    const res = spawnSync('wsl.exe', ['-d', WSL_INFO.distro, ...userArgs, '--', 'readlink', p], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    })
    return res.status === 0 ? res.stdout.trim() || null : null
  }
  try {
    return readlinkSync(p)
  } catch {
    return null
  }
}

/* ---------- process execution inside the runtime ---------- */

export interface RtExecResult {
  ok: boolean
  code: number | string
  stdout: string
  stderr: string
}

export interface RtExecOptions {
  env?: Record<string, string | undefined>
  cwd?: string
  timeout?: number
  maxBuffer?: number
}

function buildWslCommand(cmd: string, args: string[], opts: RtExecOptions): { bin: string; argv: string[] } {
  if (!IS_WIN_HOST) return { bin: cmd, argv: args }
  const distro = WSL_INFO.distro ?? ''
  const argv: string[] = []
  if (distro) argv.push('-d', distro)
  if (WSL_INFO.user) argv.push('-u', WSL_INFO.user)
  if (opts.cwd) argv.push('--cd', opts.cwd)
  // `--` routes through the distro login shell, which rewrites backslashes in
  // Python `-c` scripts. `--exec` preserves each argument verbatim.
  argv.push('--exec')
  const envEntries = Object.entries(opts.env ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[0] !== 'ComSpec',
  )
  if (envEntries.length) {
    argv.push('env', ...envEntries.map(([k, v]) => `${k}=${v}`), cmd, ...args)
  } else {
    argv.push(cmd, ...args)
  }
  return { bin: 'wsl.exe', argv }
}

function sanitizeWslText(raw: string): string {
  if (!IS_WIN_HOST) return raw
  // wsl.exe emits its NAT localhost proxy notice in UTF-16LE on stderr; strip those NUL-interleaved lines.
  return raw
    .split(/\r?\n/)
    .filter((line) => !/^(?:w\0s\0l\0:|wsl:)/.test(line))
    .join('\n')
    .trim()
}

/** wsl.exe 的代理提示是 UTF-16LE，紧接着的 Linux 错误是 UTF-8。只移除代理提示，保留其他 WSL 错误。 */
export function stripWslProxyNotice(raw: string): string {
  return raw.replace(/^w\0s\0l\0:\0[^\n]*?\r?\0?\n\0?/gim, (line) => {
    const text = line.replace(/\0/g, '')
    return /localhost/i.test(text) && /NAT/i.test(text) ? '' : line
  })
}

export function rtExec(cmd: string, args: string[], opts: RtExecOptions = {}): Promise<RtExecResult> {
  if (IS_WIN_HOST && !WSL_INFO.available) {
    return Promise.resolve({ ok: false, code: -1, stdout: '', stderr: 'WSL 未安装或不可用' })
  }
  const { bin, argv } = buildWslCommand(cmd, args, opts)
  return new Promise((resolve) => {
    execFile(
      bin,
      argv,
      {
        cwd: IS_WIN_HOST ? undefined : opts.cwd,
        env: IS_WIN_HOST ? process.env : { ...process.env, ...opts.env },
        timeout: opts.timeout ?? 180_000,
        maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error?.code ?? 0,
          stdout: sanitizeWslText(String(stdout || '')),
          stderr: sanitizeWslText(String(stderr || '')),
        })
      },
    )
  })
}

export function rtExecSync(cmd: string, args: string[], opts: RtExecOptions = {}): string {
  if (IS_WIN_HOST && !WSL_INFO.available) throw new Error('WSL 未安装或不可用')
  const { bin, argv } = buildWslCommand(cmd, args, opts)
  try {
    return execFileSync(bin, argv, {
      cwd: IS_WIN_HOST ? undefined : opts.cwd,
      env: IS_WIN_HOST ? process.env : { ...process.env, ...opts.env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeout ?? 15_000,
      maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
    })
  } catch (error: any) {
    if (IS_WIN_HOST && error instanceof Error) {
      if ('stderr' in error && typeof error.stderr === 'string') error.stderr = stripWslProxyNotice(error.stderr)
      error.message = stripWslProxyNotice(error.message)
    }
    throw error
  }
}

export function rtExecWithInput(
  cmd: string,
  args: string[],
  input: string,
  opts: RtExecOptions = {},
): Promise<RtExecResult> {
  if (IS_WIN_HOST && !WSL_INFO.available) {
    return Promise.resolve({ ok: false, code: -1, stdout: '', stderr: 'WSL 未安装或不可用' })
  }
  const { bin, argv } = buildWslCommand(cmd, args, opts)
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      argv,
      {
        cwd: IS_WIN_HOST ? undefined : opts.cwd,
        env: IS_WIN_HOST ? process.env : { ...process.env, ...opts.env },
        timeout: opts.timeout ?? 60_000,
        maxBuffer: opts.maxBuffer ?? 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error?.code ?? 0,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
        })
      },
    )
    child.stdin?.end(input)
  })
}

export function rtSpawn(cmd: string, args: string[], opts: RtExecOptions = {}): ChildProcess {
  const { bin, argv } = buildWslCommand(cmd, args, opts)
  return spawn(bin, argv, {
    cwd: IS_WIN_HOST ? undefined : opts.cwd,
    env: IS_WIN_HOST ? process.env : { ...process.env, ...opts.env },
  })
}
