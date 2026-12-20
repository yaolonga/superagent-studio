import { createServer, request, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it, onTestFinished } from 'vitest'
import { connectWebSocketTransport, RemoteWsServer } from '@superagent-studio/agent-host/remote/ws-transport'

const { createProfileProxy } = await import('../scripts/' + 'profile-proxy.mjs')
const host = '127.0.0.1'
const upgrade = {
  connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
}
const protocols = 'dsh-agent-v1, bearer.test-profile'
const handshake = { ...upgrade, 'sec-websocket-protocol': protocols }

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
  return (server.address() as AddressInfo).port
}

async function fixture({ allowedHost = host, verified = true, anonymousStatus = 401 } = {}) {
  const hits: IncomingMessage[] = []
  const backend = createServer((req, res) => { hits.push(req); res.writeHead(400).end() })
  backend.on('upgrade', (req, socket) => {
    hits.push(req)
    const authenticated = req.headers.authorization || req.headers['sec-websocket-protocol']?.includes('bearer.')
    if (!authenticated && anonymousStatus !== 101) {
      socket.end(`HTTP/1.1 ${anonymousStatus} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n')
  })
  const targetPort = await listen(backend)
  const port = await listen(createProfileProxy({ allowedHost, targetPort, verifyTarget: async () => verified }))
  function send(headers: Record<string, string> = handshake, path = '/ws/nodes', method = 'GET') {
    return new Promise<number>((resolve, reject) => {
      const client = request({ host, port, method, path, headers, agent: false })
      client.once('response', res => { res.resume(); resolve(res.statusCode!) })
      client.once('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode!) })
      client.once('error', (error: NodeJS.ErrnoException) => error.code === 'ECONNRESET' ? resolve(0) : reject(error))
      client.setTimeout(2000, () => client.destroy(new Error('Proxy response timed out')))
      client.end()
    })
  }
  return { hits, send }
}

it('probes without credentials before forwarding either supported authentication header', async () => {
  for (const headers of [handshake, { ...upgrade, authorization: 'Bearer test-profile' }]) {
    const { hits, send } = await fixture()
    expect(await send(headers)).toBe(101)
    expect(hits).toHaveLength(2)
    expect(hits[0]).toMatchObject({ method: 'GET', url: '/ws/nodes', headers: { upgrade: 'websocket' } })
    expect(hits[0]!.headers.authorization).toBeUndefined()
    expect(hits[0]!.headers['sec-websocket-protocol'] ?? '').not.toContain('bearer.')
    expect(hits[1]).toMatchObject({ method: 'GET', url: '/ws/nodes', headers })
  }
})

it('withholds the handshake when the target profile identity does not match', async () => {
  const { hits, send } = await fixture({ verified: false })
  expect(await send()).not.toBe(101)
  expect(hits.some(req => req.headers['sec-websocket-protocol'] === protocols)).toBe(false)
})

it('withholds credentials when the anonymous upgrade does not return 401', async () => {
  for (const anonymousStatus of [400, 101]) {
    const { hits, send } = await fixture({ anonymousStatus })
    expect(await send()).not.toBe(101)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.headers['sec-websocket-protocol'] ?? '').not.toContain('bearer.')
  }
})

it('rejects other source addresses, ordinary HTTP, other paths and non-GET upgrades before contacting the backend', async () => {
  const blocked = await fixture({ allowedHost: '127.0.0.2' })
  expect(await blocked.send()).not.toBe(101)
  expect(blocked.hits).toHaveLength(0)
  const { hits, send } = await fixture()
  expect(await send({})).not.toBe(101)
  expect(await send(handshake, '/ws/other')).not.toBe(101)
  expect(await send(handshake, '/ws/nodes', 'POST')).not.toBe(101)
  expect(hits).toHaveLength(0)
})

it('relays JSON-RPC and binary frames through an authenticated SuperAgent connection', async () => {
  const backend = new RemoteWsServer({ host, port: 0, authTokens: ['fixture'], onTransport(transport) {
    transport.onMessage(message => transport.send(message))
    transport.binary!.onMessage(bytes => transport.binary!.trySend(bytes))
  } })
  const target = await backend.start()
  onTestFinished(() => backend.stop())
  const proxy = createProfileProxy({ allowedHost: host, targetPort: target.port })
  const port = await listen(proxy)
  const client = await connectWebSocketTransport(`ws://${host}:${port}/ws/nodes`, 'fixture')
  try {
    const reply = Promise.withResolvers<unknown>()
    const binary = Promise.withResolvers<Uint8Array>()
    client.onMessage(reply.resolve)
    client.binary!.onMessage(binary.resolve)
    const message = { jsonrpc: '2.0' as const, method: 'echo', params: { value: 42 } }
    client.send(message)
    expect(await reply.promise).toEqual(message)
    const payload = new Uint8Array([0, 255, 1, 128])
    expect(client.binary!.trySend(payload)).toBe(true)
    expect(Array.from(await binary.promise)).toEqual(Array.from(payload))
    expect(proxy.connections63).toBe(1)
  } finally {
    client.close()
  }
})
