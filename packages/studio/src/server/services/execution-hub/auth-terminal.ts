import type { IncomingMessage, Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { type RawData, WebSocket, WebSocketServer } from 'ws'
import type { AgentAuthTerminalEvent } from '../../../shared/agent-auth-terminal.js'
import type { ExecutionHub } from './hub.js'

const ROUTE_PREFIX = '/ws/remote-agent-auth/'
const MAX_SESSIONS = 3
const MAX_BUFFERED_BYTES = 1024 * 1024
const MAX_INPUT_BYTES_PER_SECOND = 32 * 1024

interface LiveSession {
  key: string
  socket: WebSocket
  abort: AbortController
  closeRemote?: (reason?: string) => void
  ended: boolean
  timer: ReturnType<typeof setTimeout>
}

export interface RemoteAgentAuthTerminalOptions {
  isAuthenticated(request: IncomingMessage): boolean
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function sameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin
  const host = request.headers.host
  if (typeof origin !== 'string' || typeof host !== 'string' || !host.trim()) return false
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host.toLowerCase() === host.toLowerCase()
  } catch { return false }
}

function send(socket: WebSocket, message: unknown): void {
  if (socket.readyState !== WebSocket.OPEN) return
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    socket.close(4009, 'Authentication terminal output backpressure limit exceeded')
    return
  }
  socket.send(JSON.stringify(message))
}

