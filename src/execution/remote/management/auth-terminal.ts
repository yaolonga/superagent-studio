import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import type { IPty } from 'node-pty'
import type { LocalProviderCatalog } from '../../providers/registry.ts'
import {
  AGENT_AUTH_TERMINAL_VERSION,
  type AgentAuthTerminalCapability,
  type AgentAuthTerminalEvent,
} from '../../contracts/agent-auth-terminal.ts'

const SESSION_TTL_MS = 20 * 60 * 1000
const MAX_SESSIONS = 2
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const MAX_INPUT_BYTES = 8 * 1024
const MAX_INPUT_BYTES_PER_SECOND = 32 * 1024

interface PtyLike {
  onData(handler: (data: string) => void): { dispose(): void }
  onExit(handler: (event: { exitCode: number; signal: number }) => void): { dispose(): void }
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

type PtySpawn = typeof import('node-pty')['spawn']

interface Session {
  id: string
  providerId: string
  pty: PtyLike
  timer: ReturnType<typeof setTimeout>
  outputBytes: number
  inputWindowAt: number
  inputWindowBytes: number
  ended: boolean
  disposeData: () => void
  disposeExit: () => void
  emit(event: AgentAuthTerminalEvent): void
}

export interface AgentAuthTerminalOptions {
  spawnPty?: PtySpawn
  platform?: NodeJS.Platform
  environment?: NodeJS.ProcessEnv
  home?: string
}

/** Hosts only provider-declared login commands and scopes each live PTY to its Hub registration. */
export class AgentAuthTerminalManager {
  private readonly sessions = new Map<string, Session>()
  private readonly ptySpawn?: PtySpawn
  private readonly platform: NodeJS.Platform
  private readonly environment: NodeJS.ProcessEnv
  private readonly home: string

  constructor(private readonly catalog: LocalProviderCatalog, options: AgentAuthTerminalOptions = {}) {
    this.ptySpawn = options.spawnPty
    this.platform = options.platform ?? process.platform
    this.environment = options.environment ?? process.env
    this.home = options.home ?? this.environment.HOME ?? this.environment.USERPROFILE ?? homedir()
  }

  capability(runtime: ReadonlyArray<{ providerId: string; binaryPath?: string; probe: { state: string } }>, secureTransport: boolean): AgentAuthTerminalCapability | undefined {
    if (!secureTransport) return undefined
    const installed = new Set(runtime.filter(item => item.probe.state === 'available' && item.binaryPath).map(item => item.providerId))
    const providers = this.catalog.list().flatMap(provider => {
      const auth = provider.authenticationTerminal
      return auth && installed.has(provider.id)
        ? [{ providerId: provider.id, credentialCompatibility: auth.credentialCompatibility }]
        : []
    })
    return providers.length ? { version: AGENT_AUTH_TERMINAL_VERSION, providers } : undefined
  }

  async start(sessionId: string, providerId: string, binary: string, emit: Session['emit']): Promise<{ instructions: string }> {
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error('Invalid authentication session id')
    if (this.sessions.has(sessionId)) throw new Error('Authentication session already exists')
    if (this.sessions.size >= MAX_SESSIONS) throw new Error('Too many active authentication sessions')
    if ([...this.sessions.values()].some(session => session.providerId === providerId)) {
      throw new Error('This agent already has an active authentication session')
    }
    const provider = this.catalog.get(providerId)
    const auth = provider?.authenticationTerminal
    if (!provider || !auth || !isAbsolute(binary)) throw new Error('Agent does not support Manager authentication')
    const launch = auth.createLaunch(this.environment)
    if (!Array.isArray(launch.args) || launch.args.length > 32
      || launch.args.some(arg => typeof arg !== 'string' || arg.length > 2048 || arg.includes('\0'))
      || typeof launch.instructions !== 'string' || launch.instructions.length > 2000) {
      throw new Error('Agent authentication adapter returned an invalid launch specification')
    }
    const env = this.cleanEnvironment(launch.configHome)
    const command = this.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binary)
      ? this.environment.ComSpec || this.environment.COMSPEC || 'cmd.exe' : binary
    const args = command === binary ? [...launch.args] : ['/d', '/s', '/c', [binary, ...launch.args].map(quoteCmdArg).join(' ')]
    const spawn = this.ptySpawn ?? (await import('node-pty')).spawn
    const pty = spawn(command, args, {
      name: 'xterm-256color', cols: 100, rows: 30, cwd: this.home, env,
      ...(this.platform === 'win32' ? { useConpty: true } : {}),
    }) as unknown as PtyLike
    const session: Session = {
      id: sessionId, providerId, pty, emit, outputBytes: 0, inputWindowAt: Date.now(), inputWindowBytes: 0,
      ended: false, timer: setTimeout(() => this.finish(session, true, 'Authentication terminal expired'), SESSION_TTL_MS),
      disposeData: () => {}, disposeExit: () => {},
    }
    session.timer.unref?.()
    const dataSubscription = pty.onData(data => {
      if (session.ended) return
      session.outputBytes += Buffer.byteLength(data)
      if (session.outputBytes > MAX_OUTPUT_BYTES) {
        this.finish(session, true, 'Authentication terminal output limit exceeded')
        return
      }
      emit({ type: 'output', data })
    })
    const exitSubscription = pty.onExit(event => {
      if (session.ended) return
      this.finish(session, false)
      emit({ type: 'exit', exitCode: event.exitCode, signal: event.signal })
    })
    session.disposeData = () => dataSubscription.dispose()
    session.disposeExit = () => exitSubscription.dispose()
    this.sessions.set(sessionId, session)
    return { instructions: launch.instructions }
  }

