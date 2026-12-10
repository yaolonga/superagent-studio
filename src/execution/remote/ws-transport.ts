/**
 * Zero-dependency RFC 6455 WebSocket transport for JSON-RPC 2.0 remote agent communication:
 * - Server side (`RemoteWsServer`) over `node:http` Upgrade, validating Bearer token & binding to `RemoteNodeRegistry`.
 * - Client side (`connectWebSocketTransport`) wrapping Node 22+ built-in `WebSocket`.
 */
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { JsonRpcMessage, RemoteTransport } from '../contracts/remote-protocol.ts'
import type { RemoteNodeRegistry } from './node-registry.ts'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 4 * 1024 * 1024

function encodeServerTextFrame(payload: string): Buffer {
  const data = Buffer.from(payload, 'utf8')
  const len = data.length
  if (len < 126) {
    const out = Buffer.allocUnsafe(2 + len)
    out[0] = 0x81
    out[1] = len
    data.copy(out, 2)
    return out
  }
  if (len < 65536) {
    const out = Buffer.allocUnsafe(4 + len)
    out[0] = 0x81
    out[1] = 126
    out.writeUInt16BE(len, 2)
    data.copy(out, 4)
    return out
  }
  const out = Buffer.allocUnsafe(10 + len)
  out[0] = 0x81
  out[1] = 127
  out.writeBigUInt64BE(BigInt(len), 2)
  data.copy(out, 10)
  return out
}

function encodeServerControlFrame(opcode: 0x08 | 0x09 | 0x0a, body: Buffer = Buffer.alloc(0)): Buffer {
  const out = Buffer.allocUnsafe(2 + body.length)
  out[0] = 0x80 | opcode
  out[1] = body.length
  body.copy(out, 2)
  return out
}

function extractBearerToken(req: IncomingMessage): { token?: string; subprotocol?: string } {
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return { token: auth.slice('Bearer '.length).trim() }
  }
  const proto = req.headers['sec-websocket-protocol']
  if (typeof proto === 'string') {
    const parts = proto.split(',').map(p => p.trim())
    const bearer = parts.find(p => p.startsWith('bearer.'))
    if (bearer) {
      return {
        token: bearer.slice('bearer.'.length),
        subprotocol: parts.includes('dsh-agent-v1') ? 'dsh-agent-v1' : undefined,
      }
    }
  }
  return {}
}

/** Wraps an upgraded RFC 6455 `Duplex` socket as a `RemoteTransport`. */
export function createServerSocketTransport(socket: Duplex, initialHead: Buffer = Buffer.alloc(0)): RemoteTransport {
  const msgListeners = new Set<(m: JsonRpcMessage) => void>()
  const closeListeners = new Set<(code?: number, reason?: string) => void>()
  let closed = false
  let buffer: Buffer = initialHead.length ? Buffer.from(initialHead) : Buffer.alloc(0)
  let fragmented: Buffer[] = []

  const closeOnce = (code = 1000, reason = '') => {
    if (closed) return
    closed = true
    try {
      const msgBuf = Buffer.from(reason, 'utf8').subarray(0, 120)
      const body = Buffer.allocUnsafe(2 + msgBuf.length)
      body.writeUInt16BE(code, 0)
      msgBuf.copy(body, 2)
      socket.end(encodeServerControlFrame(0x08, body))
    } catch {
      socket.destroy()
    }
    for (const fn of closeListeners) fn(code, reason)
  }

  const processBuffer = () => {
    while (buffer.length >= 2 && !closed) {
      const b0 = buffer[0]!
      const b1 = buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2
      if (payloadLen === 126) {
        if (buffer.length < 4) return
        payloadLen = buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return
        const bigLen = buffer.readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          closeOnce(4009, 'Message Too Big')
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }
      if (payloadLen > MAX_FRAME_BYTES) {
        closeOnce(4009, 'Message Too Big')
        return
      }
      const maskLen = masked ? 4 : 0
      if (buffer.length < offset + maskLen + payloadLen) return

      const maskKey = masked ? buffer.subarray(offset, offset + 4) : undefined
      const payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + payloadLen))
      if (maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] = payload[i]! ^ maskKey[i % 4]!
        }
      }
      buffer = buffer.subarray(offset + maskLen + payloadLen)

      if (opcode === 0x08) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        closeOnce(code, reason)
        return
      }
      if (opcode === 0x09) {
        if (!closed) socket.write(encodeServerControlFrame(0x0a, payload))
        continue
      }
      if (opcode === 0x0a) continue
      if (opcode === 0x01 || opcode === 0x00) {
        fragmented.push(payload)
        if (!fin) continue
        const text = Buffer.concat(fragmented).toString('utf8')
        fragmented = []
        try {
          const parsed = JSON.parse(text) as JsonRpcMessage
          for (const fn of msgListeners) fn(parsed)
        } catch {
          closeOnce(1007, 'Invalid JSON payload')
          return
        }
      }
    }
  }

  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    processBuffer()
  })
  socket.on('close', () => {
    if (closed) return
    closed = true
    for (const fn of closeListeners) fn(1006, 'Socket closed')
  })
  socket.on('error', () => {
    if (closed) return
    closed = true
    for (const fn of closeListeners) fn(1006, 'Socket error')
  })

  if (buffer.length) queueMicrotask(processBuffer)

  return {
    send(message) {
      if (closed) throw new Error('WebSocket transport is closed')
      const raw = JSON.stringify(message)
      if (Buffer.byteLength(raw, 'utf8') > MAX_FRAME_BYTES) {
        throw new Error('Outgoing frame exceeds 4 MiB limit')
      }
      socket.write(encodeServerTextFrame(raw))
    },
    onMessage(handler) {
      msgListeners.add(handler)
      return () => { msgListeners.delete(handler) }
    },
    onClose(handler) {
      closeListeners.add(handler)
      return () => { closeListeners.delete(handler) }
    },
    close(code, reason) {
      closeOnce(code, reason)
    },
  }
}

