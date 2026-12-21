import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveCliCandidates } from '../src/providers/shared/cli-candidates.ts'
import {
  checkCliUpdates,
  extractSemver,
  inspectManagedCli,
  installManagedCli,
  isNewerVersion,
  uninstallManagedCli,
} from '../src/remote/management/cli-installer.ts'
import { writeAgentHostConfig } from '../src/remote/management/config.ts'
import {
  fetchAgentModelProviderModels,
  getAgentModelProviderView,
  saveAgentModelProviderConfig,
  summarizeAgentModelProvider,
  syncAgentHostManagedHomes,
} from '../src/remote/management/provider-model-config.ts'
import { startAgentHostWeb } from '../src/remote/management/web.ts'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('AgentHost global npm CLI installer', () => {
  it('installs to default global npm prefix without --prefix, discovers via resolveCliCandidates, and uninstalls globally', async () => {
    const root = tempDir('superagent-ah-install-global-')
    const stateDir = join(root, 'state')
    const globalPrefix = join(root, 'global-npm')
    const platform = process.platform
    const npmCalls: string[][] = []
    const binPath = platform === 'win32'
      ? join(globalPrefix, 'doubao.cmd')
      : join(globalPrefix, 'bin', 'doubao')

    const info = await installManagedCli(stateDir, 'doubao', {
      platform,
      homeDir: root,
      runNpm: async (args) => {
        npmCalls.push([...args])
        if (args[0] === 'prefix' && args[1] === '-g') {
          return { ok: true, code: 0, stdout: `${globalPrefix}\n`, stderr: '' }
        }
        if (args[0] === 'install') {
          expect(args).toContain('--global')
          expect(args).not.toContain('--prefix')
          const pkgDir = platform === 'win32'
            ? join(globalPrefix, 'node_modules', '@bytedance', 'doubao-cli')
            : join(globalPrefix, 'lib', 'node_modules', '@bytedance', 'doubao-cli')
          mkdirSync(pkgDir, { recursive: true })
          writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@bytedance/doubao-cli', version: '2.41.1' }))
          mkdirSync(join(binPath, '..'), { recursive: true })
          writeFileSync(binPath, platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 })
          return { ok: true, code: 0, stdout: 'added 1 package\n', stderr: '' }
        }
        return { ok: false, code: 1, stdout: '', stderr: 'unexpected command' }
      },
    })

    expect(info.managedInstalled).toBe(true)
    expect(info.installScope).toBe('global')
    expect(info.installPrefix).toBe(globalPrefix)
    expect(info.managedVersion).toBe('2.41.1')
    expect(info.managedBinary).toBe(binPath)
    expect(inspectManagedCli(stateDir, 'doubao', platform)).toMatchObject({
      managedInstalled: true,
      installScope: 'global',
      managedVersion: '2.41.1',
    })

    const candidates = resolveCliCandidates({
      stateDir,
      env: { PATH: '' },
      homeDir: root,
      platform,
      execPath: join(root, 'node'),
      envBinKeys: [],
      binNamesWin32: ['doubao.exe', 'doubao.cmd'],
      binNamesPosix: ['doubao'],
    })
    expect(candidates.some(c => c.path === binPath)).toBe(true)

    const removed = await uninstallManagedCli(stateDir, 'doubao', {
      platform,
      runNpm: async (args) => {
        npmCalls.push([...args])
        expect(args).toEqual(['uninstall', '--global', '@bytedance/doubao-cli'])
        rmSync(binPath, { force: true })
        return { ok: true, code: 0, stdout: 'removed 1 package\n', stderr: '' }
      },
    })
    expect(removed.managedInstalled).toBe(false)
    expect(existsSync(binPath)).toBe(false)
  })

  it('falls back to ~/.npm-global when default global npm install fails with EACCES', async () => {
    const root = tempDir('superagent-ah-install-fallback-')
    const stateDir = join(root, 'state')
    const userPrefix = join(root, '.npm-global')
    const platform = process.platform
    const binPath = platform === 'win32'
      ? join(userPrefix, 'doubao.cmd')
      : join(userPrefix, 'bin', 'doubao')

    const info = await installManagedCli(stateDir, 'doubao', {
      platform,
      homeDir: root,
      runNpm: async (args) => {
        if (args[0] === 'install' && !args.includes('--prefix')) {
          return { ok: false, code: 1, stdout: '', stderr: 'npm ERR! Error: EACCES: permission denied' }
        }
        const prefixIdx = args.indexOf('--prefix')
        expect(prefixIdx).toBeGreaterThan(-1)
        expect(args[prefixIdx + 1]).toBe(userPrefix)
        const pkgDir = platform === 'win32'
          ? join(userPrefix, 'node_modules', '@bytedance', 'doubao-cli')
          : join(userPrefix, 'lib', 'node_modules', '@bytedance', 'doubao-cli')
        mkdirSync(pkgDir, { recursive: true })
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@bytedance/doubao-cli', version: '2.42.0' }))
        mkdirSync(join(binPath, '..'), { recursive: true })
        writeFileSync(binPath, platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 })
        return { ok: true, code: 0, stdout: 'added 1 package\n', stderr: '' }
      },
    })

    expect(info.managedInstalled).toBe(true)
    expect(info.installScope).toBe('user-local')
    expect(info.installPrefix).toBe(userPrefix)
    expect(info.managedBinary).toBe(binPath)

    const removed = await uninstallManagedCli(stateDir, 'doubao', {
      platform,
      runNpm: async (args) => {
        expect(args).toEqual(['uninstall', '--global', '--prefix', userPrefix, '@bytedance/doubao-cli'])
        rmSync(binPath, { force: true })
        return { ok: true, code: 0, stdout: 'removed 1 package\n', stderr: '' }
      },
    })
    expect(removed.managedInstalled).toBe(false)
  })

  it('rejects one-click npm install for standalone binary-only CLIs with an install hint', async () => {
    const stateDir = tempDir('superagent-ah-binary-')
    await expect(installManagedCli(stateDir, 'trae')).rejects.toThrow('traecli')
  })

  it('extracts semver, compares versions, and fetches latest npm versions non-blockingly', async () => {
    expect(extractSemver('codex-cli 0.174.0')).toBe('0.174.0')
    expect(extractSemver('2.1.220 (Claude Code)')).toBe('2.1.220')
    expect(isNewerVersion('codex-cli 0.174.0', '0.179.0')).toBe(true)
    expect(isNewerVersion('0.179.0', '0.179.0')).toBe(false)
    expect(isNewerVersion('0.180.0', '0.179.0')).toBe(false)

    const updates = await checkCliUpdates(['codex', 'claude-code'], {
      refresh: true,
      env: { npm_config_registry: 'https://registry.example.test' },
      fetchImpl: (async (url: string | URL | Request) => {
        const href = String(url)
        const version = href.includes('codex') ? '0.179.0' : '2.1.352'
        return new Response(JSON.stringify({ version }), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch,
    })
    expect(updates).toEqual({
      codex: { latestVersion: '0.179.0' },
      'claude-code': { latestVersion: '2.1.352' },
    })
  })
})

describe('AgentHost isolated Model Provider config', () => {
  it('writes isolated Codex, Claude Code, and CodeBuddy files, masks secrets, and syncs/clears env', () => {
    const stateDir = tempDir('superagent-ah-provider-cfg-')
    const env: NodeJS.ProcessEnv = {}

    const codex = saveAgentModelProviderConfig(stateDir, 'codex', {
      mode: 'provider',
      providerName: 'OpenAI Gateway',
      api: 'openai-responses',
      baseURL: 'https://gateway.example.com/v1/',
      apiKey: 'sk-secret-codex-123456',
      model: 'gpt-5.4',
      models: ['gpt-5.4', 'gpt-5.4-mini'],
    }, env)
    expect(codex.mode).toBe('provider')
    expect(codex.hasApiKey).toBe(true)
    expect(codex.apiKeyPreview).toBe('sk-s***456')
    expect(JSON.stringify(codex)).not.toContain('sk-secret-codex-123456')
    expect(env.DSH_SUPERAGENT_CODEX_HOME).toBe(codex.managedHome)
    expect(readFileSync(join(codex.managedHome, 'config.toml'), 'utf8')).toContain('https://gateway.example.com/v1')
    expect(JSON.parse(readFileSync(join(codex.managedHome, 'auth.json'), 'utf8'))).toEqual({ OPENAI_API_KEY: 'sk-secret-codex-123456' })

    // Updating without passing apiKey retains the stored secret
    const codexUpdated = saveAgentModelProviderConfig(stateDir, 'codex', {
      mode: 'provider',
      providerName: 'OpenAI Gateway',
      api: 'openai-responses',
      baseURL: 'https://gateway.example.com/v1',
      model: 'gpt-5.4-mini',
    }, env)
    expect(codexUpdated.hasApiKey).toBe(true)
    expect(JSON.parse(readFileSync(join(codex.managedHome, 'auth.json'), 'utf8'))).toEqual({ OPENAI_API_KEY: 'sk-secret-codex-123456' })

    const claude = saveAgentModelProviderConfig(stateDir, 'claude-code', {
      mode: 'provider',
      providerName: 'Anthropic Proxy',
      api: 'anthropic-messages',
      baseURL: 'https://claude-proxy.example.com/v1',
      apiKey: 'sk-ant-proxy-999999',
      model: 'claude-sonnet-4-5',
    }, env)
    expect(env.DSH_SUPERAGENT_CLAUDE_HOME).toBe(claude.managedHome)
    const claudeSettings = JSON.parse(readFileSync(join(claude.managedHome, 'settings.json'), 'utf8'))
    expect(claudeSettings.env).toEqual({
      ANTHROPIC_BASE_URL: 'https://claude-proxy.example.com',
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-proxy-999999',
      ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    })

    const cb = saveAgentModelProviderConfig(stateDir, 'codebuddy', {
      mode: 'provider',
      providerName: 'DeepSeek',
      api: 'openai-completions',
      baseURL: 'https://api.deepseek.com/v1',
      apiKey: 'sk-ds-key-888888',
      model: 'deepseek-chat',
    }, env)
    expect(env.DSH_SUPERAGENT_CODEBUDDY_HOME).toBe(cb.managedHome)
    const cbModels = JSON.parse(readFileSync(join(cb.managedHome, 'models.json'), 'utf8'))
    expect(cbModels.models[0]).toMatchObject({
      id: 'deepseek-chat',
      url: 'https://api.deepseek.com/v1/chat/completions',
      apiKey: 'sk-ds-key-888888',
    })

    // Switching codex back to CLI native mode removes DSH_SUPERAGENT_CODEX_HOME
    saveAgentModelProviderConfig(stateDir, 'codex', { mode: 'cli' }, env)
    expect(env.DSH_SUPERAGENT_CODEX_HOME).toBeUndefined()
    expect(getAgentModelProviderView(stateDir, 'codex', env).mode).toBe('cli')

    // Re-syncing from disk restores active homes only
    const freshEnv: NodeJS.ProcessEnv = { DSH_SUPERAGENT_CODEX_HOME: '/custom/external/codex' }
    syncAgentHostManagedHomes(stateDir, freshEnv)
    expect(freshEnv.DSH_SUPERAGENT_CODEX_HOME).toBe('/custom/external/codex')
    expect(freshEnv.DSH_SUPERAGENT_CLAUDE_HOME).toBe(claude.managedHome)
    expect(freshEnv.DSH_SUPERAGENT_CODEBUDDY_HOME).toBe(cb.managedHome)
  })

  it('writes isolated OpenCode, Qwen Code, Gemini CLI, and Kimi Code provider files with masked previews', () => {
    const stateDir = tempDir('superagent-ah-provider-more-')
    const env: NodeJS.ProcessEnv = {}

    const oc = saveAgentModelProviderConfig(stateDir, 'opencode', {
      mode: 'provider',
      providerName: 'OpenRouter',
      api: 'openai-completions',
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-secret-111222',
      model: 'deepseek/deepseek-r1',
      models: ['deepseek/deepseek-r1', 'qwen/qwen3-coder'],
    }, env)
    expect(env.DSH_SUPERAGENT_OPENCODE_HOME).toBe(oc.managedHome)
    expect(JSON.stringify(oc.previewFiles)).not.toContain('sk-or-secret-111222')
    const ocJson = JSON.parse(readFileSync(join(oc.managedHome, 'opencode.json'), 'utf8'))
    expect(ocJson.model).toBe('openrouter/deepseek/deepseek-r1')
    expect(ocJson.provider.openrouter).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      options: { baseURL: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-secret-111222' },
    })
    expect(summarizeAgentModelProvider(stateDir, 'opencode')).toMatchObject({
      mode: 'provider',
      effectiveModel: 'openrouter/deepseek/deepseek-r1',
      effectiveModels: ['openrouter/deepseek/deepseek-r1', 'openrouter/qwen/qwen3-coder'],
    })

    const qw = saveAgentModelProviderConfig(stateDir, 'qwen', {
      mode: 'provider',
      providerName: 'DashScope',
      api: 'openai-completions',
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-qwen-secret-333444',
      model: 'qwen3-coder-plus',
    }, env)
    expect(env.DSH_SUPERAGENT_QWEN_HOME).toBe(qw.managedHome)
    expect(JSON.stringify(qw.previewFiles)).not.toContain('sk-qwen-secret-333444')
    const qwSettings = JSON.parse(readFileSync(join(qw.managedHome, 'settings.json'), 'utf8'))
    expect(qwSettings.security.auth.selectedType).toBe('openai')
    expect(qwSettings.model.name).toBe('qwen3-coder-plus')
    expect(readFileSync(join(qw.managedHome, '.env'), 'utf8')).toContain('OPENAI_API_KEY="sk-qwen-secret-333444"')

    const gm = saveAgentModelProviderConfig(stateDir, 'gemini', {
      mode: 'provider',
      providerName: 'Gemini Proxy',
      api: 'gemini-api',
      baseURL: 'https://gemini-gw.example.com',
      apiKey: 'AIza-secret-555666',
      model: 'gemini-2.5-pro',
    }, env)
    expect(env.DSH_SUPERAGENT_GEMINI_HOME).toBe(gm.managedHome)
    expect(JSON.stringify(gm.previewFiles)).not.toContain('AIza-secret-555666')
    const gmSettings = JSON.parse(readFileSync(join(gm.managedHome, '.gemini', 'settings.json'), 'utf8'))
    expect(gmSettings).toEqual({
      security: { auth: { selectedType: 'gemini-api-key' } },
      model: { name: 'gemini-2.5-pro' },
    })
    expect(readFileSync(join(gm.managedHome, '.gemini', '.env'), 'utf8')).toContain('GOOGLE_GEMINI_BASE_URL="https://gemini-gw.example.com"')

    const km = saveAgentModelProviderConfig(stateDir, 'kimi', {
      mode: 'provider',
      providerName: 'Moonshot GW',
      api: 'openai-completions',
      baseURL: 'https://api.moonshot.cn/v1',
      apiKey: 'sk-kimi-secret-777888',
      model: 'kimi-k2-thinking',
    }, env)
    expect(env.DSH_SUPERAGENT_KIMI_HOME).toBe(km.managedHome)
    expect(JSON.stringify(km.previewFiles)).not.toContain('sk-kimi-secret-777888')
    const kmToml = readFileSync(join(km.managedHome, 'config.toml'), 'utf8')
    expect(kmToml).toContain('default_model = "moonshot-gw/kimi-k2-thinking"')
    expect(kmToml).toContain('[providers.moonshot-gw]')
    expect(kmToml).toContain('api_key = "sk-kimi-secret-777888"')
  })

  it('fetches upstream models for OpenAI, Anthropic, and Gemini APIs and reuses saved secrets', async () => {
    const stateDir = tempDir('superagent-ah-fetch-models-')
    const env: NodeJS.ProcessEnv = {}
    saveAgentModelProviderConfig(stateDir, 'opencode', {
      mode: 'provider',
      providerName: 'OpenRouter',
      api: 'openai-completions',
      baseURL: 'https://api.example.test/v1',
      apiKey: 'sk-saved-secret-999',
      model: 'initial-model',
    }, env)

    const seenAuth: string[] = []
    const openai = await fetchAgentModelProviderModels(stateDir, 'opencode', {
      api: 'openai-completions',
      baseURL: 'https://api.example.test/v1',
    }, (async (url: string | URL | Request, init?: RequestInit) => {
      seenAuth.push(String((init?.headers as Record<string, string>)?.authorization ?? ''))
      expect(String(url)).toBe('https://api.example.test/v1/models')
      return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'deepseek-r1' }, { id: 'gpt-5.4' }] }), { status: 200 })
    }) as typeof fetch)
    expect(seenAuth).toEqual(['Bearer sk-saved-secret-999'])
    expect(openai.models).toEqual(['gpt-5.4', 'deepseek-r1'])

    const gemini = await fetchAgentModelProviderModels(stateDir, 'gemini', {
      api: 'gemini-api',
      baseURL: 'https://gemini.example.test',
      apiKey: 'AIza-test-key',
    }, (async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://gemini.example.test/v1beta/models')
      expect((init?.headers as Record<string, string>)?.['x-goog-api-key']).toBe('AIza-test-key')
      return new Response(JSON.stringify({ models: [{ name: 'models/gemini-2.5-pro' }, { name: 'models/gemini-2.5-flash' }] }), { status: 200 })
    }) as typeof fetch)
    expect(gemini.models).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash'])

    // Error messages never leak API keys
    await expect(fetchAgentModelProviderModels(stateDir, 'claude-code', {
      api: 'anthropic-messages',
      baseURL: 'https://bad.example.test',
      apiKey: 'sk-never-leak-me',
    }, (async () => new Response('invalid key sk-never-leak-me', { status: 401 })) as typeof fetch))
      .rejects.toThrow(/HTTP 401.*\[redacted\]/)
  })
})

