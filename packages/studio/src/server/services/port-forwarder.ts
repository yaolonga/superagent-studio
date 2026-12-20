import { type Server, type Socket, createConnection, createServer, isIP } from 'node:net'

const DEFAULT_START_PORT = 19830
const DEFAULT_END_PORT = 19840
const MAX_FORWARD_PORTS = 128

export interface PortForwardConfig {
  listenHost: string
  targetHost: string
  startPort: number
  endPort: number
}

export interface PortForwardFailure {
  port: number
  error: Error
}

export interface PortForwarder {
  readonly config: PortForwardConfig
  readonly ports: readonly number[]
  readonly activePorts: readonly number[]
  readonly failures: readonly PortForwardFailure[]
  start(): Promise<void>
  close(): Promise<void>
}

export interface PortForwardConfigOptions {
  env?: NodeJS.ProcessEnv
  listenHost?: string
  targetHost?: string
  startPort?: number
  endPort?: number
}

function isFalse(value: string | undefined): boolean {
  return value !== undefined && /^(0|false|no|off)$/i.test(value.trim())
}

function isTrue(value: string | undefined): boolean {
  return value !== undefined && /^(1|true|yes|on)$/i.test(value.trim())
}

function parseEnabled(value: string | undefined): boolean {
  if (value === undefined || value.trim() === '' || isFalse(value)) return false
  if (isTrue(value)) return true
  throw new Error('SUPERAGENT_MANAGER_PORT_FORWARD 必须是 1/true 或 0/false')
}

function validatePort(port: number, name: string): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`${name} 必须是 1024 到 65535 之间的整数`)
  }
  return port
}

function parsePort(value: string | undefined, fallback: number, name: string): number {
  const port = value === undefined || value.trim() === '' ? fallback : Number(value)
  return validatePort(port, name)
}

function parseHost(value: string | undefined, fallback: string | undefined, name: string): string {
  const host = value?.trim() || fallback
  if (!host || isIP(host) === 0 || host.includes('/') || host.includes('\\')) {
    throw new Error(`${name} 必须显式设置为 IPv4 或 IPv6 地址`)
  }
  return host
}

function isLoopbackHost(host: string): boolean {
  if (isIP(host) === 4) return Number(host.split('.')[0]) === 127
  const normalized = host.toLowerCase()
  return (
    normalized === '::1' ||
    normalized === '0:0:0:0:0:0:0:1' ||
    normalized.startsWith('::ffff:127.') ||
    normalized.startsWith('0:0:0:0:0:ffff:7f')
  )
}

function isUnspecifiedHost(host: string): boolean {
  const normalized = host.toLowerCase()
  return normalized === '0.0.0.0' || normalized === '::' || normalized === '0:0:0:0:0:0:0:0'
}

function validateConfig(config: PortForwardConfig): PortForwardConfig {
  const listenHost = parseHost(config.listenHost, undefined, 'SUPERAGENT_MANAGER_PORT_FORWARD_HOST')
  const targetHost = parseHost(config.targetHost, undefined, 'SUPERAGENT_MANAGER_PORT_FORWARD_TARGET_HOST')
  const startPort = validatePort(config.startPort, 'SUPERAGENT_MANAGER_PORT_FORWARD_START')
  const endPort = validatePort(config.endPort, 'SUPERAGENT_MANAGER_PORT_FORWARD_END')
  if (isUnspecifiedHost(listenHost)) {
    throw new Error('转发监听地址必须是具体网卡 IP，不能使用 0.0.0.0 或 ::')
  }
  if (isUnspecifiedHost(targetHost)) {
    throw new Error('转发目标地址必须是具体 IP，不能使用 0.0.0.0 或 ::')
  }
  if (listenHost === targetHost) {
    throw new Error('转发监听地址不能与目标地址相同，否则会连接回转发器自身')
  }
  if (startPort > endPort) throw new Error('端口转发起始端口不能大于结束端口')
  if (endPort - startPort + 1 > MAX_FORWARD_PORTS) {
    throw new Error(`端口转发范围不能超过 ${MAX_FORWARD_PORTS} 个端口`)
  }
  return { listenHost, targetHost, startPort, endPort }
}

/**
 * Reads the opt-in WSL/Windows forwarding configuration.
 *
 * Forwarding is disabled by default on every platform. Enabling it requires an
 * explicit listen address because the default target (127.0.0.1) must not be
 * rebound on the same address and port, which would create a proxy loop.
 */
