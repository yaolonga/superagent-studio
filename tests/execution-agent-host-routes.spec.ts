import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionLedgerStore } from '../src/execution/application/ledger.ts'
import type { AttemptRef, ExecutionCommand } from '../src/execution/contracts/hosted.ts'
import { startRemoteAgentHost } from '../src/execution/remote/cli.ts'
import { EndpointOwnership } from '../src/execution/remote/endpoint-ownership.ts'
import { runAgentHostCommand } from '../src/execution/remote/management/commands.ts'
import { writeAgentHostConfig } from '../src/execution/remote/management/config.ts'

const owner = { controllerId: 'controller-a', profileId: 'profile-a' }
const other = { ...owner, profileId: 'profile-b' }
const client = '33333333-0000-4111-aaaa-333333333333'
const otherClient = '55555555-0000-4111-aaaa-555555555555'
const hub = 'ws://manager.test:3000/ws/execution-hub/node'
const server = 'ws://cp.test/ws/nodes?auth=confidential'
const cleanups: Array<() => void> = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-routes-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'node.json')
  const config = writeAgentHostConfig({ nodeId: 'node-a', stateDir: directory, servers: [{ url: server }],
    hub: { endpointUrl: hub, token: 'sensitive' }, listen: { host: '127.0.0.1', port: 19840, token: 'secret' } }, path)
  const db = new DatabaseSync(join(directory, 'agent-host.sqlite'))
  cleanups.push(() => db.close())
  const ledger = new ExecutionLedgerStore(db)
  const pins = new EndpointOwnership(db)
  pins.pin(server, owner)
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const cli = async (...args: string[]) => {
    await runAgentHostCommand([...args, '--config', path], 'test', vi.fn(), vi.fn())
    return JSON.parse(log.mock.calls.at(-1)?.[0])
  }
  const ref: AttemptRef = { runId: 'run', attemptId: 'attempt', attemptNumber: 1, fence: 1,
    scope: { ...owner, nodeId: config.nodeId, ticketId: 'ticket', assignmentId: 'asg' } }
  return { config, path, ledger, pins, cli, ref }
}

