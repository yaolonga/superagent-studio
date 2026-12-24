import { randomBytes } from 'node:crypto'
import { posix } from 'node:path'
import type { LocalAgentCandidateProbe, LocalAgentSource } from '../../../../shared/types.js'
import type { LocalAgentRuntimeDeps } from '../types.js'

const SEMVER_RE = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/
const WINDOWS_MOUNT_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/
const STANDARD_SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

export function isWindowsMountPath(candidate: string): boolean {
  return WINDOWS_MOUNT_RE.test(candidate.trim())
}

export function isInsideDir(targetPath: string, parentDir: string): boolean {
  const cleanTarget = posix.normalize(targetPath)
  const cleanParent = posix.normalize(parentDir).replace(/\/+$/, '')
  return cleanTarget === cleanParent || cleanTarget.startsWith(`${cleanParent}/`)
}

export function parseSemverOutput(
  ok: boolean,
  stdout: string,
  stderr: string,
  brokenPattern?: RegExp,
): { valid: boolean; version: string | null; reason?: string } {
  const combined = [stdout, stderr].filter(Boolean).join('\n').trim()
  if (brokenPattern?.test(combined)) {
    const firstLine = combined.split(/\r?\n/).find((l) => l.trim()) ?? '缺少平台原生依赖'
    return { valid: false, version: null, reason: firstLine.slice(0, 220) }
  }
  if (!ok) {
    const detail = combined.split(/\r?\n/).find((l) => l.trim()) ?? '非零退出码'
    return { valid: false, version: null, reason: detail.slice(0, 220) }
  }
  const match = SEMVER_RE.exec(stdout) ?? SEMVER_RE.exec(combined)
  if (!match) {
    return { valid: false, version: null, reason: '未返回有效版本号' }
  }
  return { valid: true, version: match[1] }
}

export interface NpmCliSpec {
  id: string
  displayName: string
  npmPackage: string
  binName: string
  altBinNames?: readonly string[]
  managedRoot: string
  brokenOutputPattern?: RegExp
}

