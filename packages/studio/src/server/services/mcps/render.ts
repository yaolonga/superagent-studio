import type { McpServerDefinition, SkillEnvField } from '../../../shared/types.js'
import { mcpEnvVarName } from '../profile-env/values.js'

const MCP_OVERLAY_START = '# BEGIN dsh-sam:mcp'
const MCP_OVERLAY_END = '# END dsh-sam:mcp'
const PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

function renderDshYamlValue(template: string, mcpId: string, envFields: SkillEnvField[]): string {
  const fieldMap = new Map(envFields.map((f) => [f.key, f]))
  const matches = [...template.matchAll(PLACEHOLDER_RE)]
  if (!matches.length) {
    return JSON.stringify(template)
  }

  const exprFor = (key: string) => {
    const envVar = mcpEnvVarName(mcpId, key)
    const defVal = fieldMap.get(key)?.defaultValue ?? ''
    return `(process.env[${JSON.stringify(envVar)}] || ${JSON.stringify(defVal)})`
  }

  if (matches.length === 1 && matches[0][0] === template.trim()) {
    return `!!js ${JSON.stringify(exprFor(matches[0][1]))}`
  }

  const parts: string[] = []
  let cursor = 0
  for (const m of matches) {
    const idx = m.index ?? 0
    if (idx > cursor) parts.push(JSON.stringify(template.slice(cursor, idx)))
    parts.push(exprFor(m[1]))
    cursor = idx + m[0].length
  }
  if (cursor < template.length) parts.push(JSON.stringify(template.slice(cursor)))
  return `!!js ${JSON.stringify(`(${parts.join(' + ')})`)}`
}

export function renderMcpOverlayBlock(mcps: McpServerDefinition[]): string {
  if (!mcps.length) return ''
  const lines: string[] = [MCP_OVERLAY_START, '- insert:']
  for (const mcp of mcps) {
    lines.push(`    - id: ${JSON.stringify(`mcp-${mcp.id}`)}`)
    lines.push("      name: '@deepseek-ai/dsh-mcp-client'")
    lines.push('      config:')
    lines.push(`        serverName: ${JSON.stringify(mcp.serverName)}`)
    lines.push(`        transport: ${JSON.stringify(mcp.transport)}`)
    if (mcp.transport === 'stdio') {
      lines.push(`        command: ${JSON.stringify(mcp.command ?? '')}`)
      if (mcp.args?.length) {
        lines.push('        args:')
        for (const arg of mcp.args) {
          lines.push(`          - ${renderDshYamlValue(arg, mcp.id, mcp.env)}`)
        }
      }
      if (mcp.cwd) {
        lines.push(`        cwd: ${renderDshYamlValue(mcp.cwd, mcp.id, mcp.env)}`)
      }
      const envMap: Record<string, string> = { ...(mcp.envTemplate ?? {}) }
      for (const field of mcp.env) {
        if (!(field.key in envMap)) {
          envMap[field.key] = `{{${field.key}}}`
        }
      }
      const envEntries = Object.entries(envMap)
      if (envEntries.length) {
        lines.push('        env:')
        for (const [k, v] of envEntries) {
          lines.push(`          ${JSON.stringify(k)}: ${renderDshYamlValue(v, mcp.id, mcp.env)}`)
        }
      }
    } else {
      lines.push(`        url: ${renderDshYamlValue(mcp.url ?? '', mcp.id, mcp.env)}`)
      const headerEntries = Object.entries(mcp.headersTemplate ?? {})
      if (headerEntries.length) {
        lines.push('        headers:')
        for (const [k, v] of headerEntries) {
          lines.push(`          ${JSON.stringify(k)}: ${renderDshYamlValue(v, mcp.id, mcp.env)}`)
        }
      }
    }
    if (mcp.toolCallTimeoutMs !== undefined) {
      lines.push(`        toolCallTimeoutMs: ${mcp.toolCallTimeoutMs}`)
    }
    if (mcp.failOnStartupError) {
      lines.push('        failOnStartupError: true')
    }
  }
  lines.push(MCP_OVERLAY_END)
  return lines.join('\n')
}

export function applyManagedMcpOverlay(overlayText: string, mcps: McpServerDefinition[]): string {
  const blockRe = new RegExp(
    `\\n?${MCP_OVERLAY_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${MCP_OVERLAY_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`,
    'g',
  )
  const stripped = overlayText.replace(blockRe, '\n').trimEnd()
  const block = renderMcpOverlayBlock(mcps)
  if (!block) return stripped ? `${stripped}\n` : ''
  return stripped ? `${stripped}\n${block}\n` : `${block}\n`
}

function resolveTemplateString(
  template: string,
  envFields: SkillEnvField[],
  values: Record<string, string>,
): string {
  const fieldMap = new Map(envFields.map((f) => [f.key, f]))
  return template.replace(
    PLACEHOLDER_RE,
    (_m, key: string) => values[key] ?? fieldMap.get(key)?.defaultValue ?? '',
  )
}

export function resolveMcpRuntimeEntry(
  mcp: McpServerDefinition,
  values: Record<string, string>,
): {
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
} {
  if (mcp.transport === 'stdio') {
    const env: Record<string, string> = {}
    const rawMap: Record<string, string> = { ...(mcp.envTemplate ?? {}) }
    for (const field of mcp.env) {
      if (!(field.key in rawMap)) rawMap[field.key] = `{{${field.key}}}`
    }
    for (const [k, v] of Object.entries(rawMap)) {
      const resolved = resolveTemplateString(v, mcp.env, values)
      if (resolved !== '') env[k] = resolved
    }
    const cwd = mcp.cwd ? resolveTemplateString(mcp.cwd, mcp.env, values) : undefined
    return {
      command: mcp.command ?? '',
      args: (mcp.args ?? []).map((arg) => resolveTemplateString(arg, mcp.env, values)),
      ...(cwd ? { cwd } : {}),
      ...(Object.keys(env).length ? { env } : {}),
    }
  }
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(mcp.headersTemplate ?? {})) {
    const resolved = resolveTemplateString(v, mcp.env, values)
    if (resolved !== '') headers[k] = resolved
  }
  return {
    url: resolveTemplateString(mcp.url ?? '', mcp.env, values),
    ...(Object.keys(headers).length ? { headers } : {}),
  }
}

export function renderExecutorMcpJson(
  mcps: McpServerDefinition[],
  mcpEnv: Record<string, Record<string, string>>,
): string {
  const mcpServers: Record<string, Record<string, unknown>> = {}
  for (const mcp of mcps) {
    const resolved = resolveMcpRuntimeEntry(mcp, mcpEnv[mcp.id] ?? {})
    if (mcp.transport === 'stdio') {
      const entry: Record<string, unknown> = {
        command: resolved.command ?? '',
        args: resolved.args ?? [],
      }
      if (resolved.cwd) entry.cwd = resolved.cwd
      if (resolved.env) entry.env = resolved.env
      mcpServers[mcp.serverName] = entry
    } else {
      const entry: Record<string, unknown> = {
        type: 'http',
        url: resolved.url ?? '',
      }
      if (resolved.headers) entry.headers = resolved.headers
      mcpServers[mcp.serverName] = entry
    }
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`
}
