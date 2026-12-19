import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { JsonRpcPeer } from '../src/execution/remote/json-rpc-peer.ts'
import { RemoteWsServer } from '../src/execution/remote/ws-transport.ts'
import { agentHostStatus, stopAgentHost } from '../src/execution/remote/management/process-control.ts'

const entry = fileURLToPath(new URL('../src/execution/remote/cli.ts', import.meta.url))
const cliEnv = { ...process.env, NODE_OPTIONS: '--experimental-transform-types --disable-warning=ExperimentalWarning' }
const exec = promisify(execFile)
const host = '127.0.0.1'

function invoke(configPath: string, ...args: string[]) {
  return exec(process.execPath, [entry, ...args, '--config', configPath], { env: cliEnv, timeout: 8000, windowsHide: true })
}

async function freePort() {
  const server = createServer().listen(0, host)
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}

it('前台启动时可在管理页完成首次配置，网页重启执行连接，停止会关闭节点和管理页', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-host-cli-'))
  const configPath = join(directory, 'node.json')
  const uiPort = await freePort()
  const origin = `http://${host}:${uiPort}`
  const child = spawn(process.execPath, [entry, 'start', '--config', configPath, '--ui-port', String(uiPort)], {
    env: cliEnv, stdio: 'ignore', windowsHide: true,
  })
  const exit = once(child, 'exit')
  try {
    await vi.waitFor(async () => expect(await agentHostStatus(configPath)).toMatchObject({
      running: true, execution: 'needs-config', pid: child.pid, ui: { host, port: uiPort },
    }), { timeout: 5000 })
    expect(await (await fetch(origin)).text()).toContain('AgentHost 管理')
    expect(existsSync(configPath)).toBe(false)
    expect(existsSync(join(directory, 'agent-host.sqlite'))).toBe(false)
    const save = async (port: number) => {
      const response = await fetch(`${origin}/api/config`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nodeId: 'test-worker', stateDir: directory, listen: { host, port, token: 'test-token' } }),
      })
      expect(response.status).toBe(200)
    }
    const control = (action: string) => fetch(`${origin}/api/${action}`, { method: 'POST' })
    const executionPort = await freePort()
    await save(executionPort)
    expect(await (await control('start')).json()).toMatchObject({ ok: true })
    expect(await agentHostStatus(configPath)).toMatchObject({ pid: child.pid, execution: 'running' })
    expect(await (await fetch(`http://${host}:${executionPort}/ws/nodes`)).status).toBeGreaterThan(0)

    const replacementPort = await freePort()
    await save(replacementPort)
    expect(await (await control('restart')).json()).toMatchObject({ ok: true })
    expect(await agentHostStatus(configPath)).toMatchObject({ pid: child.pid, execution: 'running' })
    await expect(fetch(`http://${host}:${executionPort}/ws/nodes`)).rejects.toThrow()
    expect(await (await fetch(`http://${host}:${replacementPort}/ws/nodes`)).status).toBeGreaterThan(0)

    // Stopping only the execution runtime closes the execution listener while keeping the management UI alive.
    expect(await (await control('stop-execution')).json()).toMatchObject({ ok: true })
    expect(await agentHostStatus(configPath)).toMatchObject({ pid: child.pid, running: true, execution: 'stopped' })
    expect((await fetch(origin)).ok).toBe(true)
    await expect(fetch(`http://${host}:${replacementPort}/ws/nodes`)).rejects.toThrow()
    expect(await (await control('start')).json()).toMatchObject({ ok: true })
    expect(await agentHostStatus(configPath)).toMatchObject({ pid: child.pid, execution: 'running' })
    expect(await (await fetch(`http://${host}:${replacementPort}/ws/nodes`)).status).toBeGreaterThan(0)

    expect(await (await control('stop')).json()).toMatchObject({ ok: true })
    expect(await exit).toEqual([0, null])
    expect(await agentHostStatus(configPath)).toMatchObject({ state: 'stopped', pid: null })
    await expect(fetch(origin)).rejects.toThrow()
    await expect(fetch(`http://${host}:${replacementPort}/ws/nodes`)).rejects.toThrow()
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      await stopAgentHost(configPath).catch(() => false)
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
    await exit.catch(() => {})
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  }
}, 15000)

it('后台启停会报告管理地址，重启可沿用地址，另一配置无法争用端口', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-host-bg-'))
  const configPath = join(directory, 'node.json')
  const otherConfig = join(directory, 'other.json')
  const uiPort = await freePort()
  const origin = `http://${host}:${uiPort}`
  try {
    await expect(invoke(configPath, 'ui')).rejects.toThrow()
    expect((await invoke(configPath, 'start', '-d', '--ui-port', String(uiPort))).stdout).toContain(origin)
    const first = await agentHostStatus(configPath)
    expect(first).toMatchObject({ running: true, execution: 'needs-config', ui: { host, port: uiPort } })
    await expect(invoke(otherConfig, 'start', '-d', '--ui-port', String(uiPort))).rejects.toMatchObject({ stderr: expect.stringContaining(origin) })
    expect(await agentHostStatus(otherConfig)).toMatchObject({ state: 'stopped', pid: null })
    expect(await agentHostStatus(configPath)).toMatchObject({ running: true, pid: first.pid })

    expect((await invoke(configPath, 'restart', '-d')).stdout).toContain(origin)
    const restarted = await agentHostStatus(configPath)
    expect(restarted).toMatchObject({ running: true, execution: 'needs-config', ui: { host, port: uiPort } })
    expect(restarted.pid).not.toBe(first.pid)
    expect((await fetch(origin)).ok).toBe(true)
    await invoke(configPath, 'stop')
    await expect(fetch(origin)).rejects.toThrow()
    expect(await agentHostStatus(configPath)).toMatchObject({ state: 'stopped', pid: null })
  } finally {
    await stopAgentHost(otherConfig).catch(() => {})
    await stopAgentHost(configPath).catch(() => {})
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  }
}, 20000)

