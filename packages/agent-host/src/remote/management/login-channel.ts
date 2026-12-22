import { randomUUID } from 'node:crypto'
import { splitAgentAuthTerminalOutput, type AgentAuthTerminalEvent } from '@superagent-studio/contracts/agent-auth-terminal'
import type { ManagementCommand } from '@superagent-studio/contracts/management-preview'
import type { RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import { defaultLocalProviderCatalog } from '../../providers/registry.ts'
import type { ProviderRuntimeStatus } from '../../providers/shared/discovery.ts'
import { AgentAuthTerminalManager } from './auth-terminal.ts'
import { ProviderOperationError } from './provider-operations.ts'

interface LoginSource {
  status(id: string): ProviderRuntimeStatus | undefined
}
interface Login {
  id: string
  providerId: string
  events: AgentAuthTerminalEvent[]
  bytes: number
  ended: boolean
  wake?: () => void
  idle?: NodeJS.Timeout
}

/** PTYs are shared for concurrency limits, but their handles and output queues never cross a connection. */
export function createLoginChannel(manager = new AgentAuthTerminalManager(defaultLocalProviderCatalog)) {
  const active = new Set<string>()
  function bind(transport: RemoteTransport, source: LoginSource, current: () => boolean) {
    const sessions = new Map<string, Login>()
    let closed = false
    function close(login: Login) {
      if (!sessions.delete(login.id)) return
      clearTimeout(login.idle)
      active.delete(login.providerId)
      login.wake?.()
      manager.close(login.id)
      login.events.length = 0
    }
    transport.onClose(() => {
      closed = true
      for (const login of sessions.values()) close(login)
    })
    function touch(login: Login) {
      clearTimeout(login.idle)
      login.idle = setTimeout(() => close(login), 45_000)
      login.idle.unref()
    }
    function queue(login: Login, event: AgentAuthTerminalEvent) {
      if (!sessions.has(login.id) || login.ended) return
      if (event.type !== 'output') login.ended = true
      const events = event.type === 'output'
        ? splitAgentAuthTerminalOutput(event.data).map(data => ({ type: 'output' as const, data })) : [event]
      for (const item of events) {
        login.bytes += Buffer.byteLength(JSON.stringify(item)) + 1
        if (login.bytes > 256 * 1024) { close(login); return }
        login.events.push(item)
      }
      login.wake?.()
    }
    async function poll(login: Login, signal: AbortSignal) {
      if (login.wake) throw new ProviderOperationError('登录终端已有读取请求。')
      if (!login.events.length) {
        await new Promise<void>(resolve => {
          const wake = () => {
            signal.removeEventListener('abort', wake)
            clearTimeout(timeout)
            login.wake = undefined
            resolve()
          }
          const timeout = setTimeout(wake, 15_000)
          login.wake = wake
          signal.addEventListener('abort', wake, { once: true })
        })
      }
      if (signal.aborted || !current() || !sessions.has(login.id)) {
        close(login)
        throw new ProviderOperationError('登录终端已断开。')
      }
      let size = 0, count = 0
      for (const event of login.events) {
        const bytes = Buffer.byteLength(JSON.stringify(event)) + 1
        if (size + bytes > 40 * 1024) break
        size += bytes
        count++
      }
      login.bytes -= size
      const events = login.events.splice(0, count)
      if (login.ended && !login.events.length) close(login)
      return { events }
    }
    return async (command: ManagementCommand, signal: AbortSignal) => {
      if (!('providerId' in command) || closed || !current()) throw new ProviderOperationError('登录连接不可用。')
      const { providerId } = command
      if (command.action === 'auth.open') {
        const runtime = source.status(providerId)
        if (!runtime?.binaryPath || runtime.state !== 'available' || !defaultLocalProviderCatalog.get(providerId)?.authenticationTerminal) {
          throw new ProviderOperationError('该智能体不可用或不支持 CLI 登录。')
        }
        if (active.has(providerId) || active.size >= 2) throw new ProviderOperationError('登录终端已占用，请先关闭已有登录。')
        const login: Login = { id: randomUUID(), providerId, bytes: 0, ended: false, events: [] }
        active.add(providerId)
        sessions.set(login.id, login)
        try {
          const { instructions } = await manager.start(login.id, providerId, runtime.binaryPath, event => queue(login, event))
          if (closed || !current() || signal.aborted || !sessions.has(login.id)) throw new Error()
          touch(login)
          return { sessionId: login.id, instructions }
        } catch {
          close(login)
          manager.close(login.id)
          throw new ProviderOperationError('无法启动登录终端，请检查节点上的 CLI 和终端支持。')
        }
      }
      if (command.action !== 'auth.poll' && command.action !== 'auth.close' && command.action !== 'auth.input' && command.action !== 'auth.resize') {
        throw new ProviderOperationError('不支持此登录操作。')
      }
      const login = sessions.get(command.body.sessionId)
      if (!login || login.providerId !== providerId) {
        if (command.action === 'auth.close') return { ok: true }
        throw new ProviderOperationError('登录会话已结束，请重新登录。')
      }
      touch(login)
      if (command.action === 'auth.poll') return poll(login, signal)
      if (command.action === 'auth.close') close(login)
      if (command.action === 'auth.input') manager.input(login.id, command.body.data)
      if (command.action === 'auth.resize') manager.resize(login.id, command.body.cols, command.body.rows)
      return { ok: true }
    }
  }
  return { bind, active: (command: ManagementCommand) => 'providerId' in command && active.has(command.providerId) }
}
