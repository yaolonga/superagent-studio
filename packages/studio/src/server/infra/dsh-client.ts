import { posix } from 'node:path'
import type { ReleaseWorkflow } from '../../shared/release-workflow.js'
import type { RepositoryRef } from '../../shared/repositories.js'
import { SOURCE_LIST } from '../../shared/sources.js'
import type { ExecutorKind, ProfileHealth, ProfileModel, ProfileSharedVar, ProjectSourceMeta, TicketWatchdogSummary } from '../../shared/types.js'
import { LOGS, PATHS, PROFILES, PROJECTS, isPortListening } from './exec.js'
import { rtExists, rtListDir, rtMkdir, rtReadJson, rtReadText, rtStat, rtWriteText } from './runtime.js'

export const listDir = rtListDir
export const readJson = rtReadJson

export interface OverlayInfo {
  host?: string
  port?: number
  stateDir?: string
  skillEnvFile?: string
  feishu?: boolean
  dingtalk?: boolean
  sources?: Record<string, boolean>
}

export interface DshSuperagentYamlConfig {
  stateDir?: string
  skillEnvFile?: string
}

function parseYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"')) {
    let out = ''
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]
      if (ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1]
        if (next === 'n') out += '\n'
        else if (next === 't') out += '\t'
        else out += next
        i++
        continue
      }
      if (ch === '"') return out
      out += ch
    }
    return out
  }
  if (trimmed.startsWith("'")) {
    let out = ''
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]
      if (ch === "'" && trimmed[i + 1] === "'") {
        out += "'"
        i++
        continue
      }
      if (ch === "'") return out
      out += ch
    }
    return out
  }
  const commentIdx = trimmed.search(/\s+#/)
  const bare = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim()
  if (bare === 'null' || bare === '~') return ''
  return bare
}

/** Extracts `stateDir` and `skillEnvFile` from the `dsh-superagent` entry in a Cordis patch YAML file. */
export function readDshSuperagentYamlConfig(text: string): DshSuperagentYamlConfig {
  const out: DshSuperagentYamlConfig = {}
  const lines = text.split(/\r?\n/)
  let entryIndent = -1
  let configIndent = -1
  let fieldIndent = -1

  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue
    const indent = line.match(/^(\s*)/)?.[1].length ?? 0

    const itemMatch = /^(\s*)-\s+id:\s*(.+)$/.exec(line)
    if (itemMatch) {
      const id = parseYamlScalar(itemMatch[2])
      if (id === 'dsh-superagent') {
        entryIndent = itemMatch[1].length
        configIndent = -1
        fieldIndent = -1
      } else if (entryIndent >= 0 && indent <= entryIndent) {
        entryIndent = -1
        configIndent = -1
        fieldIndent = -1
      }
      continue
    }

    if (entryIndent < 0) continue
    if (indent <= entryIndent && !/^\s*-/.test(line)) {
      entryIndent = -1
      configIndent = -1
      fieldIndent = -1
      continue
    }

    if (configIndent < 0) {
      if (/^\s*config:\s*(?:#.*)?$/.test(line)) {
        configIndent = indent
        fieldIndent = -1
      }
      continue
    }

    if (indent <= configIndent) {
      configIndent = -1
      fieldIndent = -1
      continue
    }

    if (fieldIndent < 0) fieldIndent = indent
    if (indent !== fieldIndent) continue

    const kv = /^\s*(stateDir|skillEnvFile):\s*(.*)$/.exec(line)
    if (!kv) continue
    const val = parseYamlScalar(kv[2])
    if (kv[1] === 'stateDir' && val) out.stateDir = val
    if (kv[1] === 'skillEnvFile') out.skillEnvFile = val
  }

  return out
}

export function readOverlay(profile: string): OverlayInfo {
  const path = posix.join(PROJECTS, profile, 'machine.patch.yml')
  if (!rtExists(path)) return {}
  const text = rtReadText(path)
  const host = /^\s*host:\s*(\S+)/m.exec(text)?.[1]?.trim()
  const port = /^\s*port:\s*(\d+)/m.exec(text)?.[1]
  const saCfg = readDshSuperagentYamlConfig(text)
  const stateDir = saCfg.stateDir || /^\s*stateDir:\s*(.+)$/m.exec(text)?.[1]?.trim()
  const sources: Record<string, boolean> = {}
  for (const src of SOURCE_LIST) {
    const escaped = src.overlayId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    sources[src.id] = new RegExp(`- id:\\s*${escaped}\\s*\\n\\s*disabled:\\s*false`).test(text)
  }
  return {
    host,
    port: port ? Number(port) : undefined,
    stateDir,
    ...(saCfg.skillEnvFile !== undefined ? { skillEnvFile: saCfg.skillEnvFile } : {}),
    feishu: sources.feishu === true,
    dingtalk: sources.dingtalk === true,
    sources,
  }
}