describe('AgentHost 路由迁移', () => {
  it('IPv6 监听地址支持查看和迁移，保留已有绑定标识', async () => {
    const { cli, config, path, pins } = fixture()
    writeAgentHostConfig({ ...config, listen: { ...config.listen, host: '::' } }, path)
    const [first] = await cli('routes')
    const listen = await cli('rebind', '--from', first.routeId, '--to', 'listen')
    expect(listen.address).toBe('direct://[::]:19840')
    expect((await cli('routes'))[0]).toEqual(listen)
    expect(pins.matches('direct://:::19840', owner)).toBe(true)
  })

  it('禁止绑定到已停用的监听、主动连接和 Hub，原有的历史绑定可正常查看', async () => {
    const { cli, config, path, pins } = fixture()
    const [first] = await cli('routes')
    writeAgentHostConfig({ ...config, serversEnabled: false, listen: { ...config.listen, enabled: false },
      hub: { ...config.hub, enabled: false }, servers: [{ url: 'ws://other.test/ws/nodes' }] }, path)
    const change = (target: string, ...args: string[]) => cli('rebind', '--from', first.routeId, '--to', target, ...args)
    await expect(change('listen')).rejects.toThrow(/必须指向当前配置/)
    await expect(change('server:1')).rejects.toThrow(/必须指向当前配置/)
    await expect(change('hub', '--client', client)).rejects.toThrow(/请先在该节点配置 Hub/)
    expect((await cli('routes'))[0]).toEqual(first)
    expect(pins.matches(server, owner)).toBe(true)
  })

  it('同客户端换地址、端口自动重连，其他客户端和直连不能接管', () => {
    const { pins } = fixture()
    const changed = hub.replace('manager.test:3000', 'manager-2.test:7890')
    expect(pins.pinHub(hub, client, owner)).toBeUndefined()
    const old = pins.pinHub(hub, client, other)!
    const current = pins.pinHub(changed, client, other)!
    expect(current).toBeTruthy()
    expect(pins.matches(old, other)).toBe(false)
    expect(pins.pinHub(changed, otherClient, other)).toBeUndefined()
    expect(pins.pin('ws://another.test/ws/nodes', other)).toBe(false)
    expect(pins.matches(current, other)).toBe(true)
  })

  it('本机指定旧 routeId 切到 Hub、更新客户端、切回直连，旧确认失效且输出不含凭据', async () => {
    const { cli, pins, ledger, ref } = fixture()
    const otherRoute = pins.pinHub(hub, client, other)!
    ledger.markAttemptCancelled(ref, 'saved history')
    const routes = await cli('routes')
    expect(JSON.stringify(routes)).not.toMatch(/private|confidential|sensitive|secret/)
    expect(routes[0]).toMatchObject({ ...owner, kind: 'server' })
    const args = ['rebind', '--from', routes[0].routeId, '--to', 'hub', '--client', client]
    const viaHub = await cli(...args)
    expect(viaHub).toMatchObject({ ...owner, kind: 'hub', clientId: client })
    await expect(cli(...args)).rejects.toThrow(/已变更/)
    const replaced = await cli('rebind', '--from', viaHub.routeId, '--to', 'hub', '--client', otherClient)
    expect(pins.pinHub(hub, client, owner)).toBeUndefined()
    expect(pins.pinHub(hub, otherClient, owner)).toBeTruthy()
    const listener = await cli('rebind', '--from', replaced.routeId, '--to', 'listen')
    expect(listener.kind).toBe('listen')
    await cli('rebind', '--from', listener.routeId, '--to', 'server:1')
    expect(pins.matches(server, owner)).toBe(true)
    expect(pins.matches(otherRoute, other)).toBe(true)
    expect(ledger.getAttempt(ref.attemptId)?.cancelled).toBe(true)
  })

  it('实际 AgentHost 占用同一状态目录时拒绝其他配置启动和离线迁移，关闭后释放锁', async () => {
    const { cli, config } = fixture()
    const args = ['rebind', '--from', (await cli('routes'))[0].routeId, '--to', 'listen']
    const local = { nodeId: 'other-config', stateDir: config.stateDir, servers: [] }
    const host = await startRemoteAgentHost(local)
    try {
      await expect(startRemoteAgentHost(local)).rejects.toThrow(/状态目录正在使用/)
      await expect(cli(...args)).rejects.toThrow(/状态目录正在使用/)
    } finally { await host.stop() }
    expect((await cli(...args)).kind).toBe('listen')
  })

  it('拒绝迁移到已被其他归属占用的直连，两个绑定均保留', async () => {
    const { pins, cli } = fixture()
    const listen = 'direct://127.0.0.1:19840'
    pins.pin(listen, other)
    const [first] = await cli('routes')
    await expect(cli('rebind', '--from', first.routeId, '--to', 'listen')).rejects.toThrow(/拒绝接管/)
    expect(pins.matches(server, owner)).toBe(true)
    expect(pins.matches(listen, other)).toBe(true)
  })

  it('受理后尚未创建 Attempt、运行中或未确认停止均拒绝；其他 Profile 的在途命令不受影响', async () => {
    const { cli, ledger, pins, ref } = fixture()
    const args = ['rebind', '--from', (await cli('routes'))[0].routeId, '--to', 'listen']
    const command = { version: 1, kind: 'start', ref, commandId: 'cmd', ordinal: 1 } as ExecutionCommand
    ledger.recordCommand(command, 'digest')
    expect(ledger.getAttempt(ref.attemptId)).toBeUndefined()
    await expect(cli(...args)).rejects.toThrow(/未结算/)
    ledger.markCommandExecuting('cmd')
    await expect(cli(...args)).rejects.toThrow(/未结算/)
    ledger.markCommandUnknown('cmd')
    await expect(cli(...args)).rejects.toThrow(/未结算/)
    ledger.settleCommand('cmd')
    ledger.markAttemptCancelled(ref, 'test')
    const stopped = ledger.getAttempt(ref.attemptId)!.observation
    ledger.updateAttemptObservation(ref.attemptId, { ...stopped, state: 'running', ownedWork: 'active' })
    await expect(cli(...args)).rejects.toThrow(/未确认/)
    ledger.updateAttemptObservation(ref.attemptId, { ...stopped, ownedWork: 'unknown' })
    await expect(cli(...args)).rejects.toThrow(/未确认/)
    expect(pins.matches(server, owner)).toBe(true)
    ledger.updateAttemptObservation(ref.attemptId, stopped)
    ledger.recordCommand({ ...command, commandId: 'other', ref: { ...ref, attemptId: 'other', scope: { ...ref.scope, ...other } } }, 'other')
    expect((await cli(...args)).kind).toBe('listen')
    expect(ledger.getCommandRecord('other')?.status).toBe('accepted')
  })
})
