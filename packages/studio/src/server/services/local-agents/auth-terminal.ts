import type { IncomingMessage, Server } from 'node:http'
import { createRequire } from 'node:module'
import { join, posix } from 'node:path'
import type { IPty } from 'node-pty'
import { type RawData, WebSocket, WebSocketServer } from 'ws'
import { RUNTIME_BASE_ENV, proxyEnv } from '../../infra/exec.js'
import { IS_WIN_HOST, RUNTIME_HOME, WSL_INFO } from '../../infra/runtime.js'
import { getAgentRuntimeRegistry } from './index.js'
import type { LocalAgentAuthSessionSpec } from './types.js'

const ROUTE_PREFIX = '/ws/local-agent-auth/'
const AGENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const MAX_SESSIONS = 3
const SESSION_TTL_MS = 20 * 60 * 1000
const MAX_BUFFERED_BYTES = 1024 * 1024
const MAX_INPUT_BYTES_PER_SECOND = 32 * 1024

type PtySpawn = typeof import('node-pty')['spawn']
// Isolated updates share the launcher's host-native addon, never the POSIX bundle's dependencies.
const spawnPty: PtySpawn = (...args) => {
  const launcher = process.env.SUPERAGENT_MANAGER_LAUNCH_PACKAGE
  const require = createRequire(launcher ? join(launcher, 'package.json') : import.meta.url)
  return (require('node-pty') as typeof import('node-pty')).spawn(...args)
}

interface LiveSession {
  agentId: string
  socket: WebSocket
  pty: IPty
  ended: boolean
  timer: ReturnType<typeof setTimeout>
}

export interface LocalAgentAuthTerminalOptions {
  isAuthenticated: (request: IncomingMessage) => boolean
  getSession?: (agentId: string) => Promise<LocalAgentAuthSessionSpec>
  spawnPty?: PtySpawn
  isWindowsHost?: boolean
  wsl?: { distro: string | null; user: string | null; available: boolean }
  runtimeHome?: string
  basePath?: string
  proxyEnvironment?: () => Record<string, string>
}

export interface LocalAgentAuthTerminalManager {
  /** Handles only /ws/local-agent-auth/* upgrades. */
  handleUpgrade: (request: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => boolean
  close: () => void
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function rejectUpgrade(socket: import('node:stream').Duplex, status: number, message: string): void {
  const label =
    status === 401
      ? 'Unauthorized'
      : status === 403
        ? 'Forbidden'
        : status === 404
          ? 'Not Found'
          : 'Bad Request'
  socket.end(
    `HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${message}\n`,
  )
}

function sameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin
  const host = request.headers.host
  if (typeof origin !== 'string' || typeof host !== 'string' || !host.trim()) return false
  try {
    const parsed = new URL(origin)
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.host.toLowerCase() === host.toLowerCase()
    )
  } catch {
    return false
  }
}

function validSessionSpec(spec: LocalAgentAuthSessionSpec): boolean {
  if (!posix.isAbsolute(spec.command) || !posix.isAbsolute(spec.cwd)) return false
  if (
    spec.args.length > 32 ||
    spec.args.some((arg) => typeof arg !== 'string' || arg.length > 2048 || arg.includes('\0'))
  )
    return false
  if (
    Object.entries(spec.env).some(
      ([key, value]) =>
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
        typeof value !== 'string' ||
        value.includes('\0') ||
        value.length > 16 * 1024,
    )
  )
    return false
  return true
}

function cleanRuntimeEnvironment(
  spec: LocalAgentAuthSessionSpec,
  basePath: string,
  runtimeHome: string,
  networkEnvironment: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: runtimeHome,
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    ...networkEnvironment,
  }
  for (const [key, value] of Object.entries(spec.env)) {
    if (
      typeof value !== 'string' ||
      /(?:^PM_TOKEN$|^SUPERAGENT_MANAGER_|API[_-]?KEY|AUTH[_-]?TOKEN|ACCESS[_-]?TOKEN|PASSWORD|SECRET)/i.test(key)
    )
      continue
    env[key] = value
  }
  const pathParts = [posix.dirname(spec.command), spec.env.PATH, basePath]
    .filter((part): part is string => Boolean(part))
    .flatMap((part) => part.split(':'))
    .map((part) => part.trim())
    .filter((part) => part.startsWith('/') && !part.includes('\0'))
  env.PATH = [...new Set(pathParts)].join(':')
  env.HOME = spec.env.HOME || runtimeHome
  env.TERM = 'xterm-256color'
  return env
}

