import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveConfigPath, type AgentHostUiAddress } from './config.ts'

interface Owner { pid: number; instance: string }
type Action = 'status' | 'stop'
export type AgentHostExecutionState = 'needs-config' | 'starting' | 'running' | 'failed' | 'stopped'
interface StatusDetails { ui: AgentHostUiAddress; execution: AgentHostExecutionState }
type ProcessState = 'starting' | 'running' | 'stopping' | 'stopped'
export interface AgentHostProcessStatus extends Partial<StatusDetails> {
  state: ProcessState
  running: boolean
  pid: number | null
  configPath: string
}
const invalidOwner = 'AgentHost 实例信息不匹配，已拒绝操作。请核对配置文件和运行实例。'

function endpoint(input?: string) {
  const resolved = resolveConfigPath(input)
  const configPath = existsSync(resolved) ? realpathSync.native(resolved) : resolved
  const identity = process.platform === 'win32' ? configPath.toLowerCase() : configPath
  const prefix = 'agent-host'
  const name = `${prefix}-${createHash('sha256').update(identity).digest('hex').slice(0, 32)}`
  // Named pipes and abstract sockets are exclusive and disappear on process exit, even after a crash.
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\${name}`
    : process.platform === 'linux' ? `\0${name}` : join(tmpdir(), name)
  return { configPath, file: `${configPath}.pid`, address }
}

function readOwner(file: string): Owner | undefined {
  let text: string
  try { text = readFileSync(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let owner: Partial<Owner> | null
  try { owner = JSON.parse(text) } catch { return undefined }
  if (!owner || typeof owner.pid !== 'number' || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || typeof owner.instance !== 'string' || !owner.instance) return undefined
  return { pid: owner.pid, instance: owner.instance }
}

function message(socket: Socket, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    socket.setEncoding('utf8')
    socket.setTimeout(timeout, () => socket.destroy(new Error('AgentHost 控制请求超时，无法确认实例状态')))
    const onData = (chunk: string) => {
      data += chunk
      if (data.length > 512) { socket.destroy(new Error('无效的 AgentHost 控制消息')); return }
      const end = data.indexOf('\n')
      if (end < 0) return
      socket.off('data', onData)
      socket.setTimeout(0)
      resolve(data.slice(0, end))
    }
    socket.on('data', onData)
    socket.once('error', reject)
    socket.once('close', () => reject(new Error('AgentHost 控制连接中断')))
  })
}

/** Claim the configuration before opening SQLite, starting workers or connecting to a controller. */
export async function registerAgentHostProcess(input?: string) {
  const { file, address } = endpoint(input)
  const owner = { pid: process.pid, instance: randomUUID() }
  let stop: (() => Promise<void>) | undefined
  let onStopped: (() => void) | undefined
  let statusDetails: (() => StatusDetails) | undefined
  let stopping = false
  let released = false
  let closePromise = Promise.resolve()
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    void message(socket, 2000).then(async request => {
      const { action, pid, instance, includeDetails } = JSON.parse(request)
      if (released || pid !== owner.pid || instance !== owner.instance) return socket.end('mismatch\n')
      if (action === 'status') {
        const state = stopping ? 'stopping' : stop ? 'running' : 'starting'
        const status = includeDetails && statusDetails ? JSON.stringify({ state, ...statusDetails() }) : state
        return socket.end(`${status}\n`)
      }
      if (action !== 'stop' || !stop || stopping) return socket.end('busy\n')
      stopping = true
      try {
        await stop()
        const closed = release()
        socket.end('stopped\n', () => {
          socket.destroy()
          void closed.then(() => onStopped?.())
        })
      } catch { stopping = false; socket.end('failed\n') }
    }).catch(() => socket.destroy())
  })
  const clear = () => {
    try { if (readOwner(file)?.instance === owner.instance) rmSync(file, { force: true }) } catch { /* An outdated record is never a kill target. */ }
  }
  function release(closeConnections = false): Promise<void> {
    process.off('exit', clear)
    clear()
    if (!released) {
      released = true
      closePromise = server.listening
        ? new Promise<void>(resolve => server.close(() => resolve()))
        : Promise.resolve()
    }
    if (closeConnections) {
      for (const socket of sockets) socket.destroy()
    }
    return closePromise
  }
  mkdirSync(dirname(file), { recursive: true })
  await new Promise<void>((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE'
      ? new Error('该配置已有运行中的 AgentHost 实例') : error)
    server.once('error', failed)
    server.listen(address, () => { server.off('error', failed); resolve() })
  })
  const temporary = `${file}.${owner.instance}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
    renameSync(temporary, file)
    process.once('exit', clear)
  } catch (error) {
    server.close()
    rmSync(temporary, { force: true })
    throw error
  }
  return {
    ready(handler: () => Promise<void>, afterStop?: () => void, details?: () => StatusDetails) {
      stop = handler
      onStopped = afterStop
      statusDetails = details
    },
    release,
  }
}

async function requestAt(configPath: string, action: Action): Promise<AgentHostProcessStatus> {
  const { file, address } = endpoint(configPath)
  const owner = readOwner(file)
  const offline = { state: 'stopped' as const, running: false, pid: null, configPath }
  if (!owner) return offline
  const socket = createConnection(address)
  try {
    const response = message(socket, action === 'stop' ? 30_000 : 2000)
    // While starting, the current process may reply with its state before details are ready.
    socket.write(`${JSON.stringify({ action, ...owner, includeDetails: action === 'status' })}\n`)
    const reply = await response
    const { state, ui, execution }: { state: string } & Partial<StatusDetails> = reply.startsWith('{')
      ? JSON.parse(reply) : { state: reply }
    if (action === 'stop' && state === 'stopped') return { ...offline, pid: owner.pid }
    if (action === 'status' && (state === 'running' || state === 'starting' || state === 'stopping')) {
      return { state, running: state === 'running', pid: owner.pid, configPath, ...(ui && { ui, execution }) }
    }
    if (state === 'failed' || state === 'busy') throw new Error('AgentHost 无法完成停止，请检查当前状态后重试')
    throw new Error(invalidOwner)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ECONNREFUSED') return offline
    throw error
  } finally { socket.destroy() }
}

async function request(input: string | undefined, action: Action): Promise<AgentHostProcessStatus> {
  return requestAt(resolveConfigPath(input), action)
}

export const agentHostStatus = (configPath?: string) => request(configPath, 'status')
export async function stopAgentHost(configPath?: string): Promise<boolean> {
  return (await request(configPath, 'stop')).pid !== null
}
