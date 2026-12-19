import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'
import { runMcpProbeLocally } from '../src/server/services/mcp-probe.js'

describe('MCP transport probes', () => {
  it('discovers tools end-to-end from stdio (paginated) and streamable-http (SSE) MCP servers', async () => {
    // 1. Real stdio MCP server via Node child process
    const stdioScript = `
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'mock-stdio-mcp', version: '1.2.3' },
              capabilities: { tools: {} },
              instructions: 'Use tools responsibly.'
            }
          }) + '\\n');
        } else if (msg.method === 'tools/list') {
          if (!msg.params || !msg.params.cursor) {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [{ name: 'ping', description: 'Ping check ' + (process.env.CUSTOM_TAG || ''), inputSchema: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] } }],
                nextCursor: 'page2'
              }
            }) + '\\n');
          } else {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [{ name: 'echo', description: 'Echo text' }]
              }
            }) + '\\n');
          }
        }
      });
    `

    const stdioRes = await runMcpProbeLocally({
      transport: 'stdio',
      serverName: 'mockstdio',
      command: process.execPath,
      args: ['-e', stdioScript],
      env: { CUSTOM_TAG: 'v42' },
      timeoutMs: 8000,
    })

    expect(stdioRes.ok).toBe(true)
    expect(stdioRes.serverInfo).toEqual({
      name: 'mock-stdio-mcp',
      version: '1.2.3',
      protocolVersion: '2025-03-26',
    })
    expect(stdioRes.instructions).toBe('Use tools responsibly.')
    expect(stdioRes.tools).toHaveLength(2)
    expect(stdioRes.tools[0]).toMatchObject({
      name: 'ping',
      prefixedName: 'mcp__mockstdio__ping',
      description: 'Ping check v42',
    })
    expect(stdioRes.tools[1]).toMatchObject({
      name: 'echo',
      prefixedName: 'mcp__mockstdio__echo',
    })

    // 2. Real streamable-http SSE MCP server
    let deletedSession = ''
    const server = createServer((req, res) => {
      if (req.method === 'DELETE') {
        deletedSession = String(req.headers['mcp-session-id'] || '')
        res.statusCode = 204
        res.end()
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (msg.method === 'initialize') {
          res.setHeader('mcp-session-id', 'sess-999')
          res.setHeader('content-type', 'application/json')
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '2025-03-26',
                serverInfo: { name: 'mock-http-mcp', version: '2.0.0' },
                capabilities: { tools: {} },
              },
            }),
          )
          return
        }
        if (msg.method === 'notifications/initialized') {
          res.statusCode = 202
          res.end()
          return
        }
        if (msg.method === 'tools/list') {
          expect(req.headers['mcp-session-id']).toBe('sess-999')
          expect(req.headers.authorization).toBe('Bearer http-tok')
          res.setHeader('content-type', 'text/event-stream')
          const payload = JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [{ name: 'search_docs', description: 'Search docs' }],
            },
          })
          res.end(`event: message\ndata: ${payload}\n\n`)
        }
      })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const addr = server.address() as { port: number }
      const httpRes = await runMcpProbeLocally({
        transport: 'streamable-http',
        serverName: 'docs',
        url: `http://127.0.0.1:${addr.port}/mcp`,
        headers: { Authorization: 'Bearer http-tok' },
        timeoutMs: 8000,
      })

      expect(httpRes.ok).toBe(true)
      expect(httpRes.serverInfo?.name).toBe('mock-http-mcp')
      expect(httpRes.tools).toEqual([
        {
          name: 'search_docs',
          prefixedName: 'mcp__docs__search_docs',
          description: 'Search docs',
        },
      ])
      // Give the fire-and-forget DELETE a brief moment if needed
      await new Promise((r) => setTimeout(r, 30))
      expect(deletedSession).toBe('sess-999')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
