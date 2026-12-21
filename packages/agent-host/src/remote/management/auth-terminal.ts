import { spawn as spawnChild, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Writable } from 'node:stream'
import type { LocalProviderCatalog } from '../../providers/registry.ts'
import {
  AGENT_AUTH_TERMINAL_VERSION,
  type AgentAuthTerminalCapability,
  type AgentAuthTerminalEvent,
} from '@superagent-studio/contracts/agent-auth-terminal'

const SESSION_TTL_MS = 20 * 60 * 1000
const MAX_SESSIONS = 2
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const MAX_INPUT_BYTES = 8 * 1024
const MAX_INPUT_BYTES_PER_SECOND = 32 * 1024

interface PtyLike {
  onData(handler: (data: string) => void): { dispose(): void }
  onExit(handler: (event: { exitCode: number; signal?: number }) => void): { dispose(): void }
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

// Expose the injected terminal contract without requiring optional node-pty types.
type PtySpawn = (file: string, args: string[], options: {
  name: string; cols: number; rows: number; cwd: string
  env: Record<string, string>; useConpty?: boolean
}) => PtyLike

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
    const pty = await this.spawnTerminal(command, args, env)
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
      emit({ type: 'exit', exitCode: event.exitCode, signal: event.signal ?? 0 })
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

  private async spawnTerminal(command: string, args: string[], env: Record<string, string>): Promise<PtyLike> {
    if (this.ptySpawn) {
      return this.ptySpawn(command, args, {
        name: 'xterm-256color', cols: 100, rows: 30, cwd: this.home, env,
        ...(this.platform === 'win32' ? { useConpty: true } : {}),
      }) as unknown as PtyLike
    }
    try {
      const mod = await import('node-pty')
      return mod.spawn(command, args, {
        name: 'xterm-256color', cols: 100, rows: 30, cwd: this.home, env,
        ...(this.platform === 'win32' ? { useConpty: true } : {}),
      }) as unknown as PtyLike
    } catch {
      // Standalone AgentHost bundles do not ship native node-pty binaries; fall back to Python PTY on POSIX or piped stdio.
      if (this.platform !== 'win32') {
        const python3 = findPython3(env)
        if (python3) {
          return spawnPythonPosixPty(python3, command, args, { cols: 100, rows: 30, cwd: this.home, env })
        }
      }
      return spawnPipedFallback(command, args, { cwd: this.home, env })
    }
  }
}

const PYTHON_PTY_BRIDGE = `
import fcntl, os, pty, select, signal, struct, sys, termios

cols, rows = int(sys.argv[1]), int(sys.argv[2])
cmd = sys.argv[3:]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
pid = os.fork()
if pid == 0:
    os.close(master)
    os.setsid()
    try:
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    except OSError:
        pass
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.dup2(slave, 2)
    for fd in range(3, 64):
        try:
            os.close(fd)
        except OSError:
            pass
    try:
        os.execvpe(cmd[0], cmd, os.environ)
    except OSError as exc:
        os.write(2, (str(exc) + '\\n').encode('utf-8', 'replace'))
        os._exit(127)
os.close(slave)

def terminate(_sig, _frame):
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass

signal.signal(signal.SIGTERM, terminate)
signal.signal(signal.SIGINT, terminate)

def write_all(fd, data):
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        view = view[n:]

watch = [master, 0, 3]
ctrl_buf = b''
while master in watch:
    try:
        readable, _, _ = select.select(watch, [], [], 0.2)
    except InterruptedError:
        continue
    if master in readable:
        try:
            data = os.read(master, 4096)
        except OSError:
            data = b''
        if not data:
            watch.remove(master)
        else:
            try:
                write_all(1, data)
            except OSError:
                break
    if 0 in readable:
        try:
            data = os.read(0, 4096)
        except OSError:
            data = b''
        if not data:
            watch.remove(0)
        else:
            try:
                write_all(master, data)
            except OSError:
                break
    if 3 in readable:
        try:
            data = os.read(3, 1024)
        except OSError:
            data = b''
        if not data:
            watch.remove(3)
        else:
            ctrl_buf += data
            while b'\\n' in ctrl_buf:
                line, ctrl_buf = ctrl_buf.split(b'\\n', 1)
                parts = line.decode('ascii', 'ignore').strip().split(',')
                if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                    c, r = int(parts[0]), int(parts[1])
                    try:
                        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
                        os.killpg(pid, signal.SIGWINCH)
                    except OSError:
                        pass

try:
    os.close(master)
except OSError:
    pass
_, status = os.waitpid(pid, 0)
if os.WIFEXITED(status):
    sys.exit(os.WEXITSTATUS(status))
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(1)
`.trim()

function isExecutablePosix(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findPython3(env: Record<string, string>): string | undefined {
  const candidates = [
    ...(env.PATH ? env.PATH.split(':').filter(Boolean).map(dir => join(dir, 'python3')) : []),
    '/usr/bin/python3',
    '/usr/local/bin/python3',
  ]
  for (const candidate of candidates) {
    if (isExecutablePosix(candidate)) return candidate
  }
  return undefined
}

function wrapChildAsPty(child: ChildProcess, control?: Writable): PtyLike {
  const dataHandlers = new Set<(data: string) => void>()
  const exitHandlers = new Set<(event: { exitCode: number; signal: number }) => void>()
  let exited = false
  const emitData = (chunk: string) => {
    for (const handler of dataHandlers) handler(chunk)
  }
  const emitExit = (exitCode: number, signal = 0) => {
    if (exited) return
    exited = true
    for (const handler of exitHandlers) handler({ exitCode, signal })
  }
  child.stdout?.setEncoding('utf8').on('data', emitData)
  child.stderr?.setEncoding('utf8').on('data', emitData)
  child.once('error', error => {
    emitData(`\r\n[auth-terminal] ${error.message}\r\n`)
    emitExit(1, 0)
  })
  child.once('close', code => {
    emitExit(code ?? 1, 0)
  })
  return {
    onData(handler) {
      dataHandlers.add(handler)
      return { dispose() { dataHandlers.delete(handler) } }
    },
    onExit(handler) {
      exitHandlers.add(handler)
      return { dispose() { exitHandlers.delete(handler) } }
    },
    write(data) {
      if (!exited && child.stdin && !child.stdin.destroyed) {
        try { child.stdin.write(data) } catch { /* ignore broken pipe */ }
      }
    },
    resize(cols, rows) {
      if (!exited && control && !control.destroyed) {
        try { control.write(`${cols},${rows}\n`) } catch { /* ignore */ }
      }
    },
    kill() {
      if (exited) return
      try { child.stdin?.end() } catch { /* ignore */ }
      try { control?.end() } catch { /* ignore */ }
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      const force = setTimeout(() => {
        if (!exited) {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }
      }, 1500)
      force.unref?.()
    },
  }
}

export function spawnPythonPosixPty(
  python3: string,
  command: string,
  args: readonly string[],
  options: { cols: number; rows: number; cwd: string; env: Record<string, string> },
): PtyLike {
  const child = spawnChild(python3, ['-u', '-c', PYTHON_PTY_BRIDGE, String(options.cols), String(options.rows), command, ...args], {
    cwd: options.cwd,
    env: { ...options.env, PYTHONUNBUFFERED: '1' },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  })
  return wrapChildAsPty(child, child.stdio[3] as Writable | undefined)
}

export function spawnPipedFallback(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string> },
): PtyLike {
  const child = spawnChild(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  return wrapChildAsPty(child)
}

function quoteCmdArg(value: string): string {
  if (!value) return '""'
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1').replace(/%/g, '^%')}"`
}
