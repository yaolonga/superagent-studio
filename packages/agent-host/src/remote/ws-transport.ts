/**
 * Zero-dependency RFC 6455 WebSocket transport for JSON-RPC 2.0 remote agent communication:
 * - Server side (`RemoteWsServer`) over `node:http` Upgrade, validating Bearer token & binding to `RemoteNodeRegistry`.
 * - Client side (`connectWebSocketTransport`) wrapping Node 22+ built-in `WebSocket`.
 */
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { REMOTE_BINARY_MESSAGE_LIMIT, type JsonRpcMessage, type RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import type { RemoteNodeRegistry } from './node-registry.ts'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 4 * 1024 * 1024
const MAX_BINARY_QUEUE_BYTES = 1024 * 1024

function encodeServerDataFrame(opcode: 1 | 2, data: Uint8Array): Buffer {
  const len = data.length
  if (len < 126) {
    const out = Buffer.allocUnsafe(2 + len)
    out[0] = 0x80 | opcode
    out[1] = len
    out.set(data, 2)
    return out
  }
  if (len < 65536) {
    const out = Buffer.allocUnsafe(4 + len)
    out[0] = 0x80 | opcode
    out[1] = 126
    out.writeUInt16BE(len, 2)
    out.set(data, 4)
    return out
  }
  const out = Buffer.allocUnsafe(10 + len)
  out[0] = 0x80 | opcode
  out[1] = 127
  out.writeBigUInt64BE(BigInt(len), 2)
  out.set(data, 10)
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
    return {
      token: bearer?.slice('bearer.'.length),
      subprotocol: parts.includes('dsh-agent-v1') ? 'dsh-agent-v1' : undefined,
    }
  }
  return {}
}

/** Wraps an upgraded RFC 6455 `Duplex` socket as a `RemoteTransport`. */
export function createServerSocketTransport(socket: Duplex, initialHead: Buffer = Buffer.alloc(0)): RemoteTransport {
  const msgListeners = new Set<(m: JsonRpcMessage) => void>()
  const binaryListeners = new Set<(bytes: Uint8Array) => void>()
  const closeListeners = new Set<(code?: number, reason?: string) => void>()
  let closed = false
  let buffer: Buffer = initialHead.length ? Buffer.from(initialHead) : Buffer.alloc(0)
  let fragmented: Buffer[] = []
  let fragmentOpcode: 1 | 2 | undefined
  let messageBytes = 0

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
      if (!masked || (b0 & 0x70) !== 0 || ![0, 1, 2, 8, 9, 10].includes(opcode)
        || (opcode >= 8 && (!fin || (b1 & 0x7f) > 125))) {
        closeOnce(1002, 'Invalid frame')
        return
      }
      const dataOpcode = opcode === 0 ? fragmentOpcode : opcode
      if ((!opcode && !fragmentOpcode) || ((opcode === 1 || opcode === 2) && fragmentOpcode)) {
        closeOnce(1002, 'Invalid continuation')
        return
      }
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
      if (opcode < 8 && messageBytes + payloadLen > (dataOpcode === 2 ? REMOTE_BINARY_MESSAGE_LIMIT : MAX_FRAME_BYTES)) {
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
      if (dataOpcode === 1 || dataOpcode === 2) {
        if (!fin) {
          fragmentOpcode = dataOpcode
          if (payload.length) fragmented.push(payload)
          messageBytes += payload.length
          continue
        }
        const data = fragmented.length ? Buffer.concat([...fragmented, payload], messageBytes + payload.length) : payload
        fragmented = []
        fragmentOpcode = undefined
        messageBytes = 0
        if (dataOpcode === 2) {
          if (!binaryListeners.size) {
            closeOnce(1003, 'Binary messages are not enabled')
            return
          }
          for (const fn of binaryListeners) fn(data)
          continue
        }
        try {
          const parsed = JSON.parse(data.toString('utf8')) as JsonRpcMessage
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
      socket.write(encodeServerDataFrame(1, Buffer.from(raw, 'utf8')))
    },
    onMessage(handler) {
      msgListeners.add(handler)
      return () => { msgListeners.delete(handler) }
    },
    binary: {
      trySend(bytes) {
        if (closed || socket.destroyed) throw new Error('WebSocket transport is closed')
        if (bytes.byteLength > REMOTE_BINARY_MESSAGE_LIMIT) throw new Error('Binary message exceeds 256 KiB limit')
        if (socket.writableLength + bytes.byteLength + 10 > MAX_BINARY_QUEUE_BYTES) return false
        socket.write(encodeServerDataFrame(2, bytes))
        return true
      },
      onMessage(handler) {
        binaryListeners.add(handler)
        return () => { binaryListeners.delete(handler) }
      },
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

/** Completes an RFC 6455 WebSocket Upgrade handshake on an existing HTTP server socket and returns a JSON transport. */
export function acceptWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  subprotocol?: string,
): RemoteTransport | undefined {
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || !key) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    return undefined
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
  return createServerSocketTransport(socket, head)
}

export interface RemoteWsServerOptions {
  readonly host?: string
  readonly port: number
  readonly path?: string
  readonly authTokens?: readonly string[]
  /** When configured, only these node-bound credentials are accepted on this listener. */
  readonly nodeCredentials?: readonly { nodeId: string; token: string }[]
  readonly registry?: RemoteNodeRegistry
  /** Handle an authenticated peer as a transport without assuming that this server is the controller. */
  readonly onTransport?: (transport: RemoteTransport, authorizedNodeId?: string) => void
}

/**
 * Standalone `node:http` + RFC 6455 WebSocket server endpoint (`/ws/nodes`) accepting remote
 * `dsh-agent-host` connections, validating Bearer tokens, and binding them to `RemoteNodeRegistry`.
 */
export class RemoteWsServer {
  private readonly server: Server
  private readonly path: string
  private readonly tokens?: Set<string>
  private readonly nodesByToken?: Map<string, string>
  private readonly acceptedTransports = new Set<RemoteTransport>()
  private stopping = false

  constructor(private readonly options: RemoteWsServerOptions) {
    this.path = options.path ?? '/ws/nodes'
    this.tokens = options.authTokens?.length ? new Set(options.authTokens) : undefined
    this.nodesByToken = options.nodeCredentials?.length
      ? new Map(options.nodeCredentials.map(({ nodeId, token }) => [token, nodeId]))
      : undefined
    this.server = createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' })
      res.end('WebSocket upgrade required')
    })
    this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.stopping) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== this.path) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
      return
    }
    const { token, subprotocol } = extractBearerToken(req)
    const authorizedNodeId = token ? this.nodesByToken?.get(token) : undefined
    if (this.nodesByToken ? !authorizedNodeId : this.tokens && (!token || !this.tokens.has(token))) {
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
    this.acceptedTransports.add(transport)
    transport.onClose(() => this.acceptedTransports.delete(transport))
    if (this.options.onTransport) this.options.onTransport(transport, authorizedNodeId)
    else if (this.options.registry) this.options.registry.bindTransport(transport, authorizedNodeId)
    else transport.close(1011, 'No WebSocket peer handler configured')
  }

  async start(): Promise<{ port: number; host: string }> {
    this.stopping = false
    const requestedHost = this.options.host?.trim() ?? '127.0.0.1'
    const host = requestedHost.toLowerCase() === 'localhost' ? '127.0.0.1' : requestedHost.replace(/^\[|\]$/g, '')
    const hasCredentials = !!(this.options.authTokens?.length || this.options.nodeCredentials?.length)
    if (!hasCredentials && !isLoopbackHost(host)) {
      throw new Error('REMOTE_AUTH_REQUIRED: configure a token or node-bound credential before listening outside loopback')
    }
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.options.port, host, () => {
        this.server.removeListener('error', reject)
        const addr = this.server.address()
        if (!addr || typeof addr === 'string') {
          resolve({ port: this.options.port, host })
          return
        }
        resolve({ port: addr.port, host: addr.address })
      })
    })
  }

  async stop(): Promise<void> {
    this.stopping = true
    // Close only transports accepted by this listener. Other connection paths share
    // the registry and must remain alive when this listener is reconfigured.
    for (const transport of this.acceptedTransports) transport.close(1001, 'WebSocket server stopping')
    this.acceptedTransports.clear()
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }
}

