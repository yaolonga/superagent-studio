import { type Server, createServer } from 'node:http'
import type { IPty } from 'node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { createLocalAgentAuthTerminalManager } from '../src/server/services/local-agents/auth-terminal.js'

describe('local agent authentication terminal', () => {
  let server: Server
  let studio: ReturnType<typeof createLocalAgentAuthTerminalManager>
  let baseUrl: string
  let spawnCount = 0
  let spawnFile = ''
  let spawnArgs: string | string[] = []
  let spawnEnvironment: Record<string, string> = {}
  let terminalInput = ''
  let resizeTo: [number, number] | undefined
  let killCount = 0
  const clients = new Set<WebSocket>()

  beforeEach(async () => {
    spawnCount = 0
    spawnFile = ''
    spawnArgs = []
    spawnEnvironment = {}
    terminalInput = ''
    resizeTo = undefined
    killCount = 0
    const fakePty = {
      onData: () => ({ dispose() {} }),
      onExit: () => ({ dispose() {} }),
      write: (data: string) => {
        terminalInput += data
      },
      resize: (cols: number, rows: number) => {
        resizeTo = [cols, rows]
      },
      kill: () => {
        killCount++
      },
    } as unknown as IPty
    studio = createLocalAgentAuthTerminalManager({
      isAuthenticated: (request) => request.headers.cookie === 'pm-token=valid',
      getSession: async () => ({
        command: '/home/test/.npm-global/bin/codebuddy',
        args: ['/login'],
        cwd: '/home/test',
        env: {
          HOME: '/home/test',
          PATH: '/home/test/.npm-global/bin:/usr/bin',
          PM_TOKEN: 'must-not-reach-cli',
          OPENAI_API_KEY: 'provider-key-must-not-reach-login-cli',
        },
        instructions: '进入 CLI 后完成登录。',
      }),
      spawnPty: (file, args, options) => {
        spawnCount++
        spawnFile = file
        spawnArgs = args
        spawnEnvironment = Object.fromEntries(
          Object.entries(options.env ?? {}).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
        return fakePty
      },
      isWindowsHost: false,
      runtimeHome: '/home/test',
      basePath: '/opt/manager/bin:/usr/bin:/bin',
      proxyEnvironment: () => ({}),
    })
    server = createServer()
    server.on('upgrade', (request, socket, head) => studio.handleUpgrade(request, socket, head))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test server did not bind')
    baseUrl = `ws://127.0.0.1:${address.port}`
  })

  afterEach(async () => {
    for (const client of clients) client.terminate()
    clients.clear()
    studio.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  function connect(headers: Record<string, string>): WebSocket {
    const client = new WebSocket(`${baseUrl}/ws/local-agent-auth/codebuddy`, { headers })
    clients.add(client)
    client.on('error', () => {})
    return client
  }

  it('rejects unauthenticated and cross-origin upgrades before starting a CLI', async () => {
    const unauthorized = connect({ Origin: baseUrl.replace('ws:', 'http:') })
    const unauthorizedStatus = await new Promise<number>((resolve) => {
      unauthorized.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
    })
    expect(unauthorizedStatus).toBe(401)

    const wrongOrigin = connect({ Cookie: 'pm-token=valid', Origin: 'http://attacker.example' })
    const wrongOriginStatus = await new Promise<number>((resolve) => {
      wrongOrigin.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
    })
    expect(wrongOriginStatus).toBe(403)
    expect(spawnCount).toBe(0)
  })

  it('starts only the registered CLI command with a clean runtime environment and ends it on disconnect', async () => {
    const client = connect({
      Cookie: 'pm-token=valid',
      Origin: baseUrl.replace('ws:', 'http:'),
    })
    try {
      const readyMessage = await new Promise<Record<string, unknown>>((resolve, reject) => {
        client.on('message', (data) => {
          const message = JSON.parse(data.toString()) as Record<string, unknown>
          if (message.type === 'ready') resolve(message)
          if (message.type === 'error') reject(new Error(String(message.message)))
        })
        client.once('error', reject)
      })
      expect(readyMessage.instructions).toBe('进入 CLI 后完成登录。')
      expect(spawnCount).toBe(1)
      expect(spawnFile).toBe('/home/test/.npm-global/bin/codebuddy')
      expect(spawnArgs).toEqual(['/login'])
      expect(spawnEnvironment.PM_TOKEN).toBeUndefined()
      expect(spawnEnvironment.OPENAI_API_KEY).toBeUndefined()
      expect(spawnEnvironment.HOME).toBe('/home/test')
      expect(spawnEnvironment.PATH).toContain('/home/test/.npm-global/bin')

      client.send(JSON.stringify({ type: 'input', data: 'login\r' }))
      await vi.waitFor(() => expect(terminalInput).toBe('login\r'))
      client.send(JSON.stringify({ type: 'resize', cols: 180, rows: 55 }))
      await vi.waitFor(() => expect(resizeTo).toEqual([180, 55]))
      client.close()
      await vi.waitFor(() => expect(terminalInput).toContain('\u0003'))
      await vi.waitFor(() => expect(killCount).toBe(1), { timeout: 2500, interval: 50 })
    } finally {
      client.terminate()
    }
  })

  it('starts a WSL CLI with the configured distro and runtime user without inheriting Manager secrets', async () => {
    studio.close()
    studio = createLocalAgentAuthTerminalManager({
      isAuthenticated: (request) => request.headers.cookie === 'pm-token=valid',
      getSession: async () => ({
        command: '/usr/bin/codebuddy',
        args: [],
        cwd: '/home/test',
        env: {
          HOME: '/home/test',
          PATH: '/usr/bin:/bin',
          CODEBUDDY_CONFIG_DIR: '/runtime/agents/codebuddy/home',
          PM_TOKEN: 'must-not-reach-wsl-cli',
        },
        instructions: '使用 SuperAgent Studio 托管的 CodeBuddy 配置目录登录。',
      }),
      spawnPty: (file, args, options) => {
        spawnCount++
        spawnFile = file
        spawnArgs = args
        spawnEnvironment = Object.fromEntries(
          Object.entries(options.env ?? {}).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
        return {
          onData: () => ({ dispose() {} }),
          onExit: () => ({ dispose() {} }),
          write: (data: string) => {
            terminalInput += data
          },
          resize: (cols: number, rows: number) => {
            resizeTo = [cols, rows]
          },
          kill: () => {
            killCount++
          },
        } as unknown as IPty
      },
      isWindowsHost: true,
      wsl: { available: true, distro: 'Ubuntu-24.04', user: 'root' },
      runtimeHome: '/root',
      basePath: '/opt/manager/bin:/usr/bin:/bin',
      proxyEnvironment: () => ({}),
    })
    const client = connect({ Cookie: 'pm-token=valid', Origin: baseUrl.replace('ws:', 'http:') })
    const readyMessage = await new Promise<Record<string, unknown>>((resolve, reject) => {
      client.on('message', (data) => {
        const message = JSON.parse(data.toString()) as Record<string, unknown>
        if (message.type === 'ready') resolve(message)
        if (message.type === 'error') reject(new Error(String(message.message)))
      })
      client.once('error', reject)
    })
    expect(readyMessage.type).toBe('ready')
    expect(spawnCount).toBe(1)
    expect(spawnFile).toBe('wsl.exe')
    expect(spawnArgs).toContain('Ubuntu-24.04')
    expect(spawnArgs).toContain('root')
    expect(spawnArgs).toEqual(
      expect.arrayContaining([
        '--cd',
        '/home/test',
        '--exec',
        '/usr/bin/env',
        '-i',
        'HOME=/home/test',
        'CODEBUDDY_CONFIG_DIR=/runtime/agents/codebuddy/home',
        '/usr/bin/codebuddy',
      ]),
    )
    expect(spawnEnvironment.PM_TOKEN).toBeUndefined()
    client.terminate()
    await vi.waitFor(() => expect(killCount).toBe(1), { timeout: 2500, interval: 50 })
  })
})
