import type { IncomingMessage, ServerResponse } from 'node:http'
import { createInterface } from 'node:readline'
import type { IntegrationScope } from '../services/integration-tokens.js'
import { scopeAllows } from '../services/integration-tokens.js'

export const SUPPORTED_MCP_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const

export const DEFAULT_MCP_VERSION = '2025-06-18'

export interface McpToolAnnotations {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

export interface McpToolDefinition {
  name: string
  title: string
  description: string
  requiredScope: IntegrationScope
  inputSchema: Record<string, unknown>
  annotations: McpToolAnnotations
  handler(args: unknown): Promise<{
    content: Array<{ type: 'text'; text: string }>
    structuredContent?: Record<string, unknown>
    isError?: boolean
  }>
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

const JSON_RPC_PARSE_ERROR = -32700
const JSON_RPC_INVALID_REQUEST = -32600
const JSON_RPC_METHOD_NOT_FOUND = -32601
const JSON_RPC_INVALID_PARAMS = -32602
const JSON_RPC_INTERNAL_ERROR = -32603

export interface McpServerMeta {
  name: string
  version: string
}

function negotiateVersion(requested: unknown): string {
  if (typeof requested === 'string' && (SUPPORTED_MCP_VERSIONS as readonly string[]).includes(requested)) {
    return requested
  }
  return DEFAULT_MCP_VERSION
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  }
}

export async function handleMcpMessage(
  raw: unknown,
  context: {
    meta: McpServerMeta
    tools: readonly McpToolDefinition[]
    scope: IntegrationScope
  },
): Promise<JsonRpcResponse | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: JSON_RPC_INVALID_REQUEST, message: 'Invalid JSON-RPC request' },
    }
  }
  const req = raw as JsonRpcRequest
  const isNotification = req.id === undefined
  const id = req.id ?? null

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    if (isNotification) return null
    return {
      jsonrpc: '2.0',
      id,
      error: { code: JSON_RPC_INVALID_REQUEST, message: 'Expected jsonrpc="2.0" and string method' },
    }
  }

  if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
    return null
  }

  if (isNotification) {
    return null
  }

  if (req.method === 'initialize') {
    const requestedVersion = req.params?.protocolVersion
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiateVersion(requestedVersion),
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: context.meta.name,
          version: context.meta.version,
        },
        instructions: `SuperAgent Studio MCP server (scope: ${context.scope}). Read-only inspection tools are available at all scopes; task dispatch and approval proposals require "dispatch"; project lifecycle, ticket actions, and storage scans require "ops". High-risk Studio configuration changes should be submitted via studio_propose_operation for human approval in Studio Web or Feishu.`,
      },
    }
  }

  if (req.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  const visibleTools = context.tools.filter((tool) => scopeAllows(context.scope, tool.requiredScope))

  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: visibleTools.map((tool) => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
        })),
      },
    }
  }

  if (req.method === 'tools/call') {
    const toolName = req.params?.name
    if (typeof toolName !== 'string' || !toolName) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: JSON_RPC_INVALID_PARAMS, message: 'tools/call requires string params.name' },
      }
    }
    const target = context.tools.find((tool) => tool.name === toolName)
    if (!target) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: JSON_RPC_INVALID_PARAMS, message: `Unknown tool: ${toolName}. Call tools/list to inspect available tools.` },
      }
    }
    if (!scopeAllows(context.scope, target.requiredScope)) {
      return {
        jsonrpc: '2.0',
        id,
        result: toolError(
          `权限不足：工具 ${toolName} 需要 ${target.requiredScope} 权限，当前令牌仅具备 ${context.scope} 权限。`,
        ),
      }
    }
    try {
      const result = await target.handler(req.params?.arguments ?? {})
      return { jsonrpc: '2.0', id, result }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        jsonrpc: '2.0',
        id,
        result: toolError(message),
      }
    }
  }

  if (req.method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: [] } }
  }
  if (req.method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: [] } }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: JSON_RPC_METHOD_NOT_FOUND, message: `Method not found: ${req.method}` },
  }
}

export function isAllowedMcpOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  const host = req.headers.host
  if (!host) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