it('从 JSON 分别加载管理页和执行监听，重启采用新地址并拒绝无效绑定', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-host-bind-'))
  const configPath = join(directory, 'node.json')
  const uiPort = await freePort()
  const origin = `http://${host}:${uiPort}`
  const executionPort = await freePort()
  const executionUrl = `http://${host}:${executionPort}/ws/nodes`
  const save = (ui: { host?: string; port: number }) => writeFileSync(configPath, JSON.stringify({
    nodeId: 'test-worker', stateDir: directory, ui,
    listen: { host, port: executionPort, token: 'test-token' },
  }))
  try {
    save({ port: uiPort })
    expect((await invoke(configPath, 'start', '-d')).stdout).toContain(origin)
    const first = await agentHostStatus(configPath)
    expect(first).toMatchObject({ execution: 'running', ui: { host, port: uiPort } })
    expect(await (await fetch(origin)).text()).toContain('AgentHost 管理')
    expect((await fetch(executionUrl)).status).toBeGreaterThan(0)

    const newUiPort = await freePort()
    const newOrigin = `http://${host}:${newUiPort}`
    save({ host: 'invalid-host', port: newUiPort })
    await expect(invoke(configPath, 'restart', '-d')).rejects.toMatchObject({ stderr: expect.stringContaining('ui.host') })
    expect(await agentHostStatus(configPath)).toMatchObject({ pid: first.pid, execution: 'running' })

    save({ host: '0.0.0.0', port: newUiPort })
    expect((await invoke(configPath, 'restart', '-d')).stdout).toContain(`http://0.0.0.0:${newUiPort}`)
    expect(await (await fetch(newOrigin)).text()).toContain('AgentHost 管理')
    await expect(fetch(origin)).rejects.toThrow()
    expect((await fetch(executionUrl)).status).toBeGreaterThan(0)
    await invoke(configPath, 'stop')
    await expect(fetch(newOrigin)).rejects.toThrow()
  } finally {
    await stopAgentHost(configPath).catch(() => {})
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  }
}, 20000)

it('Hub 远程重启优先在原进程重载并重新注册，仅在管理页地址变更时替换守护进程', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-host-remote-restart-'))
  const configPath = join(directory, 'node.json')
  const uiPort = await freePort()
  const newUiPort = await freePort()
  const registrations: Array<{ nodeIncarnation: string; peer: JsonRpcPeer }> = []
  const hubServer = new RemoteWsServer({
    host,
    port: 0,
    path: '/ws/execution-hub/node',
    authTokens: ['hub-token-1234567890'],
    onTransport: transport => {
      const peer = new JsonRpcPeer(transport)
      peer.onRequest<{ nodeIncarnation: string }, { version: number }>('hub.register', ({ nodeIncarnation }) => {
        registrations.push({ nodeIncarnation, peer })
        return { version: 2 }
      })
    },
  })
  const save = (port: number) => writeFileSync(configPath, JSON.stringify({
    nodeId: 'remote-restart-worker',
    stateDir: directory,
    ui: { host, port },
    servers: [],
    serversEnabled: false,
    hub: { enabled: true, endpointUrl: `ws://${host}:${hubAddress.port}/ws/execution-hub/node`, token: 'hub-token-1234567890' },
  }))
  const hubAddress = await hubServer.start()
  try {
    save(uiPort)
    await invoke(configPath, 'start', '-d')
    const first = await agentHostStatus(configPath)
    expect(first).toMatchObject({ running: true, execution: 'running', ui: { host, port: uiPort } })
    await vi.waitFor(() => expect(registrations).toHaveLength(1), { timeout: 20_000 })

    const firstIncarnation = registrations[0]!.nodeIncarnation
    const reply1 = await registrations[0]!.peer.request('node.lifecycle', { action: 'restart', requestId: 'lc-1' })
    expect(reply1).toEqual({ accepted: true, action: 'restart', state: 'restarting' })
    await vi.waitFor(() => expect(registrations).toHaveLength(2), { timeout: 20_000 })
    expect(registrations[1]!.nodeIncarnation).not.toBe(firstIncarnation)
    expect(await agentHostStatus(configPath)).toMatchObject({ pid: first.pid, execution: 'running', ui: { host, port: uiPort } })

    save(newUiPort)
    const reply2 = await registrations[1]!.peer.request('node.lifecycle', { action: 'restart', requestId: 'lc-2' })
    expect(reply2).toEqual({ accepted: true, action: 'restart', state: 'restarting' })
    await vi.waitFor(() => expect(registrations).toHaveLength(3), { timeout: 20_000 })
    expect(registrations[2]!.nodeIncarnation).not.toBe(registrations[1]!.nodeIncarnation)
    const respawned = await agentHostStatus(configPath)
    expect(respawned).toMatchObject({ running: true, execution: 'running', ui: { host, port: newUiPort } })
    expect(respawned.pid).not.toBe(first.pid)
  } finally {
    await stopAgentHost(configPath).catch(() => {})
    await hubServer.stop().catch(() => {})
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  }
}, 60_000)
