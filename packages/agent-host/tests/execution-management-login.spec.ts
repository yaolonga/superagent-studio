import { resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import { defaultLocalProviderCatalog } from '../src/providers/registry.ts'
import { AgentAuthTerminalManager } from '../src/remote/management/auth-terminal.ts'
import { createLoginChannel } from '../src/remote/management/login-channel.ts'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function mockPty() {
  let data: ((value: string) => void) | undefined
  let exit: ((event: { exitCode: number }) => void) | undefined
  return {
    onData(handler: NonNullable<typeof data>) { data = handler; return { dispose() { data = undefined } } },
    onExit(handler: NonNullable<typeof exit>) { exit = handler; return { dispose() { exit = undefined } } },
    output(value: string) { data?.(value) },
    exit(exitCode: number) { exit?.({ exitCode }) },
    write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
  }
}

const open = { action: 'auth.open', providerId: 'codebuddy' } as const
function fixture() {
  const terminals: ReturnType<typeof mockPty>[] = []
  const manager = new AgentAuthTerminalManager(defaultLocalProviderCatalog, {
    home: resolve('fixture'), environment: {},
    spawnPty() {
      const pty = mockPty()
      terminals.push(pty)
      return pty
    },
  })
  const channel = createLoginChannel(manager)
  const source = {
    status: (id: string) => ({ state: 'available' as const, checkedAt: 'now', source: 'system-path' as const,
      authentication: 'unknown' as const, binaryPath: resolve('fixture', id) }),
  }
  function connect() {
    const listeners = new Set<() => void>()
    const transport: RemoteTransport = {
      send() {}, onMessage: () => () => {},
      onClose(handler) { listeners.add(handler); return () => listeners.delete(handler) },
      close() { for (const listener of listeners) listener() },
    }
    const current = vi.fn(() => true)
    const login = channel.bind(transport, source, current)
    const call = (command: Parameters<typeof login>[0], signal = new AbortController().signal) => login(command, signal)
    async function start(providerId: string = open.providerId) {
      const reply = await call({ action: 'auth.open', providerId })
      if (!('sessionId' in reply) || !reply.sessionId) throw new Error('No login handle')
      const body = { sessionId: reply.sessionId }
      return { ...reply, providerId, body, pty: terminals.at(-1)!,
        poll: (signal?: AbortSignal) => call({ action: 'auth.poll', providerId, body }, signal),
        close: () => call({ action: 'auth.close', providerId, body }),
      }
    }
    return { start, call, disconnect: transport.close, current }
  }
  return { connect, channel, manager, terminals }
}

it('forwards input and size, wakes a single waiting poll and drains output before the CLI exit', async () => {
  const { connect, channel, manager } = fixture()
  const { start, call } = connect()
  const { providerId, body, pty, poll, close, instructions } = await start()
  expect(instructions).toContain('/login')
  const waiting = poll()
  await expect(poll()).rejects.toThrow('已有读取请求')
  await call({ action: 'auth.input', providerId, body: { ...body, data: '/login\r' } })
  await call({ action: 'auth.resize', providerId, body: { ...body, cols: 110, rows: 34 } })
  expect(pty.write).toHaveBeenCalledWith('/login\r')
  expect(pty.resize).toHaveBeenCalledWith(110, 34)
  pty.output('登录提示')
  await expect(waiting).resolves.toEqual({ events: [{ type: 'output', data: '登录提示' }] })
  pty.output('已登录')
  pty.exit(0)
  await expect(poll()).resolves.toEqual({ events: [{ type: 'output', data: '已登录' }, { type: 'exit', exitCode: 0, signal: 0 }] })
  await expect(poll()).rejects.toThrow('登录会话已结束')
  await expect(close()).resolves.toEqual({ ok: true })
  expect(channel.active(open)).toBe(false)
  expect(manager.activeCount).toBe(0)
  expect(pty.kill).not.toHaveBeenCalled()
})

it('keeps handles private to the originating connection and provider, including on disconnect and reconnect', async () => {
  const { connect, manager } = fixture()
  const first = connect(), other = connect()
  const { providerId, body, pty, poll } = await first.start()
  await expect(other.start()).rejects.toThrow('占用')
  const independent = await other.start('codex')
  await expect(other.call({ action: 'auth.poll', providerId, body })).rejects.toThrow('登录会话已结束')
  await expect(first.call({ action: 'auth.poll', providerId: 'codex', body })).rejects.toThrow('登录会话已结束')
  await expect(other.call({ action: 'auth.input', providerId, body: { ...body, data: 'other' } })).rejects.toThrow('登录会话已结束')
  await other.call({ action: 'auth.close', providerId, body })
  expect(pty.write).not.toHaveBeenCalled()
  expect(manager.activeCount).toBe(2)
  const waiting = poll()
  first.disconnect()
  await expect(waiting).rejects.toThrow('断开')
  await expect(first.start()).rejects.toThrow('连接不可用')
  await vi.advanceTimersByTimeAsync(1000)
  expect(pty.kill).toHaveBeenCalledOnce()
  expect(independent.pty.kill).not.toHaveBeenCalled()
  const replacement = await other.start()
  expect(replacement.body.sessionId).not.toBe(body.sessionId)
  pty.output('stale')
  replacement.pty.output('new')
  await expect(replacement.poll()).resolves.toEqual({ events: [{ type: 'output', data: 'new' }] })
  other.disconnect()
  expect(manager.activeCount).toBe(0)
})

it.each(['cancel', 'close', 'replaced'] as const)('releases a waiting login on %s and stops the PTY exactly once', async reason => {
  const { connect, channel, manager } = fixture()
  const connection = connect()
  const { pty, poll, close } = await connection.start()
  const controller = new AbortController()
  const waiting = expect(poll(controller.signal)).rejects.toThrow('断开')
  if (reason === 'cancel') controller.abort()
  if (reason === 'close') await close()
  if (reason === 'replaced') { connection.current.mockReturnValue(false); pty.output('late') }
  await waiting
  connection.disconnect()
  expect(manager.activeCount).toBe(0)
  expect(channel.active(open)).toBe(false)
  await vi.advanceTimersByTimeAsync(1000)
  expect(pty.kill).toHaveBeenCalledOnce()
})

it('does not orphan a terminal if the connection drops while the manager is opening it', async () => {
  const { connect, manager, channel, terminals } = fixture()
  const connection = connect()
  const opening = connection.start()
  connection.disconnect()
  await expect(opening).rejects.toThrow('无法启动登录终端')
  await vi.advanceTimersByTimeAsync(1000)
  expect(manager.activeCount).toBe(0)
  expect(channel.active(open)).toBe(false)
  expect(terminals[0]?.kill).toHaveBeenCalledOnce()
})

it('returns a heartbeat when there is no output and reaps an abandoned terminal', async () => {
  const { connect, channel, manager } = fixture()
  const { pty, poll } = await connect().start()
  const waiting = poll()
  await vi.advanceTimersByTimeAsync(15_000)
  await expect(waiting).resolves.toEqual({ events: [] })
  expect(channel.active(open)).toBe(true)
  await vi.advanceTimersByTimeAsync(46_000)
  expect(manager.activeCount).toBe(0)
  expect(channel.active(open)).toBe(false)
  expect(pty.kill).toHaveBeenCalledOnce()
})

it('drains large UTF-8 output in bounded replies before a failed exit and stops an overflowing producer', async () => {
  const { connect, manager, channel } = fixture()
  const { start } = connect()
  const { pty, poll } = await start()
  const text = '提示🙂'.repeat(7000)
  pty.output(text)
  pty.exit(1)
  let output = ''
  const exits = []
  for (let i = 0; i < 3 && !exits.length; i++) {
    const batch = await poll()
    expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThan(48 * 1024)
    if (!('events' in batch) || !batch.events) throw new Error('Missing terminal event batch')
    for (const event of batch.events) {
      if (event.type === 'output') output += event.data
      else exits.push(event)
    }
  }
  expect(output).toBe(text)
  expect(exits).toEqual([{ type: 'exit', exitCode: 1, signal: 0 }])
  const flooded = await start()
  flooded.pty.output('x'.repeat(270_000))
  expect(manager.activeCount).toBe(0)
  expect(channel.active(open)).toBe(false)
  await expect(flooded.poll()).rejects.toThrow('登录会话已结束')
})
