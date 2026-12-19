import type { McpServerDefinition, McpTestResult, ProfileSharedVar } from '../../../shared/types.js'
import { readProject } from '../../infra/dsh-client.js'
import { type McpProbeSpec, runMcpProbe } from '../mcp-probe.js'
import { mergeSharedEnv, validateAndNormalizeEnvValue } from '../profile-env/values.js'
import { assertValidMcpId, normalizeMcpDefinition, getMcp } from './definitions.js'
import { resolveMcpRuntimeEntry } from './render.js'

export function buildMcpProbeSpec(
  def: McpServerDefinition,
  options: {
    envValues?: Record<string, string>
    profileSavedEnv?: Record<string, string>
    clearSecrets?: string[]
    envRefs?: Record<string, string>
    sharedEnv?: ProfileSharedVar[]
  } = {},
): {
  spec: McpProbeSpec
  missingVars: string[]
  secretsToRedact: string[]
} {
  const clearSet = new Set(options.clearSecrets ?? [])
  const effectiveValues: Record<string, string> = {}
  const fieldMap = new Map(def.env.map((f) => [f.key, f]))
  const sharedMap = new Map((options.sharedEnv ?? []).map((s) => [s.key, s]))

  if (options.profileSavedEnv) {
    for (const [k, v] of Object.entries(options.profileSavedEnv)) {
      if (!clearSet.has(k) && v !== undefined && v !== '') {
        effectiveValues[k] = String(v)
      }
    }
  }

  if (options.envValues) {
    for (const [k, rawV] of Object.entries(options.envValues)) {
      const str = String(rawV ?? '')
      if (str === '') {
        const field = fieldMap.get(k)
        if (!field || field.type !== 'secret' || clearSet.has(k)) {
          delete effectiveValues[k]
        }
        continue
      }
      const field = fieldMap.get(k)
      effectiveValues[k] = field
        ? validateAndNormalizeEnvValue(field, rawV, `MCP「${def.name}」测试变量`)
        : str
    }
  }

  const secretsToRedact: string[] = []
  if (options.envRefs) {
    for (const [k, sharedKey] of Object.entries(options.envRefs)) {
      if (!sharedKey) continue
      const sharedItem = sharedMap.get(sharedKey)
      if (!sharedItem) {
        throw new Error(`测试变量 ${k} 引用的共享变量「${sharedKey}」不存在`)
      }
      const field = fieldMap.get(k)
      const val = sharedItem.value ?? ''
      if (val !== '') {
        effectiveValues[k] = field
          ? validateAndNormalizeEnvValue(field, val, `MCP「${def.name}」引用的共享变量`)
          : val
        if ((sharedItem.type === 'secret' || field?.type === 'secret') && val.length >= 4) {
          secretsToRedact.push(val)
        }
      } else {
        delete effectiveValues[k]
      }
    }
  }

  const missingVars: string[] = []
  for (const field of def.env) {
    const hasRef = Boolean(options.envRefs?.[field.key])
    const val = effectiveValues[field.key] ?? (hasRef ? '' : (field.defaultValue ?? ''))
    if (field.required && val === '') {
      missingVars.push(field.key)
    }
    if (field.type === 'secret' && val.length >= 4 && !secretsToRedact.includes(val)) {
      secretsToRedact.push(val)
    }
  }

  const resolved = resolveMcpRuntimeEntry(def, effectiveValues)
  if (def.transport === 'streamable-http' && resolved.url && !/^https?:\/\//i.test(resolved.url)) {
    throw new Error(`解析后的 url 必须以 http:// 或 https:// 开头：${resolved.url}`)
  }

  const timeoutMs = Math.min(Math.max(def.toolCallTimeoutMs ?? 20_000, 3_000), 60_000)
  return {
    spec: {
      transport: def.transport,
      serverName: def.serverName,
      ...resolved,
      timeoutMs,
    },
    missingVars,
    secretsToRedact,
  }
}

export function redactProbeResultSecrets(result: McpTestResult, secrets: string[]): McpTestResult {
  if (!secrets.length) return result
  const mask = (text?: string): string | undefined => {
    if (!text) return text
    let out = text
    for (const s of secrets) {
      if (s.length >= 4) out = out.split(s).join('***')
    }
    return out
  }
  return {
    ...result,
    error: mask(result.error),
    stderr: mask(result.stderr),
    instructions: mask(result.instructions),
  }
}

export async function testMcpConnection(input: {
  mcp?: Partial<McpServerDefinition> & { id?: string }
  mcpId?: string
  profileName?: string
  envValues?: Record<string, string>
  envRefs?: Record<string, string>
  sharedEnv?: ProfileSharedVar[]
  clearSecrets?: string[]
}): Promise<McpTestResult> {
  const def = input.mcp
    ? normalizeMcpDefinition({
        ...input.mcp,
        id: assertValidMcpId(String(input.mcp.id || 'draft-test')),
      })
    : getMcp(assertValidMcpId(String(input.mcpId ?? '')))

  const project = input.profileName ? readProject(input.profileName) : null
  const profileSavedEnv = project ? (project.mcpEnv?.[def.id] ?? undefined) : undefined
  const activeSharedEnv =
    input.sharedEnv !== undefined
      ? mergeSharedEnv(project?.sharedEnv, input.sharedEnv)
      : (project?.sharedEnv ?? undefined)
  const activeRefs =
    input.envRefs !== undefined ? input.envRefs : (project?.mcpEnvRefs?.[def.id] ?? undefined)

  const { spec, missingVars, secretsToRedact } = buildMcpProbeSpec(def, {
    envValues: input.envValues,
    profileSavedEnv,
    clearSecrets: input.clearSecrets,
    envRefs: activeRefs,
    sharedEnv: activeSharedEnv,
  })

  if (missingVars.length > 0) {
    return {
      ok: false,
      transport: def.transport,
      serverName: def.serverName,
      durationMs: 0,
      tools: [],
      missingVars,
      error: `缺少必填变量：${missingVars.join('、')}，请填写测试变量后再试`,
    }
  }

  const rawResult = await runMcpProbe(spec)
  return redactProbeResultSecrets(rawResult, secretsToRedact)
}