describe('AgentHost Web API for install, model-provider, and auth terminal SSE', () => {
  it('exposes install, model-provider, and interactive auth terminal SSE endpoints', async () => {
    const root = tempDir('superagent-ah-web-actions-')
    const stateDir = join(root, 'state')
    const configPath = join(root, 'config.json')
    writeAgentHostConfig({ stateDir, servers: [] }, configPath)

    // Stage a fake doubao executable in managed-cli so auth/start resolves it cleanly
    const fakeBin = join(stateDir, 'managed-cli', 'doubao', process.platform === 'win32' ? 'doubao.cmd' : 'bin/doubao')
    mkdirSync(join(fakeBin, '..'), { recursive: true })
    writeFileSync(fakeBin, process.platform === 'win32'
      ? '@echo off\r\nif "%~1"=="--version" echo doubao 2.41.1\r\nif "%~1"=="--help" echo   acp serve / --acp\r\n'
      : '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "doubao 2.41.1"; else echo "  acp serve / --acp"; fi\n', { mode: 0o755 })

    const ptyInputs: string[] = []
    let ptyDataHandler: ((data: string) => void) | undefined
    let ptyExitHandler: ((e: { exitCode: number; signal: number }) => void) | undefined
    let refreshCount = 0

    const server = startAgentHostWeb(configPath, { host: '127.0.0.1', port: 0 }, {
      start: async () => {},
      restart: async () => {},
      stop: async () => {},
      afterStop: () => {},
      executionError: () => undefined,
      workspaceStateDir: () => stateDir,
      refreshProviders: async () => { refreshCount += 1 },
    }, {
      authOptions: {
        spawnPty: (() => ({
          onData(fn: (data: string) => void) { ptyDataHandler = fn; setTimeout(() => fn('Scan QR at https://doubao.com/login\r\n'), 15); return { dispose() {} } },
          onExit(fn: (e: { exitCode: number; signal: number }) => void) { ptyExitHandler = fn; return { dispose() {} } },
          write(data: string) { ptyInputs.push(data); if (data === 'done\r') setTimeout(() => ptyExitHandler?.({ exitCode: 0, signal: 0 }), 15) },
          resize() {},
          kill() { ptyExitHandler?.({ exitCode: 0, signal: 0 }) },
        })) as never,
      },
    })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const { port } = server.address() as { port: number }
    const base = `http://127.0.0.1:${port}`

    try {
      // 1. HTML includes all new management dialogs
      const html = await fetch(`${base}/`).then(r => r.text())
      expect(html).toContain('id="providerModelDialog"')
      expect(html).toContain('id="authTerminalDialog"')
      expect(html).toContain('id="modelTestDialog"')

      // 2. Model Provider GET & PUT
      const pmGet = await fetch(`${base}/api/providers/codex/model-provider`).then(r => r.json())
      expect(pmGet).toMatchObject({ providerId: 'codex', supported: true, mode: 'cli' })

      const pmPut = await fetch(`${base}/api/providers/codex/model-provider`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'provider',
          providerName: 'TestGW',
          api: 'openai-responses',
          baseURL: 'https://gw.test.local/v1',
          apiKey: 'sk-test-123456789',
          model: 'gpt-5.4',
        }),
      }).then(r => r.json())
      expect(pmPut.ok).toBe(true)
      expect(pmPut.config.mode).toBe('provider')
      expect(pmPut.config.apiKeyPreview).toBe('sk-t***789')
      expect(pmPut.config.previewFiles.length).toBe(3)

      // Restore codex back to cli so process.env isn't polluted for other tests
      await fetch(`${base}/api/providers/codex/model-provider`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'cli' }),
      })
      expect(refreshCount).toBeGreaterThanOrEqual(2)

      // 3. Auth terminal SSE start -> stream -> input -> exit
      const authStart = await fetch(`${base}/api/providers/doubao/auth/start`, { method: 'POST' }).then(r => r.json())
      expect(authStart).toMatchObject({ ok: true })
      expect(authStart.sessionId).toMatch(/^[0-9a-f-]{36}$/i)
      expect(authStart.instructions).toContain('二维码')

      const streamRes = await fetch(`${base}/api/providers/doubao/auth/${authStart.sessionId}/stream`)
      expect(streamRes.status).toBe(200)
      const reader = streamRes.body!.getReader()
      const decoder = new TextDecoder()

      await fetch(`${base}/api/providers/doubao/auth/${authStart.sessionId}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: 'done\r' }),
      })

      let sseText = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        sseText += decoder.decode(value, { stream: true })
      }
      expect(ptyInputs).toContain('done\r')
      expect(sseText).toContain('https://doubao.com/login')
      expect(sseText).toContain('"type":"exit"')

      // 4. Bundled xterm assets served locally without external CDN
      const xtermRes = await fetch(`${base}/assets/xterm.js`)
      expect(xtermRes.status).toBe(200)
      expect((await xtermRes.text()).length).toBeGreaterThan(100_000)
      expect((await fetch(`${base}/assets/xterm-addon-fit.js`)).status).toBe(200)
      expect((await fetch(`${base}/assets/xterm.css`)).status).toBe(200)

      // 5. WebSocket auth terminal (same protocol as SuperAgent Studio)
      const wsEvents: Array<Record<string, unknown>> = []
      await new Promise<void>((resolveWs, rejectWs) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/auth-terminal/doubao`)
        ws.addEventListener('error', () => rejectWs(new Error('WebSocket error')))
        ws.addEventListener('message', event => {
          const msg = JSON.parse(String(event.data)) as Record<string, unknown>
          wsEvents.push(msg)
          if (msg.type === 'ready') {
            ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 36 }))
            ws.send(JSON.stringify({ type: 'input', data: 'done\r' }))
          } else if (msg.type === 'exit') {
            ws.close(1000)
            resolveWs()
          }
        })
      })
      expect(wsEvents.some(e => e.type === 'ready' && String(e.instructions).includes('二维码'))).toBe(true)
      expect(wsEvents.some(e => e.type === 'output' && String(e.data).includes('https://doubao.com/login'))).toBe(true)
      expect(wsEvents.some(e => e.type === 'exit' && e.exitCode === 0)).toBe(true)
    } finally {
      server.close()
      server.closeAllConnections()
    }
  })
})
