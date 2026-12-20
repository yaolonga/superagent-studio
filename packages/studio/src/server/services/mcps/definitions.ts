import { posix } from 'node:path'
import type {
  McpServerDefinition,
  McpSummary,
  McpTransportKind,
  SkillEnvField,
} from '../../../shared/types.js'
import { listDir, readProject } from '../../infra/dsh-client.js'
import { PATHS, PROJECTS } from '../../infra/exec.js'
import { rtExists, rtReadJson, rtStat } from '../../infra/runtime.js'
import { ENV_KEY_RE, normalizeEnvFields } from '../profile-env/values.js'

const MCP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/
const PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g
const SECRET_KEY_RE = /(?:KEY|PASSWORD|SECRET|TOKEN|AUTH|PAT)/i

export function listProfileNames(): string[] {
  return listDir(PROJECTS)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
}

export function assertValidMcpId(raw: string): string {
  const clean = String(raw ?? '').trim()
  if (!MCP_ID_RE.test(clean)) {
    throw new Error('MCP ID 仅支持小写字母、数字、- 和 _，且以小写字母或数字开头（最多 64 位）')
  }
  return clean
}

export function assertValidMcpServerName(raw: string): string {
  const clean = String(raw ?? '').trim()
  if (!MCP_SERVER_NAME_RE.test(clean)) {
    throw new Error('serverName 仅支持 1-32 位字母、数字、- 和 _')
  }
  return clean
}

function assertSafeString(val: unknown, label: string): string {
  const s = String(val ?? '')
  if (/[\0\r\n]/.test(s)) throw new Error(`${label} 包含非法控制字符`)
  return s
}

function normalizeStringMap(raw: unknown, label: string): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = assertSafeString(k, `${label} 键名`).trim()
    if (!key) continue
    out[key] = assertSafeString(v ?? '', `${label}[${key}]`)
  }
  return Object.keys(out).length ? out : undefined
}

export function normalizeMcpDefinition(
  raw: Partial<McpServerDefinition> & { id: string },
): McpServerDefinition {
  const id = assertValidMcpId(raw.id)
  const name = assertSafeString(raw.name ?? '', 'MCP 名称').trim() || id
  const serverName = assertValidMcpServerName(raw.serverName || id)
  const description = String(raw.description ?? '').trim()
  const transport: McpTransportKind = raw.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
  const env = normalizeEnvFields(raw.env ?? [])

  const out: McpServerDefinition = {
    id,
    name,
    serverName,
    description,
    transport,
    env,
  }

  if (transport === 'stdio') {
    const command = assertSafeString(raw.command ?? '', 'command').trim()
    if (!command) throw new Error('stdio 模式必须填写可执行命令 command')
    out.command = command
    const args = Array.isArray(raw.args)
      ? raw.args.map((item) => assertSafeString(item, 'args'))
      : typeof (raw as any).argsText === 'string'
        ? String((raw as any).argsText)
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
        : []
    if (args.length) out.args = args
    const cwd = assertSafeString(raw.cwd ?? '', 'cwd').trim()
    if (cwd) out.cwd = cwd
    const envTemplate = normalizeStringMap(raw.envTemplate, 'envTemplate')
    if (envTemplate) out.envTemplate = envTemplate
  } else {
    const url = assertSafeString(raw.url ?? '', 'url').trim()
    if (!url || !/^https?:\/\//i.test(url)) {
      throw new Error('streamable-http 模式必须填写以 http:// 或 https:// 开头的 url')
    }
    out.url = url
    const headersTemplate = normalizeStringMap(raw.headersTemplate, 'headersTemplate')
    if (headersTemplate) out.headersTemplate = headersTemplate
  }

  if (
    raw.toolCallTimeoutMs !== undefined &&
    raw.toolCallTimeoutMs !== null &&
    String(raw.toolCallTimeoutMs) !== ''
  ) {
    const timeout = Number(raw.toolCallTimeoutMs)
    if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 600_000) {
      throw new Error('toolCallTimeoutMs 需要是 1000-600000 之间的整数（毫秒）')
    }
    out.toolCallTimeoutMs = timeout
  }
  if (raw.failOnStartupError === true) {
    out.failOnStartupError = true
  }

  return out
}

export function listMcps(): McpSummary[] {
  const usageMap = new Map<string, string[]>()
  for (const profileName of listProfileNames()) {
    const project = readProject(profileName)
    for (const id of project.mcps ?? []) {
      const list = usageMap.get(id) ?? []
      list.push(profileName)
      usageMap.set(id, list)
    }
  }

  if (!rtExists(PATHS.mcpsDir)) return []
  const items: McpSummary[] = []
  for (const entry of listDir(PATHS.mcpsDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const filePath = posix.join(PATHS.mcpsDir, entry.name)
    const raw = rtReadJson<McpServerDefinition>(filePath)
    if (!raw?.id) continue
    try {
      const normalized = normalizeMcpDefinition(raw)
      items.push({
        ...normalized,
        usedBy: (usageMap.get(normalized.id) ?? []).sort(),
        updatedAt: new Date(rtStat(filePath).mtimeMs || Date.now()).toISOString(),
      })
    } catch {
      /* skip malformed file */
    }
  }
  return items.sort((a, b) => a.id.localeCompare(b.id))
}

export function getMcp(id: string): McpSummary {
  const clean = assertValidMcpId(id)
  const found = listMcps().find((m) => m.id === clean)
  if (!found) throw new Error(`MCP 服务 ${clean} 不存在`)
  return found
}

function slugifyId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64)
  return clean && /^[a-z0-9]/.test(clean) ? clean : `mcp-${clean || 'server'}`
}

