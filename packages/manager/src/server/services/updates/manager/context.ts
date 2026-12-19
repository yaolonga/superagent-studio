import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ManagerInstallation } from '../../../../shared/updates/manager.js'
import type { ActiveManagerRelease } from './store.js'

export interface ManagerContext {
  packageRoot: string
  launcherRoot: string
  launcherVersion: string
  storeDir: string
  version: string
  runtimeRoot: string
  port: number
  host: string
  wslDistro: string
  supervised: boolean
}

export function locateManagerPackage(moduleUrl = import.meta.url): string {
  let current = dirname(fileURLToPath(moduleUrl))
  while (true) {
    try {
      if (JSON.parse(readFileSync(join(current, 'package.json'), 'utf8')).name === 'dsh-superagent-manager') {
        return realpathSync(current)
      }
    } catch {
      /* 继续检查上层包目录，不依赖启动时的工作目录。 */
    }
    const parent = dirname(current)
    if (parent === current) throw new Error('无法定位管理台安装目录')
    current = parent
  }
}

export function readManagerContext(overrides: Partial<ManagerContext> = {}): ManagerContext {
  const packageRoot = resolve(
    overrides.packageRoot ?? process.env.DSH_SAM_PACKAGE_ROOT ?? locateManagerPackage(),
  )
  const launcherRoot = resolve(overrides.launcherRoot ?? process.env.DSH_SAM_LAUNCH_PACKAGE ?? packageRoot)
  const runtimeRoot = overrides.runtimeRoot ?? process.env.DSH_SA_BASE ?? process.env.DSH_SAM_ROOT ?? ''
  const port = overrides.port ?? Number(process.env.PORT || 3090)
  const host = overrides.host ?? process.env.HOST ?? '127.0.0.1'
  const wslDistro = overrides.wslDistro ?? process.env.DSH_SAM_WSL_DISTRO ?? ''
  const identity = JSON.stringify([
    process.platform === 'win32' ? launcherRoot.toLowerCase() : launcherRoot,
    runtimeRoot,
    host,
    port,
    wslDistro,
  ])
  const storeDir = resolve(
    overrides.storeDir ??
      process.env.DSH_SAM_MANAGER_STORE ??
      join(
        homedir(),
        '.dsh-superagent-manager',
        'manager-updates',
        createHash('sha256').update(identity).digest('hex').slice(0, 20),
      ),
  )
  const version = String(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version)
  const launcherVersion =
    overrides.launcherVersion ??
    String(JSON.parse(readFileSync(join(launcherRoot, 'package.json'), 'utf8')).version)
  return {
    packageRoot,
    launcherRoot,
    launcherVersion,
    storeDir,
    version,
    runtimeRoot,
    port,
    host,
    wslDistro,
    supervised:
      overrides.supervised ?? (process.env.DSH_SAM_SUPERVISED === '1' && typeof process.send === 'function'),
  }
}

export function selectManagerActive(
  context: ManagerContext,
  active: ActiveManagerRelease | null,
): ActiveManagerRelease | null {
  return active?.launcherVersion && active.launcherVersion === context.launcherVersion ? active : null
}

function quote(value: string): string {
  return process.platform === 'win32'
    ? `'${value.replace(/'/g, "''")}'`
    : "'" + value.replace(/'/g, "'\\''") + "'"
}

function formatShellArg(value: string): string {
  return /^[a-zA-Z0-9_./:@%+=,-]+$/.test(value) ? value : quote(value)
}

export type ManagerCommandTarget =
  | { source?: 'release'; tag: string; repo: string }
  | { source: 'npm'; tag: string; registry: string }

export function managerCommand(
  context: ManagerContext,
  target?: ManagerCommandTarget,
  options: { useSavedListener?: boolean } = {},
): string {
  const cli = join(context.launcherRoot, 'dist', 'server', 'cli.mjs')
  const args = [process.execPath, cli, target ? 'update' : 'start']
  if (target) {
    args.push(
      '--source',
      target.source ?? 'release',
      target.source === 'npm' ? '--version' : '--tag',
      target.tag,
    )
    if (target.source === 'npm') args.push('--registry', target.registry)
    else args.push('--repo', target.repo)
  }
  args.push('--root', context.runtimeRoot)
  if (!options.useSavedListener) args.push('--port', String(context.port), '--host', context.host)
  if (context.wslDistro) args.push('--wsl-distro', context.wslDistro)
  return `${process.platform === 'win32' ? '& ' : ''}${args.map(quote).join(' ')}`
}

/** 生成面向用户终端显示的通用启动命令（npm/npx 直接使用包命令，避免暴露本机绝对路径）。 */
export function portableStartCommand(
  context: ManagerContext,
  options: { defaultRoot?: string; explicitWslDistro?: boolean } = {},
): string {
  const { kind } = describeManagerInstallation(context)
  const args =
    kind === 'npx'
      ? ['npx', 'dsh-superagent-manager', 'start']
      : kind === 'npm'
        ? ['dsh-superagent-manager', 'start']
        : ['node', 'dist/server/cli.mjs', 'start']
  if (context.runtimeRoot && context.runtimeRoot !== options.defaultRoot) {
    args.push('--root', context.runtimeRoot)
  }
  if (context.wslDistro && options.explicitWslDistro) {
    args.push('--wsl-distro', context.wslDistro)
  }
  return args.map(formatShellArg).join(' ')
}

export function describeManagerInstallation(
  context: ManagerContext,
  target?: ManagerCommandTarget,
): ManagerInstallation {
  const canUpdate = existsSync(join(context.launcherRoot, 'dist', 'server', 'cli.mjs'))
  const launcher = context.launcherRoot.replace(/\\/g, '/').toLowerCase()
  const kind: ManagerInstallation['kind'] = existsSync(join(context.launcherRoot, 'src', 'server', 'cli.ts'))
    ? 'source'
    : /(?:^|\/)node_modules\/dsh-superagent-manager$/.test(launcher)
      ? /(?:^|\/)_npx\//.test(launcher)
        ? 'npx'
        : 'npm'
      : 'release'
  return {
    kind,
    packageRoot: context.packageRoot,
    canUpdate,
    canRestart: context.supervised,
    reason: !canUpdate ? '当前安装缺少管理台 CLI，请先安装完整 Release 包' : null,
    manualCommand: target && canUpdate ? managerCommand(context, target) : null,
  }
}