export interface RemoteWsServerOptions {
  readonly host?: string
  readonly port: number
  readonly path?: string
  readonly authTokens?: readonly string[]
  readonly registry: RemoteNodeRegistry
}

/**
 * Standalone `node:http` + RFC 6455 WebSocket server endpoint (`/ws/nodes`) accepting remote
 * `dsh-agent-host` connections, validating Bearer tokens, and binding them to `RemoteNodeRegistry`.
 */
export class RemoteWsServer {
  private readonly server: Server
  private readonly path: string
  private readonly tokens?: Set<string>

  constructor(private readonly options: RemoteWsServerOptions) {
    this.path = options.path ?? '/ws/nodes'
    this.tokens = options.authTokens?.length ? new Set(options.authTokens) : undefined
    this.server = createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' })
      res.end('WebSocket upgrade required')
    })
    this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== this.path) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
      return
    }
    const { token, subprotocol } = extractBearerToken(req)
    if (this.tokens && (!token || !this.tokens.has(token))) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || !key) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return
    }
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      ...(subprotocol ? [`Sec-WebSocket-Protocol: ${subprotocol}`] : []),
      '',
      '',
    ]
    socket.write(headers.join('\r\n'))
    const transport = createServerSocketTransport(socket, head)
    this.options.registry.bindTransport(transport)
  }

  async start(): Promise<{ port: number; host: string }> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.options.port, this.options.host ?? '127.0.0.1', () => {
        this.server.removeListener('error', reject)
        const addr = this.server.address()
        if (!addr || typeof addr === 'string') {
          resolve({ port: this.options.port, host: this.options.host ?? '127.0.0.1' })
          return
        }
        resolve({ port: addr.port, host: addr.address })
      })
    })
  }

  async stop(): Promise<void> {
    this.options.registry.closeAll()
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }
}

/** Connects a client `RemoteTransport` to a WebSocket server using Node 22+ built-in `WebSocket`. */
export function connectWebSocketTransport(url: string, token?: string): Promise<RemoteTransport> {
  const protocols = token ? ['dsh-agent-v1', `bearer.${token}`] : ['dsh-agent-v1']
  const ws = new WebSocket(url, protocols)
  const msgListeners = new Set<(m: JsonRpcMessage) => void>()
  const closeListeners = new Set<(code?: number, reason?: string) => void>()
  let closed = false

  ws.addEventListener('message', event => {
    try {
      const raw = typeof event.data === 'string' ? event.data : String(event.data)
      const parsed = JSON.parse(raw) as JsonRpcMessage
      for (const fn of msgListeners) fn(parsed)
    } catch {
      ws.close(1007, 'Invalid JSON')
    }
  })

  ws.addEventListener('close', event => {
    if (closed) return
    closed = true
    for (const fn of closeListeners) fn(event.code, event.reason)
  })

  const transport: RemoteTransport = {
    send(message) {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        throw new Error('Client WebSocket is not open')
      }
      ws.send(JSON.stringify(message))
    },
    onMessage(handler) {
      msgListeners.add(handler)
      return () => { msgListeners.delete(handler) }
    },
    onClose(handler) {
      closeListeners.add(handler)
      return () => { closeListeners.delete(handler) }
    },
    close(code, reason) {
      if (closed) return
      closed = true
      try { ws.close(code ?? 1000, reason) } catch { /* ignore */ }
      for (const fn of closeListeners) fn(code, reason)
    },
  }

  return new Promise((resolve, reject) => {
    const onOpen = () => {
      cleanup()
      resolve(transport)
    }
    const onError = () => {
      cleanup()
      reject(new Error(`WebSocket connection failed: ${url}`))
    }
    const onClose = (event: CloseEvent) => {
      cleanup()
      reject(new Error(`WebSocket closed before open (${event.code}): ${event.reason || url}`))
    }
    const cleanup = () => {
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
    }
    ws.addEventListener('open', onOpen)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
  })
}
