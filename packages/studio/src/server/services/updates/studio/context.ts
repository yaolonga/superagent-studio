import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { StudioInstallation } from '../../../../shared/updates/studio.js'
import type { ActiveStudioRelease } from './store.js'
import { STUDIO_CLI_NAME, STUDIO_PACKAGE_NAME } from './identity.js'

export interface StudioContext {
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

export function locateStudioPackage(moduleUrl = import.meta.url): string {
  let current = dirname(fileURLToPath(moduleUrl))
  while (true) {
    try {
      if (JSON.parse(readFileSync(join(current, 'package.json'), 'utf8')).name === STUDIO_PACKAGE_NAME) {
        return realpathSync(current)
      }
    } catch {
      /* 继续检查上层包目录，不依赖启动时的工作目录。 */
    }
    const parent = dirname(current)
    if (parent === current) throw new Error('无法定位Studio安装目录')
    current = parent
  }
}

export function readStudioContext(overrides: Partial<StudioContext> = {}): StudioContext {
  const packageRoot = resolve(
    overrides.packageRoot ?? process.env.SUPERAGENT_MANAGER_PACKAGE_ROOT ?? locateStudioPackage(),
  )
  const launcherRoot = resolve(overrides.launcherRoot ?? process.env.SUPERAGENT_MANAGER_LAUNCH_PACKAGE ?? packageRoot)
  const runtimeRoot = overrides.runtimeRoot ?? process.env.SUPERAGENT_STUDIO_HOME ?? ''
  const port = overrides.port ?? Number(process.env.PORT || 3090)
  const host = overrides.host ?? process.env.HOST ?? '127.0.0.1'
  const wslDistro = overrides.wslDistro ?? process.env.SUPERAGENT_MANAGER_WSL_DISTRO ?? ''
  const identity = JSON.stringify([
    process.platform === 'win32' ? launcherRoot.toLowerCase() : launcherRoot,
    runtimeRoot,
    host,
    port,
    wslDistro,
  ])
  const storeDir = resolve(
    overrides.storeDir ??
      process.env.SUPERAGENT_MANAGER_MANAGER_STORE ??
      join(
        homedir(),
        '.superagent-studio',
        'studio-updates',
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
      overrides.supervised ?? (process.env.SUPERAGENT_MANAGER_SUPERVISED === '1' && typeof process.send === 'function'),
  }
}

export function selectStudioActive(
  context: StudioContext,
  active: ActiveStudioRelease | null,
): ActiveStudioRelease | null {
  if (!active || describeStudioInstallation(context).kind === 'source') return null
  return active.launcherVersion && active.launcherVersion === context.launcherVersion ? active : null
}

function quote(value: string): string {
  return process.platform === 'win32'
    ? `'${value.replace(/'/g, "''")}'`
    : "'" + value.replace(/'/g, "'\\''") + "'"
}

export function formatShellArg(value: string): string {
  return /^[a-zA-Z0-9_./:@%+=,-]+$/.test(value) ? value : quote(value)
}

export type StudioCommandTarget =
  | { source?: 'release'; tag: string; repo: string }
  | { source: 'npm'; tag: string; registry: string }

export function studioCommand(
  context: StudioContext,
  target?: StudioCommandTarget,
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
  context: StudioContext,
  options: { defaultRoot?: string; explicitWslDistro?: boolean } = {},
): string {
  const { kind } = describeStudioInstallation(context)
  const args =
    kind === 'npx'
      ? ['npx', '--package', STUDIO_PACKAGE_NAME, '--', STUDIO_CLI_NAME, 'start']
      : kind === 'npm'
        ? [STUDIO_CLI_NAME, 'start']
        : ['node', 'dist/server/cli.mjs', 'start']
  if (context.runtimeRoot && context.runtimeRoot !== options.defaultRoot) {
    args.push('--root', context.runtimeRoot)
  }
  if (context.wslDistro && options.explicitWslDistro) {
    args.push('--wsl-distro', context.wslDistro)
  }
  return args.map(formatShellArg).join(' ')
}

export function describeStudioInstallation(
  context: StudioContext,
  target?: StudioCommandTarget,
): StudioInstallation {
  const hasBuiltCli = existsSync(join(context.launcherRoot, 'dist', 'server', 'cli.mjs'))
  const launcher = context.launcherRoot.replace(/\\/g, '/').toLowerCase()
  const kind: StudioInstallation['kind'] = existsSync(join(context.launcherRoot, 'src', 'server', 'cli.ts'))
    ? 'source'
    : launcher.endsWith('/node_modules/' + STUDIO_PACKAGE_NAME)
      ? /(?:^|\/)_npx\//.test(launcher)
        ? 'npx'
        : 'npm'
      : 'release'
  const canUpdate = kind !== 'source' && hasBuiltCli
  return {
    kind,
    packageRoot: context.packageRoot,
    canUpdate,
    canRestart: context.supervised,
    reason:
      kind === 'source'
        ? '源码安装不支持Studio正式自更新，请使用 pnpm build 或 pnpm studio:build 构建源码版本'
        : !canUpdate
          ? '当前安装缺少Studio CLI，请先安装完整 Release 包'
          : null,
    manualCommand: target && canUpdate ? studioCommand(context, target) : null,
  }
}