function extractPlaceholders(text: string): string[] {
  const keys: string[] = []
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    if (match[1]) keys.push(match[1])
  }
  return keys
}

function convertDollarBraceToMustache(text: string): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '{{$1}}')
}

export function parseImportedMcps(rawPayload: unknown): McpServerDefinition[] {
  const parsed = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('请提供合法的 JSON 对象或数组')
  }

  const results: McpServerDefinition[] = []
  const convertSingle = (fallbackKey: string, entry: any): McpServerDefinition => {
    if (!entry || typeof entry !== 'object') throw new Error('MCP 条目必须是 JSON 对象')
    const id = assertValidMcpId(entry.id ? String(entry.id) : slugifyId(fallbackKey))
    const serverName = assertValidMcpServerName(
      entry.serverName ? String(entry.serverName) : fallbackKey.slice(0, 32) || id.slice(0, 32),
    )
    const name = String(entry.name ?? fallbackKey ?? id).trim() || id
    const description = String(entry.description ?? '').trim()

    const url = typeof entry.url === 'string' ? convertDollarBraceToMustache(entry.url.trim()) : ''
    const isHttp = entry.transport === 'streamable-http' || entry.type === 'http' || Boolean(url)

    const envFieldMap = new Map<string, SkillEnvField>()
    const ensureField = (key: string, defaultValue?: string, inferredType?: SkillEnvField['type']) => {
      if (!ENV_KEY_RE.test(key) || envFieldMap.has(key)) return
      const type: SkillEnvField['type'] = inferredType ?? (SECRET_KEY_RE.test(key) ? 'secret' : 'text')
      envFieldMap.set(key, {
        key,
        label: key,
        type,
        required: defaultValue === undefined || defaultValue === '',
        ...(defaultValue !== undefined && defaultValue !== '' ? { defaultValue } : {}),
      })
    }

    if (Array.isArray(entry.env)) {
      for (const f of normalizeEnvFields(entry.env)) {
        envFieldMap.set(f.key, f)
      }
    }

    if (isHttp) {
      for (const key of extractPlaceholders(url)) ensureField(key)
      const headersTemplate: Record<string, string> = {}
      const rawHeaders = entry.headersTemplate ?? entry.headers
      if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
        for (const [hk, hv] of Object.entries(rawHeaders)) {
          const val = convertDollarBraceToMustache(String(hv ?? ''))
          headersTemplate[hk] = val
          for (const key of extractPlaceholders(val)) ensureField(key)
        }
      }
      return normalizeMcpDefinition({
        id,
        name,
        serverName,
        description,
        transport: 'streamable-http',
        url,
        headersTemplate,
        toolCallTimeoutMs: entry.toolCallTimeoutMs,
        failOnStartupError: entry.failOnStartupError,
        env: [...envFieldMap.values()],
      })
    }

    const args = Array.isArray(entry.args)
      ? entry.args.map((a: unknown) => convertDollarBraceToMustache(String(a ?? '')))
      : []
    const cwd = typeof entry.cwd === 'string' ? convertDollarBraceToMustache(entry.cwd) : undefined
    for (const a of args) for (const k of extractPlaceholders(a)) ensureField(k)
    if (cwd) for (const k of extractPlaceholders(cwd)) ensureField(k)

    const envTemplate: Record<string, string> = {}
    const rawEnvMap = entry.envTemplate ?? (!Array.isArray(entry.env) ? entry.env : undefined)
    if (rawEnvMap && typeof rawEnvMap === 'object' && !Array.isArray(rawEnvMap)) {
      for (const [ek, ev] of Object.entries(rawEnvMap)) {
        const inferredType: SkillEnvField['type'] | undefined =
          typeof ev === 'boolean' ? 'boolean' : typeof ev === 'number' ? 'number' : undefined
        const rawVal = convertDollarBraceToMustache(String(ev ?? ''))
        const placeholders = extractPlaceholders(rawVal)
        if (placeholders.length > 0) {
          envTemplate[ek] = rawVal
          for (const k of placeholders) ensureField(k)
        } else if (ENV_KEY_RE.test(ek)) {
          envTemplate[ek] = `{{${ek}}}`
          const defVal = rawVal !== '' && !SECRET_KEY_RE.test(ek) ? rawVal : undefined
          ensureField(ek, defVal, inferredType)
        } else {
          envTemplate[ek] = rawVal
        }
      }
    }

    return normalizeMcpDefinition({
      id,
      name,
      serverName,
      description,
      transport: 'stdio',
      command: String(entry.command ?? ''),
      args,
      cwd,
      envTemplate,
      toolCallTimeoutMs: entry.toolCallTimeoutMs,
      failOnStartupError: entry.failOnStartupError,
      env: [...envFieldMap.values()],
    })
  }

  if (Array.isArray(parsed)) {
    for (let i = 0; i < parsed.length; i++) {
      results.push(convertSingle(`mcp-${i + 1}`, parsed[i]))
    }
  } else if (
    parsed.mcpServers &&
    typeof parsed.mcpServers === 'object' &&
    !Array.isArray(parsed.mcpServers)
  ) {
    for (const [key, entry] of Object.entries(parsed.mcpServers)) {
      results.push(convertSingle(key, entry))
    }
  } else {
    results.push(
      convertSingle(String((parsed as any).id || (parsed as any).serverName || 'mcp-server'), parsed),
    )
  }

  if (!results.length) throw new Error('未识别到任何有效 MCP 配置')
  return results
}
