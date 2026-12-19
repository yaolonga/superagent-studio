import type { IPty } from 'node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentAuthTerminalManager, spawnPipedFallback } from '../src/execution/remote/management/auth-terminal.ts'
import { splitAgentAuthTerminalOutput } from '../src/execution/contracts/agent-auth-terminal.ts'
import { defaultLocalProviderCatalog } from '../src/execution/providers/registry.ts'

describe('AgentHost Manager authentication terminal', () => {
  afterEach(() => vi.useRealTimers())

  const runtime = [{ providerId: 'codebuddy', binaryPath: '/opt/codebuddy/bin/codebuddy', probe: { state: 'available' } }]

  it('advertises only installed, adapted agents over a secure Hub connection', () => {
    const manager = new AgentAuthTerminalManager(defaultLocalProviderCatalog)
    expect(manager.capability(runtime, false)).toBeUndefined()
    expect(manager.capability(runtime, true)).toEqual({ version: 1, providers: [
      { providerId: 'codebuddy', credentialCompatibility: 'independent' },
    ] })
  })

  it('declares CLI login and Provider credential compatibility per agent adapter', () => {
    const manager = new AgentAuthTerminalManager(defaultLocalProviderCatalog)
    const providers = ['codex', 'claude-code', 'gemini', 'codebuddy'].map(providerId => ({
      providerId, binaryPath: `/opt/${providerId}`, probe: { state: 'available' },
    }))
    expect(manager.capability(providers, true)?.providers).toEqual([
      { providerId: 'codex', credentialCompatibility: 'conflicts' },
      { providerId: 'claude-code', credentialCompatibility: 'unknown' },
      { providerId: 'gemini', credentialCompatibility: 'unknown' },
      { providerId: 'codebuddy', credentialCompatibility: 'independent' },
    ])
  })

  it('splits large and control-character terminal output into bounded UTF-8-safe Hub frames', () => {
    const sessionId = '00000000-0000-4000-8000-000000000001'
    const input = `${'x'.repeat(30_000)}${'\u001b'.repeat(4000)}你好🙂`
    const chunks = splitAgentAuthTerminalOutput(input)
    expect(chunks.join('')).toBe(input)
    expect(chunks.length).toBeGreaterThan(1)
    for (const data of chunks) {
      expect(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', method: 'node.agentAuthTerminal.event',
        params: { sessionId, type: 'output', data } }))).toBeLessThanOrEqual(8 * 1024)
    }
  })

  it('launches only a registered CLI login with the execution config home and a scrubbed environment', async () => {
    let command = ''
    let args: string[] = []
    let env: Record<string, string> = {}
    let output!: (value: string) => void
    let exit!: (event: { exitCode: number; signal: number }) => void
    let written = ''
    let resized: [number, number] | undefined
    const events: unknown[] = []
    const fakePty = {
      onData(handler: (value: string) => void) { output = handler; return { dispose() {} } },
      onExit(handler: typeof exit) { exit = handler; return { dispose() {} } },
      write(value: string) { written += value },
      resize(cols: number, rows: number) { resized = [cols, rows] },
      kill() {},
    } as unknown as IPty
    const manager = new AgentAuthTerminalManager(defaultLocalProviderCatalog, {
      environment: {
        PATH: '/opt/codebuddy/bin:/usr/bin', HOME: '/home/agent', DSH_SUPERAGENT_CODEBUDDY_HOME: '/state/agents/codebuddy',
        CODEBUDDY_API_KEY: 'never-forward-this', MANAGER_SECRET: 'never-forward-this-either',
      },
      home: '/home/agent', platform: 'linux',
      spawnPty: ((file: string, argv: string[], options: { env?: NodeJS.ProcessEnv }) => {
        command = file
        args = argv
        env = Object.fromEntries(Object.entries(options.env ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
        return fakePty
      }) as typeof import('node-pty')['spawn'],
    })

    await expect(manager.start('00000000-0000-4000-8000-000000000001', 'codebuddy', '/opt/codebuddy/bin/codebuddy', event => events.push(event)))
      .resolves.toMatchObject({ instructions: expect.stringContaining('/login') })
    expect(command).toBe('/opt/codebuddy/bin/codebuddy')
    expect(args).toEqual([])
    expect(env).toMatchObject({ HOME: '/home/agent', PATH: '/opt/codebuddy/bin:/usr/bin', CODEBUDDY_CONFIG_DIR: '/state/agents/codebuddy' })
    expect(env).not.toHaveProperty('CODEBUDDY_API_KEY')
    expect(env).not.toHaveProperty('MANAGER_SECRET')

    output('Continue with browser login?')
    manager.input('00000000-0000-4000-8000-000000000001', 'yes\r')
    manager.resize('00000000-0000-4000-8000-000000000001', 400, 150)
    expect(events).toEqual([{ type: 'output', data: 'Continue with browser login?' }])
    expect(written).toBe('yes\r')
    expect(resized).toEqual([300, 120])
    exit({ exitCode: 0, signal: 0 })
    expect(events.at(-1)).toEqual({ type: 'exit', exitCode: 0, signal: 0 })
    expect(manager.activeCount).toBe(0)
  })

  it('stops all live PTYs when the Hub registration is lost', async () => {
    vi.useFakeTimers()
    let killed = 0
    const manager = new AgentAuthTerminalManager(defaultLocalProviderCatalog, {
      environment: { HOME: '/home/agent' }, home: '/home/agent', platform: 'linux',
      spawnPty: (() => ({ onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }), write() {}, resize() {}, kill() { killed++ } }) as unknown as IPty) as typeof import('node-pty')['spawn'],
    })
    await manager.start('00000000-0000-4000-8000-000000000002', 'codebuddy', '/opt/codebuddy', () => {})
    manager.closeAll('Hub disconnected')
    expect(manager.activeCount).toBe(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(killed).toBe(1)
  })

  it('supports piped child fallback when native node-pty is unavailable', async () => {
    const pty = spawnPipedFallback(process.execPath, ['-e', 'process.stdout.write("READY\\n"); process.stdin.once("data", d => { process.stdout.write("GOT:" + d.toString().trim() + "\\n"); process.exit(0) })'], {
      cwd: process.cwd(),
      env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    })
    let output = ''
    const done = new Promise<number>(resolve => {
      pty.onData(chunk => {
        output += chunk
        if (output.includes('READY')) pty.write('hello\n')
      })
      pty.onExit(({ exitCode }) => resolve(exitCode))
    })
    expect(await done).toBe(0)
    expect(output).toContain('GOT:hello')
  })
})
