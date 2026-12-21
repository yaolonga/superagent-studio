import type { McpServerDefinition } from '@shared/types'
import { type EnvSchemaRow, toEnvSchemaRows } from '../../components/resource-env/EnvSchemaEditor'

export interface McpsPageProps {
  onToast: (msg: string, err?: boolean) => void
  onConfirm: (opts: {
    title: string
    message: string
    confirmLabel?: string
    danger?: boolean
  }) => Promise<boolean>
}

export interface KeyValueRow {
  uid: string
  k: string
  v: string
}

let uidSeq = 0

export const nextUid = () => `row-${++uidSeq}`

export interface McpFormState {
  id: string
  name: string
  serverName: string
  description: string
  transport: 'stdio' | 'streamable-http'
  command: string
  argsText: string
  cwd: string
  url: string
  envPairs: KeyValueRow[]
  headerPairs: KeyValueRow[]
  toolCallTimeoutMs: string
  failOnStartupError: boolean
  envFields: EnvSchemaRow[]
}

export const EMPTY_FORM: McpFormState = {
  id: '',
  name: '',
  serverName: '',
  description: '',
  transport: 'stdio',
  command: 'npx',
  argsText: '-y\n@modelcontextprotocol/server-github',
  cwd: '',
  url: '',
  envPairs: [],
  headerPairs: [],
  toolCallTimeoutMs: '',
  failOnStartupError: false,
  envFields: [],
}

export function recordToPairs(map?: Record<string, string>): KeyValueRow[] {
  if (!map) return []
  return Object.entries(map).map(([k, v]) => ({ uid: nextUid(), k, v }))
}

export function pairsToRecord(pairs: KeyValueRow[]): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const row of pairs) {
    const k = row.k.trim()
    if (!k) continue
    out[k] = row.v
  }
  return Object.keys(out).length ? out : undefined
}

export function formFromMcp(mcp: McpServerDefinition): McpFormState {
  return {
    id: mcp.id,
    name: mcp.name,
    serverName: mcp.serverName,
    description: mcp.description,
    transport: mcp.transport,
    command: mcp.command ?? '',
    argsText: (mcp.args ?? []).join('\n'),
    cwd: mcp.cwd ?? '',
    url: mcp.url ?? '',
    envPairs: recordToPairs(mcp.envTemplate),
    headerPairs: recordToPairs(mcp.headersTemplate),
    toolCallTimeoutMs: mcp.toolCallTimeoutMs ? String(mcp.toolCallTimeoutMs) : '',
    failOnStartupError: Boolean(mcp.failOnStartupError),
    envFields: toEnvSchemaRows(mcp.env),
  }
}
