/**
 * Per-attempt loopback HTTP + stdio JSON-RPC 2.0 MCP bridge for hosted external agents (e.g. Codex).
 * The stdio child process holds only a short-lived loopback URL and bearer token, forwarding tool calls
 * to the host `AgentHostServices.controlCall`, where Ticket/Attempt/fence validation runs.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ControlRequest, ControlResponse, JsonValue } from '@superagent-studio/contracts/hosted'
import type { ToolSchemaInfo } from '@superagent-studio/contracts/hosted'

export interface McpBridgeHandle {
  readonly command: string
  readonly args: string[]
  readonly env: Record<string, string>
  close(): Promise<void>
}

const MCP_STDIO_SCRIPT = `'use strict';
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const url = process.env.DSH_WORKER_MCP_URL;
const token = process.env.DSH_WORKER_MCP_TOKEN;
const tools = (() => {
  if (process.env.DSH_WORKER_MCP_TOOLS) return JSON.parse(process.env.DSH_WORKER_MCP_TOOLS);
  try { return JSON.parse(readFileSync(join(__dirname, 'tools.json'), 'utf8')); } catch { return []; }
})();
let buf = '';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
async function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (method === 'initialize') {
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'dsh-worker', version: '1.0.0' } } });
    return;
  }
  if (method === 'notifications/initialized' || method === 'ping') {
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: { tools: tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters })) } });
    return;
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ callId: randomUUID(), name, arguments: args }),
      });
      const payload = await res.json();
      if (payload.state === 'ok') {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload.result) }], isError: false } });
      } else {
        const errText = (payload.error && payload.error.message) || payload.state || 'Tool call failed';
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: errText }], isError: true } });
      }
    } catch (err) {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(err && err.message ? err.message : err) }], isError: true } });
    }
    return;
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf('\\n');
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try { void handle(JSON.parse(line)); } catch {}
  }
});
`;

export async function startMcpBridge(
  ref: ControlRequest['ref'],
  schemas: ToolSchemaInfo[],
  onCall: (request: ControlRequest, signal: AbortSignal) => Promise<ControlResponse>,
  defaultTimeoutMs = 120_000,
  signal?: AbortSignal,
): Promise<McpBridgeHandle> {
  signal?.throwIfAborted()
  const token = randomUUID()
  const active = new Set<AbortController>()
  let closed = false

  const server = createServer(async (req, res) => {
    if (closed || req.method !== 'POST' || req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 403
      res.end('Forbidden')
      return
    }
    let parsed: { callId?: string; name?: string; arguments?: JsonValue }
    try {
      // Keep UTF-8 code points intact when a client splits them across network packets.
      req.setEncoding('utf8')
      let raw = ''
      for await (const chunk of req) raw += chunk
      parsed = JSON.parse(raw) as { callId?: string; name?: string; arguments?: JsonValue }
    } catch {
      res.statusCode = 400
      res.end('Bad JSON')
      return
    }
    const controller = new AbortController()
    active.add(controller)
    req.once('aborted', () => {
      if (!controller.signal.aborted) controller.abort(new Error('MCP client disconnected'))
    })
    res.once('close', () => {
      if (!res.writableEnded && !controller.signal.aborted) controller.abort(new Error('MCP client disconnected'))
    })
    try {
      const request: ControlRequest = {
        version: 1,
        ref,
        callId: parsed.callId || randomUUID(),
        kind: 'tool',
        name: String(parsed.name ?? ''),
        arguments: parsed.arguments ?? {},
        deadline: new Date(Date.now() + defaultTimeoutMs).toISOString(),
      }
      const response = await onCall(request, controller.signal)
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(response))
    } catch (error) {
      res.statusCode = 500
      res.end(JSON.stringify({ callId: parsed.callId ?? '', state: 'error', error: { code: 'BRIDGE_ERROR', message: String(error), phase: 'tool', retryable: false } }))
    } finally {
      active.delete(controller)
    }
  })

  let scriptDir: string | undefined
  const close = async () => {
    closed = true
    for (const controller of active) controller.abort()
    active.clear()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    if (scriptDir) {
      try { rmSync(scriptDir, { recursive: true, force: true }) } catch {}
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort)
        server.off('error', onError)
        server.off('listening', onListening)
      }
      const onError = (error: Error) => { cleanup(); reject(error) }
      const onAbort = () => { cleanup(); reject(signal?.reason) }
      const onListening = () => { cleanup(); resolve() }
      signal?.addEventListener('abort', onAbort, { once: true })
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(0, '127.0.0.1')
    })
    signal?.throwIfAborted()
    const { port } = server.address() as { port: number }
    scriptDir = mkdtempSync(join(tmpdir(), 'superagent-mcp-bridge-'))
    const scriptPath = join(scriptDir, 'bridge.cjs')
    writeFileSync(scriptPath, MCP_STDIO_SCRIPT, { encoding: 'utf8', mode: 0o600 })
    writeFileSync(join(scriptDir, 'tools.json'), JSON.stringify(schemas), { encoding: 'utf8', mode: 0o600 })
    return {
      command: process.execPath,
      args: [scriptPath],
      env: {
        DSH_WORKER_MCP_URL: `http://127.0.0.1:${port}/call`,
        DSH_WORKER_MCP_TOKEN: token,
      },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