function windowsHostEnvironment(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'LOCALAPPDATA',
    'WSLENV',
  ]) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}

function launchPty(
  spec: LocalAgentAuthSessionSpec,
  env: Record<string, string>,
  deps: Required<
    Pick<
      LocalAgentAuthTerminalOptions,
      'spawnPty' | 'isWindowsHost' | 'wsl' | 'runtimeHome' | 'basePath' | 'proxyEnvironment'
    >
  >,
): IPty {
  if (!deps.isWindowsHost) {
    return deps.spawnPty(spec.command, spec.args, {
      name: 'xterm-256color',
      cols: 100,
      rows: 30,
      cwd: spec.cwd,
      env,
    })
  }

  if (!deps.wsl.available || !deps.wsl.distro) throw new Error('SuperAgent Studio 当前没有可用的 WSL 运行环境。')
  const args = ['-d', deps.wsl.distro]
  if (deps.wsl.user) args.push('-u', deps.wsl.user)
  args.push('--cd', spec.cwd, '--exec', '/usr/bin/env', '-i')
  for (const [key, value] of Object.entries(env)) args.push(`${key}=${value}`)
  args.push(spec.command, ...spec.args)
  return deps.spawnPty('wsl.exe', args, {
    name: 'xterm-256color',
    cols: 100,
    rows: 30,
    env: windowsHostEnvironment(),
  })
}

function sendJson(socket: WebSocket, message: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
}

function closeWithError(socket: WebSocket, message: string, code = 4000): void {
  sendJson(socket, { type: 'error', message: message.slice(0, 500) })
  if (socket.readyState === WebSocket.OPEN) socket.close(code, 'Authentication terminal unavailable')
}

function parseAgentId(pathname: string): string | null {
  if (!pathname.startsWith(ROUTE_PREFIX)) return null
  const encoded = pathname.slice(ROUTE_PREFIX.length)
  let id = ''
  try {
    id = decodeURIComponent(encoded)
  } catch {
    return ''
  }
  return AGENT_ID_RE.test(id) ? id : ''
}