export function readPortForwardConfig(options: PortForwardConfigOptions = {}): PortForwardConfig | null {
  const env = options.env ?? process.env
  if (!parseEnabled(env.SUPERAGENT_MANAGER_PORT_FORWARD)) return null

  const listenHost = parseHost(
    options.listenHost ?? env.SUPERAGENT_MANAGER_PORT_FORWARD_HOST,
    undefined,
    'SUPERAGENT_MANAGER_PORT_FORWARD_HOST',
  )
  if (isLoopbackHost(listenHost)) {
    throw new Error('SUPERAGENT_MANAGER_PORT_FORWARD_HOST 必须是非 loopback 网卡地址')
  }
  return validateConfig({
    listenHost,
    targetHost: parseHost(
      options.targetHost ?? env.SUPERAGENT_MANAGER_PORT_FORWARD_TARGET_HOST,
      '127.0.0.1',
      'SUPERAGENT_MANAGER_PORT_FORWARD_TARGET_HOST',
    ),
    startPort:
      options.startPort ??
      parsePort(
        env.SUPERAGENT_MANAGER_PORT_FORWARD_START,
        DEFAULT_START_PORT,
        'SUPERAGENT_MANAGER_PORT_FORWARD_START',
      ),
    endPort:
      options.endPort ??
      parsePort(
        env.SUPERAGENT_MANAGER_PORT_FORWARD_END,
        DEFAULT_END_PORT,
        'SUPERAGENT_MANAGER_PORT_FORWARD_END',
      ),
  })
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      server.off('error', onError)
      server.off('listening', onListening)
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const onListening = () => {
      cleanup()
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    try {
      server.listen(port, host)
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve()
      return
    }
    server.close((error) => (error ? reject(error) : resolve()))
  })
}

function createForwardServer(targetHost: string, port: number, sockets: Set<Socket>): Server {
  const track = (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }
  return createServer((client) => {
    track(client)
    const upstream = createConnection({ host: targetHost, port })
    track(upstream)
    const destroyPeer = (peer: Socket) => {
      if (!peer.destroyed) peer.destroy()
    }
    client.once('error', () => destroyPeer(upstream))
    upstream.once('error', () => destroyPeer(client))
    client.pipe(upstream).pipe(client)
  })
}

export function createPortForwarder(input: PortForwardConfig): PortForwarder {
  const config = validateConfig(input)
  const ports = Array.from(
    { length: config.endPort - config.startPort + 1 },
    (_, index) => config.startPort + index,
  )
  const sockets = new Set<Socket>()
  const servers = new Map(ports.map((port) => [port, createForwardServer(config.targetHost, port, sockets)]))
  const active = new Set<number>()
  const failures: PortForwardFailure[] = []
  let starting: Promise<void> | null = null
  let closing: Promise<void> | null = null

  return {
    config,
    ports,
    get activePorts() {
      return [...active].sort((left, right) => left - right)
    },
    get failures() {
      return failures.map((failure) => ({ ...failure }))
    },
    async start() {
      if (starting) return starting
      if (closing) await closing
      if (active.size === ports.length) return

      failures.length = 0
      const pending = (async () => {
        for (const port of ports) {
          if (active.has(port)) continue
          const server = servers.get(port)
          if (!server) continue
          try {
            await listen(server, port, config.listenHost)
            active.add(port)
          } catch (error) {
            failures.push({ port, error: error instanceof Error ? error : new Error(String(error)) })
          }
        }
      })()
      starting = pending
      try {
        await pending
      } finally {
        if (starting === pending) starting = null
      }
    },
    async close() {
      if (closing) return closing
      const pending = (async () => {
        const currentStart = starting
        if (currentStart) await currentStart.catch(() => undefined)
        for (const socket of sockets) socket.destroy()
        await Promise.all(
          [...active].map(async (port) => {
            const server = servers.get(port)
            if (server) {
              await closeServer(server).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ERR_SERVER_NOT_RUNNING') throw error
              })
            }
          }),
        )
        active.clear()
      })()
      closing = pending
      try {
        await pending
      } finally {
        if (closing === pending) closing = null
      }
    },
  }
}

export const portForwardDefaults = {
  startPort: DEFAULT_START_PORT,
  endPort: DEFAULT_END_PORT,
  maxPorts: MAX_FORWARD_PORTS,
}