function reject(socket: import('node:stream').Duplex, status: number, message: string): void {
  const label = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Bad Request'
  socket.end(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${message}\n`)
}

export function createRemoteAgentAuthTerminalManager(
  server: Server,
  hub: ExecutionHub,
  options: RemoteAgentAuthTerminalOptions,
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 12 * 1024, perMessageDeflate: false })
  const sessions = new Map<string, LiveSession>()

  const finish = (session: LiveSession, reason: string) => {
    if (session.ended) return
    session.ended = true
    clearTimeout(session.timer)
    session.closeRemote?.(reason)
    session.abort.abort()
    if (sessions.get(session.key) === session) sessions.delete(session.key)
    if (session.socket.readyState === WebSocket.OPEN) session.socket.close(1000, reason.slice(0, 100))
  }

  const start = async (socket: WebSocket, nodeId: string, providerId: string, executorClientId: string, nodeIncarnation: string) => {
    const key = `${nodeId}\0${providerId}`
    if (sessions.has(key)) {
      send(socket, { type: 'error', message: '该节点的智能体已有一个 SuperAgent Studio 登录终端正在运行。' })
      socket.close(4009, 'Authentication terminal already active')
      return
    }
    if (sessions.size >= MAX_SESSIONS) {
      send(socket, { type: 'error', message: 'SuperAgent Studio 登录终端数量已达到上限，请先关闭其他终端。' })
      socket.close(4009, 'Too many authentication terminals')
      return
    }
    const abort = new AbortController()
    const session: LiveSession = {
      key, socket, abort, ended: false,
      timer: setTimeout(() => finish(session, '登录终端已达到 20 分钟时限，请重新打开并继续登录。'), 20 * 60 * 1000),
    }
    session.timer.unref()
    sessions.set(key, session)
    let ready = false
    const earlyEvents: AgentAuthTerminalEvent[] = []
    const deliver = (event: AgentAuthTerminalEvent) => {
      send(socket, event)
      if (event.type === 'exit') finish(session, 'CLI exited')
      else if (event.type === 'error') finish(session, event.message)
    }
    try {
      const remote = await hub.openAgentAuthTerminal(nodeId, executorClientId, nodeIncarnation, providerId,
        randomUUID(), event => {
          if (session.ended) return
          if (!ready) {
            if (earlyEvents.length < 32) earlyEvents.push(event)
            else finish(session, '登录终端启动期间输出过多，请重新打开终端。')
            return
          }
          deliver(event)
        }, abort.signal)
      session.closeRemote = remote.close
      if (session.ended || socket.readyState !== WebSocket.OPEN) return finish(session, 'Browser disconnected')
      ready = true
      send(socket, { type: 'ready', instructions: remote.instructions, cols: 100, rows: 30 })
      for (const event of earlyEvents) {
        if (session.ended) break
        deliver(event)
      }
      earlyEvents.length = 0

      let inputWindowAt = Date.now()
      let inputWindowBytes = 0
      socket.on('message', (data, binary) => {
        if (session.ended) return
        if (binary) return finish(session, 'Only terminal control messages are accepted')
        const raw = rawText(data)
        if (Buffer.byteLength(raw) > 10 * 1024) return finish(session, 'Terminal input is too large')
        let value: unknown
        try { value = JSON.parse(raw) } catch { return finish(session, 'Invalid terminal control message') }
        if (!value || typeof value !== 'object' || Array.isArray(value)) return finish(session, 'Invalid terminal control message')
        const message = value as Record<string, unknown>
        if (message.type === 'input' && typeof message.data === 'string' && Object.keys(message).length === 2) {
          const bytes = Buffer.byteLength(message.data)
          const now = Date.now()
          if (now - inputWindowAt >= 1000) { inputWindowAt = now; inputWindowBytes = 0 }
          inputWindowBytes += bytes
          if (bytes > 8192 || inputWindowBytes > MAX_INPUT_BYTES_PER_SECOND) return finish(session, 'Terminal input rate exceeded')
          try { remote.input(message.data) } catch { finish(session, '无法向 AgentHost 投递终端输入。') }
          return
        }
        if (message.type === 'resize' && Number.isInteger(message.cols) && Number.isInteger(message.rows)
          && Object.keys(message).length === 3) {
          try { remote.resize(Number(message.cols), Number(message.rows)) } catch { finish(session, '无法调整 AgentHost 终端大小。') }
          return
        }
        finish(session, 'Unsupported terminal control message')
      })
      socket.once('close', () => finish(session, 'Browser disconnected'))
      socket.once('error', () => finish(session, 'Browser connection failed'))
    } catch (error) {
      const message = error instanceof Error ? error.message : '无法启动远程智能体登录终端。'
      send(socket, { type: 'error', message: message.slice(0, 500) })
      finish(session, 'Authentication terminal unavailable')
    }
  }

  const upgrade = (request: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith(ROUTE_PREFIX)) return
    const match = /^\/ws\/remote-agent-auth\/([^/]+)\/([^/]+)$/.exec(url.pathname)
    if (!match) { reject(socket, 404, 'unknown authentication route'); return }
    if (!options.isAuthenticated(request)) { reject(socket, 401, 'unauthorized'); return }
    if (!sameOrigin(request)) { reject(socket, 403, 'cross-origin websocket denied'); return }
    let nodeId: string
    let providerId: string
    try { nodeId = decodeURIComponent(match[1]!); providerId = decodeURIComponent(match[2]!) }
    catch { reject(socket, 400, 'invalid route'); return }
    const executorClientId = url.searchParams.get('executorClientId') ?? ''
    const nodeIncarnation = url.searchParams.get('nodeIncarnation') ?? ''
    if (!nodeId.trim() || nodeId.length > 160 || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(providerId)
      || !executorClientId.trim() || executorClientId.length > 160 || !nodeIncarnation.trim() || nodeIncarnation.length > 160) {
      reject(socket, 400, 'invalid identity'); return
    }
    wss.handleUpgrade(request, socket, head, ws => { void start(ws, nodeId, providerId, executorClientId, nodeIncarnation) })
  }
  server.on('upgrade', upgrade)

  return {
    close() {
      server.off('upgrade', upgrade)
      for (const session of sessions.values()) finish(session, 'Manager stopping')
      for (const socket of wss.clients) socket.terminate()
      wss.close()
    },
  }
}