export function createLocalAgentAuthTerminalManager(
  options: LocalAgentAuthTerminalOptions,
): LocalAgentAuthTerminalManager {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 12 * 1024, perMessageDeflate: false })
  const sessions = new Map<string, LiveSession>()
  const starting = new Set<string>()
  const getSession =
    options.getSession ?? ((agentId) => getAgentRuntimeRegistry().authenticationSession(agentId))
  const deps = {
    spawnPty: options.spawnPty ?? spawnPty,
    isWindowsHost: options.isWindowsHost ?? IS_WIN_HOST,
    wsl: options.wsl ?? WSL_INFO,
    runtimeHome: options.runtimeHome ?? RUNTIME_HOME,
    basePath: options.basePath ?? RUNTIME_BASE_ENV.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    proxyEnvironment: options.proxyEnvironment ?? proxyEnv,
  }

  const finish = (session: LiveSession, kill: boolean): void => {
    if (session.ended) return
    session.ended = true
    clearTimeout(session.timer)
    if (sessions.get(session.agentId) === session) sessions.delete(session.agentId)
    if (!kill) return
    try {
      session.pty.write('\u0003')
    } catch {
      /* already exited */
    }
    const forcedStop = setTimeout(() => {
      try {
        session.pty.kill()
      } catch {
        /* already exited */
      }
    }, 1000)
    forcedStop.unref()
  }

  const startSession = async (agentId: string, socket: WebSocket): Promise<void> => {
    if (sessions.has(agentId) || starting.has(agentId)) {
      closeWithError(socket, '该智能体已有一个 SuperAgent Studio 登录终端正在运行，请先关闭它。', 4009)
      return
    }
    if (sessions.size + starting.size >= MAX_SESSIONS) {
      closeWithError(socket, 'SuperAgent Studio 登录终端数量已达到上限，请先关闭其他终端。', 4009)
      return
    }
    starting.add(agentId)
    try {
      const spec = await getSession(agentId)
      if (socket.readyState !== WebSocket.OPEN) return
      if (!validSessionSpec(spec)) throw new Error('智能体登录适配器返回了无效的本机命令配置。')
      const env = cleanRuntimeEnvironment(spec, deps.basePath, deps.runtimeHome, deps.proxyEnvironment())
      const terminal = launchPty(spec, env, deps)
      const session: LiveSession = {
        agentId,
        socket,
        pty: terminal,
        ended: false,
        timer: setTimeout(() => {
          closeWithError(socket, '登录终端已达到 20 分钟时限，请重新打开并继续登录。', 4008)
          finish(session, true)
        }, SESSION_TTL_MS),
      }
      session.timer.unref()
      sessions.set(agentId, session)
      sendJson(socket, { type: 'ready', instructions: spec.instructions, cols: 100, rows: 30 })

      let inputWindowAt = Date.now()
      let inputWindowBytes = 0
      socket.on('message', (data, binary) => {
        if (session.ended) return
        if (binary) return socket.close(4002, 'Only terminal control messages are accepted')
        const raw = rawText(data)
        if (Buffer.byteLength(raw) > 10 * 1024) return socket.close(4002, 'Terminal input is too large')
        let message: unknown
        try {
          message = JSON.parse(raw)
        } catch {
          return socket.close(4002, 'Invalid terminal control message')
        }
        if (!message || typeof message !== 'object' || Array.isArray(message)) {
          return socket.close(4002, 'Invalid terminal control message')
        }
        const input = message as Record<string, unknown>
        if (input.type === 'input' && typeof input.data === 'string' && Object.keys(input).length === 2) {
          const bytes = Buffer.byteLength(input.data)
          const now = Date.now()
          if (now - inputWindowAt >= 1000) {
            inputWindowAt = now
            inputWindowBytes = 0
          }
          inputWindowBytes += bytes
          if (bytes > 8192 || inputWindowBytes > MAX_INPUT_BYTES_PER_SECOND) {
            return socket.close(4008, 'Terminal input rate exceeded')
          }
          try {
            terminal.write(input.data)
          } catch {
            socket.close(1011, 'Terminal input failed')
          }
          return
        }
        if (
          input.type === 'resize' &&
          Number.isInteger(input.cols) &&
          Number.isInteger(input.rows) &&
          Object.keys(input).length === 3
        ) {
          const cols = Math.max(2, Math.min(300, Number(input.cols)))
          const rows = Math.max(1, Math.min(120, Number(input.rows)))
          try {
            terminal.resize(cols, rows)
          } catch {
            socket.close(1011, 'Terminal resize failed')
          }
          return
        }
        socket.close(4002, 'Unsupported terminal control message')
      })

      terminal.onData((data) => {
        if (session.ended || socket.readyState !== WebSocket.OPEN) return
        if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
          socket.close(4009, 'Terminal output backpressure limit exceeded')
          return
        }
        sendJson(socket, { type: 'output', data })
      })
      terminal.onExit(({ exitCode, signal }) => {
        finish(session, false)
        sendJson(socket, { type: 'exit', exitCode, signal })
        if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'CLI exited')
      })
      socket.once('close', () => finish(session, true))
      socket.once('error', () => finish(session, true))
    } catch (error) {
      closeWithError(socket, error instanceof Error ? error.message : '无法启动智能体登录终端。', 4003)
    } finally {
      starting.delete(agentId)
    }
  }

  return {
    handleUpgrade: (request, socket, head) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith(ROUTE_PREFIX)) return false
      const agentId = parseAgentId(url.pathname)
      if (!agentId) {
        rejectUpgrade(socket, 404, 'unknown local agent')
        return true
      }
      if (!options.isAuthenticated(request)) {
        rejectUpgrade(socket, 401, 'unauthorized')
        return true
      }
      if (!sameOrigin(request)) {
        rejectUpgrade(socket, 403, 'cross-origin websocket denied')
        return true
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        void startSession(agentId, ws)
      })
      return true
    },
    close: () => {
      for (const session of sessions.values()) {
        if (session.socket.readyState === WebSocket.OPEN) session.socket.close(1001, 'Manager stopping')
        finish(session, true)
      }
      for (const socket of wss.clients) socket.terminate()
      wss.close()
    },
  }
}

export function attachLocalAgentAuthTerminal(
  server: Server,
  studio: LocalAgentAuthTerminalManager,
): () => void {
  const listener = (request: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    studio.handleUpgrade(request, socket, head)
  }
  server.on('upgrade', listener)
  return () => server.off('upgrade', listener)
}