export async function handleMcpHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: {
    meta: McpServerMeta
    tools: readonly McpToolDefinition[]
    scope: IntegrationScope
    readBody(req: IncomingMessage, limit?: number): Promise<unknown>
    maxBodyBytes?: number
  },
): Promise<void> {
  if (!isAllowedMcpOrigin(req)) {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'Cross-origin browser requests to /mcp are forbidden' }))
    return
  }

  if (req.method === 'GET' || req.method === 'DELETE') {
    res.writeHead(405, {
      'content-type': 'application/json; charset=utf-8',
      allow: 'POST',
    })
    res.end(JSON.stringify({ error: 'Stateless MCP HTTP endpoint only accepts POST requests' }))
    return
  }

  if (req.method !== 'POST') {
    res.writeHead(405, {
      'content-type': 'application/json; charset=utf-8',
      allow: 'POST',
    })
    res.end(JSON.stringify({ error: 'Method not allowed' }))
    return
  }

  let body: unknown
  try {
    body = await options.readBody(req, options.maxBodyBytes ?? 2 * 1024 * 1024)
  } catch (error) {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: JSON_RPC_PARSE_ERROR,
        message: error instanceof Error ? error.message : 'Invalid JSON payload',
      },
    }))
    return
  }

  try {
    if (Array.isArray(body)) {
      const responses: JsonRpcResponse[] = []
      for (const item of body) {
        const reply = await handleMcpMessage(item, options)
        if (reply) responses.push(reply)
      }
      if (!responses.length) {
        res.writeHead(202)
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(responses))
      return
    }

    const reply = await handleMcpMessage(body, options)
    if (!reply) {
      res.writeHead(202)
      res.end()
      return
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(reply))
  } catch (error) {
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: JSON_RPC_INTERNAL_ERROR,
        message: error instanceof Error ? error.message : String(error),
      },
    }))
  }
}

export async function runMcpStdioLoop(handler: (message: unknown) => Promise<JsonRpcResponse | null>): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let chain = Promise.resolve()

  const writeLine = (obj: unknown) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`)
  }

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    chain = chain.then(async () => {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        writeLine({
          jsonrpc: '2.0',
          id: null,
          error: { code: JSON_RPC_PARSE_ERROR, message: 'Parse error: invalid JSON line' },
        })
        return
      }
      if (Array.isArray(parsed)) {
        const replies: JsonRpcResponse[] = []
        for (const item of parsed) {
          const reply = await handler(item)
          if (reply) replies.push(reply)
        }
        if (replies.length) writeLine(replies)
        return
      }
      const reply = await handler(parsed)
      if (reply) writeLine(reply)
    }).catch((error) => {
      process.stderr.write(`[superagent-studio mcp] ${error instanceof Error ? error.message : String(error)}\n`)
    })
  })

  await new Promise<void>((resolve) => {
    rl.once('close', () => {
      void chain.finally(resolve)
    })
  })
}

export async function proxyMcpMessageToRemote(
  raw: unknown,
  remote: { mcpUrl: string; token: string; timeoutMs?: number },
): Promise<JsonRpcResponse | null> {
  const isNotification =
    Boolean(raw) &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    (raw as JsonRpcRequest).id === undefined
  const response = await fetch(remote.mcpUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${remote.token}`,
    },
    body: JSON.stringify(raw),
    signal: AbortSignal.timeout(remote.timeoutMs ?? 60_000),
  })
  if (response.status === 202) return null
  const text = await response.text()
  if (!response.ok) {
    if (isNotification) return null
    const id = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? ((raw as JsonRpcRequest).id ?? null)
      : null
    let detail = text.slice(0, 300)
    try {
      const parsed = JSON.parse(text)
      if (typeof parsed?.error === 'string') detail = parsed.error
      else if (typeof parsed?.error?.message === 'string') detail = parsed.error.message
    } catch {
      /* keep raw */
    }
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: JSON_RPC_INTERNAL_ERROR,
        message: `Remote MCP HTTP ${response.status}: ${detail}`,
      },
    }
  }
  if (!text.trim()) return null
  return JSON.parse(text) as JsonRpcResponse
}