export function createNpmCliRuntime(deps: LocalAgentRuntimeDeps, spec: NpmCliSpec) {
  const managedRoot = posix.normalize(spec.managedRoot)
  const binNames = Array.from(new Set([spec.binName, ...(spec.altBinNames ?? [])].filter(Boolean)))
  const managedBinPath = posix.join(managedRoot, 'bin', spec.binName)

  const resolveManagedBin = (baseDir = managedRoot): string => {
    for (const name of binNames) {
      const candidate = posix.join(baseDir, 'bin', name)
      if (deps.exists(candidate)) return candidate
    }
    return posix.join(baseDir, 'bin', spec.binName)
  }

  const resolveNpmCliPath = (): string | null => {
    const candidates = [
      posix.join(deps.paths.node, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      posix.join(deps.paths.node, 'bin', 'npm'),
    ]
    return candidates.find((p) => deps.exists(p)) ?? null
  }

  const buildSystemProbeEnv = (): Record<string, string> => {
    const home = deps.runtimeHome
    const userBins = [
      posix.join(home, '.npm-global', 'bin'),
      posix.join(home, '.local', 'bin'),
      posix.join(home, '.local', 'share', 'pnpm'),
      posix.join(home, '.volta', 'bin'),
      posix.join(home, '.pnpm-global', 'bin'),
      posix.join(home, '.bun', 'bin'),
      posix.join(home, '.asdf', 'shims'),
      '/home/linuxbrew/.linuxbrew/bin',
      '/snap/bin',
    ]
    const hostNativeBins =
      !deps.usesWsl && process.platform !== 'win32'
        ? (process.env.PATH ?? '')
            .split(':')
            .map((d) => d.trim())
            .filter(
              (d) => d.startsWith('/') && !isInsideDir(d, managedRoot) && !isInsideDir(d, deps.paths.bin),
            )
        : []
    return {
      HOME: home,
      PATH: [...new Set([...userBins, ...hostNativeBins, ...STANDARD_SYSTEM_PATH.split(':')])].join(':'),
    }
  }

  const buildManagedExecEnv = (
    extra?: Record<string, string | undefined>,
  ): Record<string, string | undefined> => {
    const nodeBinDir = posix.join(deps.paths.node, 'bin')
    return {
      HOME: deps.runtimeHome,
      PATH: `${nodeBinDir}:${STANDARD_SYSTEM_PATH}`,
      ...extra,
    }
  }

  const resolveRealPath = async (target: string): Promise<string | undefined> => {
    const res = await deps.run('readlink', ['-f', '--', target], 5_000, buildSystemProbeEnv())
    const resolved = res.ok ? res.stdout.trim() : ''
    return resolved || undefined
  }

  const probeBinary = async (
    candidate: string,
    execEnv: Record<string, string | undefined>,
  ): Promise<LocalAgentCandidateProbe & { version?: string }> => {
    const clean = candidate.trim()
    const resolvedPath = await resolveRealPath(clean)
    // WSL 常继承 Windows npm global 包装脚本，跨盘挂载路径在 Linux 运行时中不可用，必须拒绝。
    if (deps.usesWsl && (isWindowsMountPath(clean) || (resolvedPath && isWindowsMountPath(resolvedPath)))) {
      return {
        path: clean,
        ...(resolvedPath ? { resolvedPath } : {}),
        usable: false,
        reason: '跳过 WSL 下跨 Windows 挂载路径（/mnt/... 包装器在 Linux 运行时中不可用）',
      }
    }
    if (!deps.exists(clean)) {
      return {
        path: clean,
        ...(resolvedPath ? { resolvedPath } : {}),
        usable: false,
        reason: '可执行文件不存在',
      }
    }
    const probeEnv: Record<string, string | undefined> = {
      ...execEnv,
      PATH: [posix.dirname(clean), execEnv.PATH].filter(Boolean).join(':'),
    }
    const res = await deps.run(clean, ['--version'], 10_000, probeEnv)
    const parsed = parseSemverOutput(res.ok, res.stdout, res.stderr, spec.brokenOutputPattern)
    if (!parsed.valid || !parsed.version) {
      return {
        path: clean,
        ...(resolvedPath ? { resolvedPath } : {}),
        usable: false,
        reason: `探针未通过：${parsed.reason ?? '未知错误'}`,
      }
    }
    return {
      path: clean,
      ...(resolvedPath ? { resolvedPath } : {}),
      usable: true,
      version: parsed.version,
    }
  }

  const collectSystemCandidates = async (extraCandidates: readonly string[] = []): Promise<string[]> => {
    const sysEnv = buildSystemProbeEnv()
    const discovered: string[] = []
    for (const name of binNames) {
      const whichRes = await deps.run('which', ['-a', name], 5_000, sysEnv)
      if (whichRes.ok && whichRes.stdout) {
        for (const line of whichRes.stdout.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed) discovered.push(trimmed)
        }
      }
    }

    const home = deps.runtimeHome
    const nvmNodeRoot = posix.join(home, '.nvm', 'versions', 'node')
    const nvmVers = deps.listDirNames(nvmNodeRoot)
    const nvmCandidates = nvmVers.flatMap((ver) =>
      binNames.map((name) => posix.join(nvmNodeRoot, ver, 'bin', name)),
    )

    const knownBaseDirs = [
      posix.join(home, '.npm-global', 'bin'),
      posix.join(home, '.local', 'bin'),
      posix.join(home, '.local', 'share', 'pnpm'),
      posix.join(home, '.volta', 'bin'),
      posix.join(home, '.pnpm-global', 'bin'),
      posix.join(home, '.bun', 'bin'),
      posix.join(home, '.asdf', 'shims'),
      '/home/linuxbrew/.linuxbrew/bin',
      '/snap/bin',
      '/usr/local/bin',
      '/usr/bin',
    ]

    const knownLocations = [
      ...knownBaseDirs.flatMap((dir) => binNames.map((name) => posix.join(dir, name))),
      ...nvmCandidates,
      ...extraCandidates,
    ]
    for (const loc of knownLocations) {
      if (loc.trim() && (deps.exists(loc) || isWindowsMountPath(loc))) {
        discovered.push(loc.trim())
      }
    }

    const seen = new Set<string>()
    const filtered: string[] = []
    for (const item of discovered) {
      const normalized = posix.normalize(item)
      // 系统探测必须排除 Manager 自己的托管路径，防止误把托管副本判成系统原生。
      if (isInsideDir(normalized, managedRoot)) continue
      if (seen.has(normalized)) continue
      seen.add(normalized)
      filtered.push(normalized)
    }
    return filtered
  }

  /** 启动和管理使用相同的路径优先级和版本校验；只有管理页需要列出备用副本。 */
  const inspectBinaries = async (mode: 'runtime' | 'management', extraCandidates?: readonly string[]) => {
    const sysEnv = buildSystemProbeEnv()
    const systemCandidatesChecked: LocalAgentCandidateProbe[] = []
    let system: { path: string; version: string } | undefined
    for (const candidate of await collectSystemCandidates(extraCandidates)) {
      const { version, ...result } = await probeBinary(candidate, sysEnv)
      systemCandidatesChecked.push(result)
      if (result.usable && version && !system) {
        system = { path: result.path, version }
        if (mode === 'runtime') break
      }
    }

    let managedVersion: string | null = null
    let managedPath: string | null = null
    let managedPresent = false
    if (!system || mode === 'management') {
      const bin = resolveManagedBin()
      managedPresent = deps.exists(bin)
      if (managedPresent) {
        const managed = await probeBinary(bin, buildManagedExecEnv())
        if (managed.usable && managed.version) {
          managedPath = bin
          managedVersion = managed.version
        }
      }
    }

    const source: LocalAgentSource = system ? 'system' : managedPath ? 'managed' : 'none'
    const available = source !== 'none'
    return {
      id: spec.id,
      name: spec.displayName,
      source,
      available,
      binPath: system?.path ?? managedPath,
      version: system?.version ?? managedVersion,
      managedInstalled: Boolean(managedPath),
      managedBinPath: managedPath,
      managedVersion,
      systemCandidatesChecked,
      ...(managedPresent && !available
        ? { probeFailed: true, error: `托管 ${spec.displayName} 版本检测失败，请重新检测` }
        : { error: null }),
    }
  }

  const checkLatestVersion = async (): Promise<{
    latestVersion: string | null
    updateError: string | null
  }> => {
    const npmCli = resolveNpmCliPath()
    const nodeBin = posix.join(deps.paths.node, 'bin', 'node')
    if (!npmCli || !deps.exists(nodeBin)) {
      return { latestVersion: null, updateError: '内置 Node/npm 尚未就绪' }
    }
    const env = buildManagedExecEnv(deps.proxyEnv())
    const args = npmCli.endsWith('.js')
      ? [npmCli, 'view', spec.npmPackage, 'version']
      : ['view', spec.npmPackage, 'version']
    const cmd = npmCli.endsWith('.js') ? nodeBin : npmCli
    const res = await deps.run(cmd, args, 30_000, env)
    if (!res.ok) {
      const reason =
        [res.stderr, res.stdout].filter(Boolean).join('\n').split(/\r?\n/).pop() || '查询最新版本失败'
      return { latestVersion: null, updateError: reason.slice(0, 160) }
    }
    const verMatch = SEMVER_RE.exec(res.stdout.trim().split(/\s+/).pop() ?? '')
    return {
      latestVersion: verMatch ? verMatch[1] : null,
      updateError: verMatch ? null : 'npm 返回的版本格式无效',
    }
  }

  const installInto = async (stagingDir: string, extraPackages: readonly string[] = []) => {
    const nodeBin = posix.join(deps.paths.node, 'bin', 'node')
    const npmCli = resolveNpmCliPath()
    if (!deps.exists(nodeBin) || !npmCli) {
      throw new Error('内置 Node/npm 运行时尚未初始化，请先在「安装引导」执行一键初始化运行环境')
    }

    const env = buildManagedExecEnv(deps.proxyEnv())
    const npmArgs = [
      ...(npmCli.endsWith('.js') ? [npmCli] : []),
      'install',
      '--global',
      '--prefix',
      stagingDir,
      '--no-audit',
      '--no-fund',
      `${spec.npmPackage}@latest`,
      ...extraPackages,
    ]
    const npmCmd = npmCli.endsWith('.js') ? nodeBin : npmCli
    const result = await deps.run(npmCmd, npmArgs, 10 * 60_000, env)
    if (!result.ok) {
      const lines = [result.stderr, result.stdout].filter(Boolean).join('\n').split(/\r?\n/).filter(Boolean)
      throw new Error(
        `安装 ${spec.npmPackage} 失败：${lines.slice(-4).join(' ').slice(0, 320) || 'npm 退出异常'}`,
      )
    }
  }

  const runManagedNpmInstall = async (): Promise<{ version: string }> => {
    const stagingDir = posix.join(deps.paths.cache, `${spec.id}-staging-${randomBytes(4).toString('hex')}`)
    const backupDir = posix.join(deps.paths.cache, `${spec.id}-backup-${randomBytes(4).toString('hex')}`)
    deps.mkdir(deps.paths.cache)
    deps.mkdir(deps.paths.toolchain)
    deps.mkdir(stagingDir)
    try {
      await installInto(stagingDir)
      const stagedBin = resolveManagedBin(stagingDir)
      const stagedProbe = await probeBinary(stagedBin, buildManagedExecEnv())
      if (!stagedProbe.usable || !stagedProbe.version) {
        throw new Error(
          `安装完成但探针校验失败：${stagedProbe.reason ?? `${spec.binName} --version 无法正常执行`}`,
        )
      }

      const hadExisting = deps.exists(managedRoot)
      if (hadExisting) {
        await deps.moveDir(managedRoot, backupDir)
      }

      try {
        await deps.moveDir(stagingDir, managedRoot)
      } catch (err) {
        if (hadExisting && deps.exists(backupDir)) {
          await deps.moveDir(backupDir, managedRoot).catch(() => {})
        }
        throw err
      }

      if (hadExisting && deps.exists(backupDir)) {
        await deps.removeTree(backupDir).catch(() => {})
      }
      return { version: stagedProbe.version }
    } finally {
      if (deps.exists(stagingDir)) {
        await deps.removeTree(stagingDir).catch(() => {})
      }
    }
  }

  const removeManagedInstallation = async () => {
    if (
      !isInsideDir(managedRoot, deps.paths.toolchain) ||
      managedRoot === posix.normalize(deps.paths.toolchain)
    ) {
      throw new Error(`受限目录保护：拒绝删除非 toolchain 受管路径 ${managedRoot}`)
    }
    await deps.removeTree(managedRoot)
  }

  return {
    managedRoot,
    managedBinPath,
    resolveManagedBin,
    buildSystemProbeEnv,
    buildManagedExecEnv,
    probeBinary,
    collectSystemCandidates,
    inspectBinaries,
    checkLatestVersion,
    installInto,
    runManagedNpmInstall,
    removeManagedInstallation,
  }
}
