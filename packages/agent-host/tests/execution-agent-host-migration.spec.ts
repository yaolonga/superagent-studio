import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  defaultAgentHostConfigPath,
  readAgentHostConfig,
  readAgentHostStartupConfig,
  resolveConfigPath,
  writeAgentHostConfig,
} from '../src/remote/management/config.ts'
import { agentHostStatus, stopAgentHost } from '../src/remote/management/process-control.ts'

const { homeState } = vi.hoisted(() => ({ homeState: { path: '' } }))
vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os')
  return { ...actual, homedir: () => homeState.path || actual.homedir() }
})

const temporaryHomes: string[] = []
afterEach(() => {
  homeState.path = ''
  vi.restoreAllMocks()
  for (const directory of temporaryHomes.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporaryHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'agent-host-home-'))
  temporaryHomes.push(home)
  return home
}

describe('AgentHost Studio path isolation', () => {
  it('uses only the Studio path and leaves the previous config and state untouched', () => {
    const home = temporaryHome()
    homeState.path = home

    const previousDir = join(home, '.dsh-agent-host')
    const previousConfig = join(previousDir, 'agent-host.config.json')
    const previousStateDir = join(previousDir, 'state')
    const previousConfigText = JSON.stringify({
      nodeId: 'previous-node',
      stateDir: previousStateDir,
      servers: [{ url: 'ws://controller.example/ws/nodes', token: 'previous-token' }],
    })
    mkdirSync(previousStateDir, { recursive: true })
    writeFileSync(join(previousStateDir, 'node-id'), 'previous-node\n')
    writeFileSync(previousConfig, previousConfigText)

    const currentPath = defaultAgentHostConfigPath(home)
    expect(resolveConfigPath()).toBe(resolve(currentPath))
    expect(readAgentHostConfig()).toMatchObject({ stateDir: dirname(currentPath) })
    expect(readAgentHostConfig()).not.toMatchObject({ nodeId: 'previous-node' })
    expect(() => readAgentHostStartupConfig()).toThrow(/请先启用至少一种连接/)

    const saved = writeAgentHostConfig({
      nodeId: 'studio-node',
      servers: [{ url: 'ws://studio.example/ws/nodes', token: 'studio-token' }],
    })
    expect(saved).toMatchObject({ nodeId: 'studio-node', stateDir: dirname(currentPath) })
    expect(existsSync(currentPath)).toBe(true)
    expect(readFileSync(previousConfig, 'utf8')).toBe(previousConfigText)
    expect(readFileSync(join(previousStateDir, 'node-id'), 'utf8')).toBe('previous-node\n')
  })

  it('an explicit path never falls back to the previous default directory', () => {
    const home = temporaryHome()
    homeState.path = home
    const explicit = join(home, 'custom', 'agent-host.json')
    const previousConfig = join(home, '.dsh-agent-host', 'agent-host.config.json')
    mkdirSync(dirname(previousConfig), { recursive: true })
    writeFileSync(previousConfig, JSON.stringify({ nodeId: 'previous-node' }))

    expect(resolveConfigPath(explicit)).toBe(resolve(explicit))
    expect(readAgentHostConfig(explicit)).not.toMatchObject({ nodeId: 'previous-node' })
    expect(() => readAgentHostStartupConfig(explicit)).toThrow(/请先启用至少一种连接/)
    expect(existsSync(explicit)).toBe(false)
  })

  it('status and stop do not inspect a process record in the previous directory', async () => {
    const home = temporaryHome()
    homeState.path = home
    const previousConfig = join(home, '.dsh-agent-host', 'agent-host.config.json')
    mkdirSync(dirname(previousConfig), { recursive: true })
    writeFileSync(previousConfig, '{}')
    writeFileSync(`${previousConfig}.pid`, JSON.stringify({ pid: process.pid, instance: 'previous-instance' }))

    await expect(agentHostStatus()).resolves.toMatchObject({
      state: 'stopped', pid: null, configPath: defaultAgentHostConfigPath(home),
    })
    await expect(stopAgentHost()).resolves.toBe(false)
    expect(existsSync(`${previousConfig}.pid`)).toBe(true)
  })
})