/**
 * Resolves the active `stateDir` and `skillEnvFile` for a profile before writing `skill-env.json`.
 * Precedence matches Cordis patch order: `machine.patch.yml` > `cordis.patch.yml` > live `state` > default.
 */
export function resolveProfileSkillEnvPaths(
  profile: string,
  options?: { liveSkillEnvFile?: string },
): { stateDir: string; skillEnvFile: string } {
  const overlayPath = posix.join(PROJECTS, profile, 'machine.patch.yml')
  const cordisPatchPath = posix.join(PROFILES, profile, 'cordis.patch.yml')
  const overlayCfg = rtExists(overlayPath) ? readDshSuperagentYamlConfig(rtReadText(overlayPath)) : {}
  const cordisCfg = rtExists(cordisPatchPath) ? readDshSuperagentYamlConfig(rtReadText(cordisPatchPath)) : {}

  const stateDir = overlayCfg.stateDir || cordisCfg.stateDir || posix.join(PROJECTS, profile, 'state')
  const configuredSkillEnvFile =
    ('skillEnvFile' in overlayCfg
      ? overlayCfg.skillEnvFile
      : 'skillEnvFile' in cordisCfg
        ? cordisCfg.skillEnvFile
        : options?.liveSkillEnvFile?.trim()) || ''

  if (configuredSkillEnvFile && !configuredSkillEnvFile.startsWith('/')) {
    throw new Error(`Profile ${profile} 的 skillEnvFile 必须是绝对路径：${configuredSkillEnvFile}`)
  }

  return {
    stateDir,
    skillEnvFile: configuredSkillEnvFile || posix.join(stateDir, 'credentials', 'skill-env.json'),
  }
}

export async function readLiveSkillEnvFile(profile: string): Promise<string | undefined> {
  const overlay = readOverlay(profile)
  if (!overlay.port || !isPortListening(overlay.port)) return undefined
  try {
    const client = await management(overlay.port)
    if (!client) return undefined
    const state = await client.get('state')
    const raw = state?.setup?.machine?.skillEnvFile
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
  } catch {
    return undefined
  }
}

export interface ProjectMeta {
  alias?: string | null
  repository?: RepositoryRef
  allow?: string
  clone?: string
  createdBy?: string
  plugins?: string[]
  model?: ProfileModel | null
  /** Shared providers synced to this profile; absent or null means all of them. */
  providers?: string[] | null
  templateId?: string | null
  /** null/缺失继承模板；独立发布规则写入运行时 delivery 的 managed 段。 */
  releaseWorkflow?: ReleaseWorkflow | null
  executorType?: ExecutorKind
  pendingExecutorSync?: boolean
  skills?: string[]
  skillEnv?: Record<string, Record<string, string>>
  skillEnvRefs?: Record<string, Record<string, string>>
  mcps?: string[]
  mcpEnv?: Record<string, Record<string, string>>
  mcpEnvRefs?: Record<string, Record<string, string>>
  sharedEnv?: ProfileSharedVar[]
  createdAt?: string
  migratedFrom?: string
  feishu?: (ProjectSourceMeta & { syncChat?: string | null }) | null
  dingtalk?: ProjectSourceMeta | null
}

export function readProject(profile: string): ProjectMeta {
  return rtReadJson<ProjectMeta>(posix.join(PROJECTS, profile, 'project.json')) ?? {}
}

export function readProfilePackage(profile: string): {
  dependencies: Record<string, string>
  bundles: string[]
} {
  const pkg = rtReadJson<any>(posix.join(PROFILES, profile, 'package.json'))
  return {
    dependencies: pkg?.dependencies ?? {},
    bundles: pkg?.dsh?.profile?.bundles ?? [],
  }
}