  input(sessionId: string, data: string): void {
    const session = this.require(sessionId)
    const bytes = Buffer.byteLength(data)
    const now = Date.now()
    if (now - session.inputWindowAt >= 1000) {
      session.inputWindowAt = now
      session.inputWindowBytes = 0
    }
    session.inputWindowBytes += bytes
    if (bytes > MAX_INPUT_BYTES || session.inputWindowBytes > MAX_INPUT_BYTES_PER_SECOND) {
      throw new Error('Authentication terminal input rate exceeded')
    }
    session.pty.write(data)
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const session = this.require(sessionId)
    if (!Number.isInteger(cols) || !Number.isInteger(rows)) throw new Error('Invalid terminal size')
    session.pty.resize(Math.max(2, Math.min(300, cols)), Math.max(1, Math.min(120, rows)))
  }

  close(sessionId: string, reason = 'Authentication terminal closed'): void {
    const session = this.sessions.get(sessionId)
    if (session) this.finish(session, true, reason)
  }

  closeAll(reason = 'AgentHost disconnected'): void {
    for (const session of this.sessions.values()) this.finish(session, true, reason)
  }

  get activeCount(): number { return this.sessions.size }

  private require(sessionId: string): Session {
    const session = this.sessions.get(sessionId)
    if (!session || session.ended) throw new Error('Authentication session is no longer active')
    return session
  }

  private finish(session: Session, kill: boolean, reason?: string): void {
    if (session.ended) return
    session.ended = true
    clearTimeout(session.timer)
    session.disposeData()
    session.disposeExit()
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id)
    if (reason) session.emit({ type: 'error', message: reason })
    if (!kill) return
    try { session.pty.write('\u0003') } catch { /* process already ended */ }
    const forcedStop = setTimeout(() => {
      try { session.pty.kill() } catch { /* process already ended */ }
    }, 1000)
    forcedStop.unref?.()
  }

  private cleanEnvironment(configHome?: { from: string; to: string }): Record<string, string> {
    const allowed = new Set([
      'PATH', 'HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'SystemRoot', 'WINDIR', 'APPDATA',
      'LOCALAPPDATA', 'TERM', 'LANG', 'SHELL', 'WSLENV', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
      'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    ])
    const env: Record<string, string> = { TERM: 'xterm-256color', LANG: 'C.UTF-8', HOME: this.home }
    for (const key of allowed) {
      const value = this.environment[key]
      if (value && !value.includes('\0')) env[key] = value
    }
    if (configHome) {
      const value = this.environment[configHome.from]?.trim()
      if (value) {
        if (!isAbsolute(value) || value.includes('\0')) throw new Error('Agent CLI configuration home is invalid')
        env[configHome.to] = value
      }
    }
    return env
  }
}

function quoteCmdArg(value: string): string {
  if (!value) return '""'
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1').replace(/%/g, '^%')}"`
}
