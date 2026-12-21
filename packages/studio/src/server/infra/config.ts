import { posix } from 'node:path'

export const ROOT_DIR_NAME = '.superagent-studio'
export const CONFIG_VERSION = 1

export interface RootLayout {
  root: string
  configDir: string
  configFile: string
  envFile: string
  modelsFile: string
  dshHome: string
  dataDir: string
  projects: string
  skillsDir: string
  mcpsDir: string
  templatesDir: string
  pluginStore: string
  localPlugins: string
  toolchain: string
  node: string
  dsh: string
  gh: string
  lark: string
  agentsDir: string
  agentsEnvFile: string
  cache: string
  web: string
  state: string
  logs: string
  bin: string
  archive: string
  tokenFile: string
  panelTokensFile: string
  lifecycleFile: string
  catalogFile: string
}

export function expandPosixHome(value: string, homeDir: string): string {
  if (value === '~') return homeDir
  if (value.startsWith('~/')) return posix.join(homeDir, value.slice(2))
  return value
}

/** Resolves the runtime root as a POSIX path (inside WSL on Windows, or native on Linux/macOS). */
export function resolveRuntimeRoot(homeDir: string, explicit?: string): string {
  const configured = [explicit, process.env.SUPERAGENT_STUDIO_HOME]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
  if (configured) return posix.resolve(expandPosixHome(configured, homeDir))
  return posix.resolve(posix.join(homeDir, ROOT_DIR_NAME))
}

/** Derives every runtime path in POSIX format so DSH / WSL / Linux / macOS share one layout. */
export function layout(root: string, dshHomeOverride?: string): RootLayout {
  const configDir = posix.join(root, 'config')
  const configFile = posix.join(configDir, 'config.json')
  return {
    root,
    configDir,
    configFile,
    envFile: posix.join(configDir, 'env.local'),
    modelsFile: posix.join(configDir, 'models.patch.yml'),
    dshHome: dshHomeOverride || posix.join(root, 'dsh-home'),
    dataDir: posix.join(root, 'data'),
    projects: posix.join(root, 'data', 'projects'),
    skillsDir: posix.join(root, 'skills'),
    mcpsDir: posix.join(root, 'mcps'),
    templatesDir: posix.join(root, 'templates'),
    pluginStore: posix.join(root, 'data', 'plugin-store'),
    localPlugins: posix.join(root, 'data', 'plugins'),
    toolchain: posix.join(root, 'toolchain'),
    node: posix.join(root, 'toolchain', 'node'),
    dsh: posix.join(root, 'toolchain', 'dsh'),
    gh: posix.join(root, 'toolchain', 'gh'),
    lark: posix.join(root, 'toolchain', 'lark'),
    agentsDir: posix.join(root, 'toolchain', 'agents'),
    agentsEnvFile: posix.join(configDir, 'agents.env'),
    cache: posix.join(root, 'cache'),
    web: posix.join(root, 'web'),
    state: posix.join(root, 'state'),
    logs: posix.join(root, 'logs'),
    bin: posix.join(root, 'bin'),
    archive: posix.join(root, '_archive', 'removed-profiles'),
    tokenFile: posix.join(root, 'state', 'token'),
    panelTokensFile: posix.join(root, 'state', 'panel-tokens.json'),
    lifecycleFile: posix.join(root, 'state', 'profile-lifecycle.json'),
    catalogFile: posix.join(root, 'state', 'catalog.json'),
  }
}