export const normalizeKey = (value: unknown): string =>
  String(value ?? '')
    .trim()
    .replace(/^['"]+/, '')
    .replace(/['"]+$/, '')
    .replace(/[,;]+\s*$/, '')
    .trim()

export function keyFromEnv(name: string, envFile = PATHS.envFile): string {
  if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return ''
  if (!rtExists(envFile)) return ''
  const hit = new RegExp(`^\\s*(?:export\\s+)?${name}=['"]?([^'"\\n]+)['"]?\\s*$`, 'm').exec(
    rtReadText(envFile),
  )
  return normalizeKey(hit?.[1])
}

export interface PanelTokenRecord {
  token: string
  host: string
  log: string
  savedAt?: string
}

function readPersistedPanelTokens(tokensFile: string): Record<string, PanelTokenRecord> {
  if (!tokensFile || !rtExists(tokensFile)) return {}
  try {
    const raw = rtReadJson<Record<string, PanelTokenRecord>>(tokensFile)
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

function savePersistedPanelToken(port: number, entry: PanelTokenRecord, tokensFile: string): void {
  if (!tokensFile) return
  try {
    const dir = posix.dirname(tokensFile)
    if (dir && !rtExists(dir)) rtMkdir(dir)
    const map = readPersistedPanelTokens(tokensFile)
    map[String(port)] = {
      token: entry.token,
      host: entry.host || '127.0.0.1',
      log: entry.log,
      savedAt: new Date().toISOString(),
    }
    rtWriteText(tokensFile, `${JSON.stringify(map, null, 2)}\n`, 0o600)
  } catch {
    /* ignore write error on read-only paths */
  }
}

export function removePersistedPanelToken(port?: number, tokensFile = PATHS.panelTokensFile): void {
  if (!port || !tokensFile || !rtExists(tokensFile)) return
  try {
    const map = readPersistedPanelTokens(tokensFile)
    if (!(String(port) in map)) return
    delete map[String(port)]
    rtWriteText(tokensFile, `${JSON.stringify(map, null, 2)}\n`, 0o600)
    invalidatePanelToken(port)
  } catch {
    /* best effort */
  }
}

let panelTokenCache: {
  key: string
  byPort: Map<number, { token: string; log: string; host: string } | undefined>
} = {
  key: '',
  byPort: new Map(),
}

/** DSH can append its new startup banner to an existing log without changing the directory stamp. */
export function invalidatePanelToken(port: number): void {
  panelTokenCache.byPort.delete(port)
}

export function panelToken(
  port?: number,
  logsDir = LOGS,
  tokensFile = logsDir === LOGS ? PATHS.panelTokensFile : '',
): { token: string; log: string; host: string } | undefined {
  if (!port) return undefined
  const logsExist = rtExists(logsDir)
  const entries = logsExist ? rtListDir(logsDir) : []
  const logsStamp = logsExist ? `${rtStat(logsDir).mtimeMs}:${entries.length}` : 'missing'
  const tokensStamp = tokensFile && rtExists(tokensFile) ? String(rtStat(tokensFile).mtimeMs) : 'none'
  const key = `${logsDir}:${tokensFile}:${logsStamp}:${tokensStamp}`
  if (panelTokenCache.key !== key) panelTokenCache = { key, byPort: new Map() }
  if (panelTokenCache.byPort.has(port)) return panelTokenCache.byPort.get(port)

  const logs = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.log'))
    .map((entry) => ({ name: entry.name, at: rtStat(posix.join(logsDir, entry.name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)

  let found: { token: string; log: string; host: string } | undefined
  const tokenRe = new RegExp(`http://([^/\\s:]+):${port}/\\?token=([A-Za-z0-9_-]+)`, 'g')
  for (const log of logs) {
    const text = rtReadText(posix.join(logsDir, log.name))
    const matches = [...text.matchAll(tokenRe)]
    const lastMatch = matches[matches.length - 1]
    if (lastMatch) {
      found = { host: lastMatch[1], token: lastMatch[2], log: log.name }
      break
    }
  }

  if (found && tokensFile) {
    const existing = readPersistedPanelTokens(tokensFile)[String(port)]
    if (!existing || existing.token !== found.token || existing.host !== found.host) {
      savePersistedPanelToken(port, found, tokensFile)
    }
  } else if (!found && tokensFile) {
    const saved = readPersistedPanelTokens(tokensFile)[String(port)]
    if (saved?.token) {
      found = {
        token: saved.token,
        host: saved.host || '127.0.0.1',
        log: saved.log || '(persisted)',
      }
    }
  }

  panelTokenCache.byPort.set(port, found)
  return found
}

function isoTime(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return
  const time = Date.parse(value)
  if (Number.isFinite(time) && new Date(value.slice(0, 10)).toISOString().startsWith(value.slice(0, 10))) {
    return new Date(time).toISOString()
  }
}

/** 插件可独立升级，仅提取完整的数值和时间字段。缺失或无效时沿用旧插件的进程检查。 */
function ticketWatchdogSummary(input: unknown): TicketWatchdogSummary | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const data = input as Record<string, unknown>
  const { intervalMinutes, activeIncidents, pendingEffects } = data
  const lastPatrolAt = isoTime(data.lastPatrolAt)
  const oldestPendingAt = isoTime(data.oldestPendingAt)
  if (typeof intervalMinutes !== 'number' || !Number.isInteger(intervalMinutes) || intervalMinutes < 0 || intervalMinutes > 1440 ||
      typeof activeIncidents !== 'number' || !Number.isSafeInteger(activeIncidents) || activeIncidents < 0 ||
      typeof pendingEffects !== 'number' || !Number.isSafeInteger(pendingEffects) || pendingEffects < 0 ||
      lastPatrolAt === undefined || oldestPendingAt === undefined) return
  return { intervalMinutes, lastPatrolAt, activeIncidents, pendingEffects, oldestPendingAt }
}

export async function health(
  port?: number,
  known?: { token: string; log: string; host?: string },
): Promise<ProfileHealth> {
  if (!port) return { state: 'unknown', detail: 'no port in the machine overlay' }
  const found = known ?? panelToken(port)
  if (!found) {
    if (isPortListening(port)) {
      return {
        state: 'running',
        detail: '端口正在监听，但缺少启动日志和已保存的面板 token；请重启服务以恢复面板访问',
      }
    }
    return { state: 'stopped', detail: '未运行（无可用面板 token）' }
  }
  const host = found.host || '127.0.0.1'
  const base = `http://${host}:${port}`
  try {
    const login = await fetch(`${base}/?token=${found.token}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    })
    const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
    const response = await fetch(`${base}/orchestrator/api/state`, {
      headers: { 'x-orchestrator-request': '1', origin: base, cookie },
      signal: AbortSignal.timeout(3000),
    })
    if (!response.ok) {
      const detail =
        response.status === 401 || response.status === 403
          ? '面板 token 已失效或管理 API 拒绝访问，请点击「重启」重新生成'
          : 'management API refused'
      return { state: `http ${response.status}`, detail }
    }
    const body = (await response.json()) as any
    const h = body.health ?? {}
    const watchdog = ticketWatchdogSummary(body.watchdog)
    const sources: Record<string, string | null> = {}
    for (const src of SOURCE_LIST) {
      sources[src.id] = h[src.id]?.state ?? null
    }
    return {
      state: h.runtime?.state ?? 'unknown',
      detail: h.runtime?.detail ?? '',
      setup: body.setup?.problem ? body.setup.problem.code || 'setup_required' : null,
      github: h.github?.state ?? null,
      feishu: sources.feishu ?? null,
      dingtalk: sources.dingtalk ?? null,
      sources,
      paused: body.paused === true,
      lastPassAt: typeof body.lastPassAt === 'string' && Number.isFinite(Date.parse(body.lastPassAt))
        ? body.lastPassAt : null,
      ...(watchdog && { watchdog }),
      componentErrors: Object.keys(h).filter(key => key !== 'runtime' && h[key]?.state === 'error'),
      master: body.masterId,
      running: body.load?.running ?? 0,
      errors: Object.keys(body.errors ?? {}),
    }
  } catch (error: any) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return { state: 'starting', detail: '管理 API 响应超时（可能正在重启）' }
    }
    return { state: 'down', detail: String(error?.message ?? error) }
  }
}

export interface ManagementClient {
  base: string
  token: string
  cookie: string
  get: (path: string) => Promise<any>
}

export async function management(port?: number, logsDir = LOGS): Promise<ManagementClient | undefined> {
  const found = port ? panelToken(port, logsDir) : undefined
  if (!found || !port) return undefined
  const base = `http://${found.host || '127.0.0.1'}:${port}`
  const login = await fetch(`${base}/?token=${found.token}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  })
  const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
  const get = async (path: string) => {
    const response = await fetch(`${base}/orchestrator/api/${path}`, {
      headers: { 'x-orchestrator-request': '1', origin: base, cookie },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`)
    return response.json()
  }
  return { base, token: found.token, cookie, get }
}