function isLoopbackHost(host: string): boolean {
  const version = isIP(host)
  return version === 4 ? host.startsWith('127.') : version === 6 && host === '::1'
}

/** Connects a client `RemoteTransport` to a WebSocket server using Node 22+ built-in `WebSocket`. */
export function connectWebSocketTransport(url: string, token?: string, openTimeoutMs = 10_000): Promise<RemoteTransport> {
  const protocols = token ? ['dsh-agent-v1', `bearer.${token}`] : ['dsh-agent-v1']
  const ws = new WebSocket(url, protocols)
  ws.binaryType = 'arraybuffer'
  const msgListeners = new Set<(m: JsonRpcMessage) => void>()
  const binaryListeners = new Set<(bytes: Uint8Array) => void>()
  const closeListeners = new Set<(code?: number, reason?: string) => void>()
  let closed = false

  ws.addEventListener('message', event => {
    if (closed) return
    if (event.data instanceof ArrayBuffer) {
      if (!binaryListeners.size || event.data.byteLength > REMOTE_BINARY_MESSAGE_LIMIT) {
        ws.close(4009, 'Unexpected binary message')
        return
      }
      const bytes = new Uint8Array(event.data)
      for (const fn of binaryListeners) fn(bytes)
      return
    }
    try {
      const raw = typeof event.data === 'string' ? event.data : String(event.data)
      const parsed = JSON.parse(raw) as JsonRpcMessage
      for (const fn of msgListeners) fn(parsed)
    } catch {
      transport.close(4007, 'Invalid JSON')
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
    binary: {
      trySend(bytes) {
        if (closed || ws.readyState !== WebSocket.OPEN) throw new Error('Client WebSocket is not open')
        if (bytes.byteLength > REMOTE_BINARY_MESSAGE_LIMIT) throw new Error('Binary message exceeds 256 KiB limit')
        if (ws.bufferedAmount + bytes.byteLength + 14 > MAX_BINARY_QUEUE_BYTES) return false
        ws.send(Uint8Array.from(bytes))
        return true
      },
      onMessage(handler) {
        binaryListeners.add(handler)
        return () => { binaryListeners.delete(handler) }
      },
    },
    onClose(handler) {
      closeListeners.add(handler)
      return () => { closeListeners.delete(handler) }
    },
    close(code, reason) {
      if (closed) return
      closed = true
      const wireCode = !code || code === 1000 ? 1000 : code >= 3000 && code <= 4999 ? code : 4011
      ws.close(wireCode, reason && Buffer.byteLength(reason) <= 123 ? reason : undefined)
      for (const fn of closeListeners) fn(code, reason)
    },
  }

  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      cleanup()
      transport.close(4008, 'WebSocket open timeout')
      reject(new Error('WebSocket connection timed out'))
    }, openTimeoutMs)
    deadline.unref?.()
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
      clearTimeout(deadline)
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
    }
    ws.addEventListener('open', onOpen)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
  })
}
