import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readAgentHostConfig, writeAgentHostConfig } from '../src/execution/remote/management/config.ts'
import { parseLegacyAgentHostArgs } from '../src/execution/remote/management/legacy-config.ts'
import { startAgentHostWeb } from '../src/execution/remote/management/web.ts'
import { agentHostStatus, registerAgentHostProcess, stopAgentHost } from '../src/execution/remote/management/process.ts'
import { runAgentHostCommand } from '../src/execution/remote/management/commands.ts'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('AgentHost 本机管理配置', () => {
  it('同目录的不同配置各自注册和停止，拒绝同一配置重复启动', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'host process-'))
    directories.push(directory)
    const a = join(directory, 'a.json'), b = join(directory, 'b.json')
    const first = await registerAgentHostProcess(a)
    const second = await registerAgentHostProcess(b)
    const stopped: string[] = []
    try {
      expect(await agentHostStatus(a)).toMatchObject({ running: false, state: 'starting' })
      await expect(stopAgentHost(a)).rejects.toThrow(/无法完成停止/)
      first.ready(async () => { stopped.push('a') })
      second.ready(async () => { stopped.push('b') })
      await expect(registerAgentHostProcess(a)).rejects.toThrow(/已有运行中的/)
      expect(await agentHostStatus(a)).toMatchObject({ running: true, pid: process.pid })
      expect(await stopAgentHost(a)).toBe(true)
      expect(await stopAgentHost(a)).toBe(false)
      expect(stopped).toEqual(['a'])
      expect(existsSync(`${a}.pid`)).toBe(false)
      expect(await agentHostStatus(b)).toMatchObject({ running: true, pid: process.pid })
      expect(await stopAgentHost(b)).toBe(true)
      expect(stopped).toEqual(['a', 'b'])
    } finally { first.release(); second.release() }
  })

  it('残留记录即使指向存活的 PID，也绝不向它发信号', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'host-stale-'))
    directories.push(directory)
    const config = join(directory, 'node.json')
    const signal = vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('unexpected OS signal') })
    try {
      writeFileSync(join(directory, 'agent-host.pid'), String(process.pid))
      for (const stale of ['truncated {', String(process.pid), JSON.stringify({ pid: process.pid, instance: 'long-gone' })]) {
        writeFileSync(`${config}.pid`, stale)
        expect(await agentHostStatus(config)).toMatchObject({ running: false, pid: null })
        expect(await stopAgentHost(config)).toBe(false)
      }
      expect(signal).not.toHaveBeenCalled()
    } finally { signal.mockRestore() }
  })

  it('PID 相同但实例标识不符，拒绝停止并保留其他实例的记录', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'host-mismatch-'))
    directories.push(directory)
    const config = join(directory, 'worker.json')
    const running = await registerAgentHostProcess(config)
    const stop = vi.fn(async () => {})
    running.ready(stop)
    try {
      writeFileSync(`${config}.pid`, JSON.stringify({ pid: process.pid, instance: 'other-instance' }))
      await expect(stopAgentHost(config)).rejects.toThrow(/不匹配/)
      expect(stop).not.toHaveBeenCalled()
    } finally { running.release() }
    expect(existsSync(`${config}.pid`)).toBe(true)
  })

  it('关闭失败时不删除运行记录，后续仍能查询', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'host-failure-'))
    directories.push(directory)
    const config = join(directory, 'worker.json')
    const running = await registerAgentHostProcess(config)
    running.ready(async () => { throw new Error('shutdown failed') })
    try {
      await expect(stopAgentHost(config)).rejects.toThrow(/无法完成停止/)
      expect(await agentHostStatus(config)).toMatchObject({ running: true, pid: process.pid })
    } finally { running.release() }
  })

  it('缺失 --config 的值时拒绝回落到默认节点', async () => {
    for (const args of [['stop', '--config'], ['restart', '--config', '-d']]) {
      await expect(runAgentHostCommand(args, 'agent-host.js', vi.fn(), vi.fn())).rejects.toThrow(/--config/)
    }
  })
  it('保存并读取多 server、Hub、直连监听和 stateDir 配置', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-host-config-'))
    directories.push(directory)
    const configPath = join(directory, 'agent-host.config.json')
    const config = writeAgentHostConfig({
      nodeId: 'worker-test',
      stateDir: join(directory, 'state'),
      servers: [{ url: 'ws://superagent.test/ws/nodes', token: 'server-token' }],
      hub: { endpointUrl: 'ws://manager.test/ws/execution-hub/node', token: 'hub-token' },
      listen: { host: '127.0.0.1', port: 19830, token: 'listen-token' },
    }, configPath)

    expect(readAgentHostConfig(configPath)).toEqual(config)
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({ nodeId: 'worker-test', servers: [{ token: 'server-token' }] })
  })

  it('拒绝非 WebSocket server 地址', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-host-config-'))
    directories.push(directory)
    expect(() => writeAgentHostConfig({ servers: [{ url: 'https://superagent.test' }] }, join(directory, 'config.json')))
      .toThrow('server 地址必须使用 ws:// 或 wss://')
  })

  it('旧式 CLI 参数可配置 AgentHost 作为直连服务端', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-host-listener-'))
    directories.push(directory)
    const configPath = join(directory, 'agent-host.config.json')
    const parsed = parseLegacyAgentHostArgs([
      '--listen-host', '127.0.0.1', '--listen-port', '19840', '--listen-token', 'direct-token',
    ])

    expect(parsed.listen).toEqual({ host: '127.0.0.1', port: 19840, token: 'direct-token' })
    writeAgentHostConfig(parsed, configPath)
    expect(readAgentHostConfig(configPath).listen).toEqual(parsed.listen)
  })

  it('管理界面拒绝绑定到非本机地址', () => {
    expect(() => startAgentHostWeb(undefined, 'agent-host.js', '0.0.0.0', 19831))
      .toThrow('AgentHost 管理界面仅允许绑定 localhost 或 loopback IP')
  })
})
