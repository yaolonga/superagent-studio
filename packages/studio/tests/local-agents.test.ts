import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { layout } from '../src/server/infra/config.js'
import {
  CLAUDE_ENV_BIN,
  CLAUDE_ENV_HOME,
  createClaudeCodeAgentAdapter,
  normalizeClaudeBaseUrl,
  parseClaudeVersion,
} from '../src/server/services/local-agents/adapters/claude-code/adapter.js'
import {
  createCodexAgentAdapter,
  isWindowsMountPath,
  parseCodexVersion,
} from '../src/server/services/local-agents/adapters/codex/adapter.js'
import {
  createAgentRuntimeRegistry,
  renderAgentsEnvFile,
} from '../src/server/services/local-agents/registry.js'
import type { LocalAgentRuntimeDeps } from '../src/server/services/local-agents/types.js'

const tempRoots: string[] = []

function makeHarness(
  opts: {
    usesWsl?: boolean
    systemBins?: Record<
      string,
      {
        realpath?: string
        versionRes?: { ok: boolean; code: number; stdout: string; stderr: string }
        loginRes?: { ok: boolean; code: number; stdout: string; stderr: string }
      }
    >
    npmLatestVersion?: string
    failNextNpmInstall?: boolean
    installedStagingBroken?: boolean
  } = {},
) {
  const hostRoot = mkdtempSync(join(tmpdir(), 'superagent-studio-local-agents-'))
  tempRoots.push(hostRoot)
  const posixRoot = '/runtime-root'
  const runtimeHome = '/home/tester'
  const paths = layout(posixRoot)

  const toHost = (p: string): string => {
    const clean = posix.normalize(p)
    if (clean === posixRoot) return hostRoot
    if (clean.startsWith(`${posixRoot}/`)) return join(hostRoot, clean.slice(posixRoot.length + 1))
    if (clean === runtimeHome || clean.startsWith(`${runtimeHome}/`)) {
      return join(hostRoot, '__home__', clean.slice(runtimeHome.length))
    }
    return join(hostRoot, '__fs__', clean.replace(/^\/+/, ''))
  }

  const ensureHostFile = (p: string, content: string) => {
    const target = toHost(p)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }

  mkdirSync(toHost(paths.node), { recursive: true })
  ensureHostFile(posix.join(paths.node, 'bin', 'node'), '#!/bin/sh\n')
  ensureHostFile(posix.join(paths.node, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), '// mock npm\n')

  const systemBins = opts.systemBins ?? {}
  for (const binPath of Object.keys(systemBins)) {
    if (!isWindowsMountPath(binPath)) {
      ensureHostFile(binPath, '#!/bin/sh\n')
    }
  }

  const execCalls: Array<{ cmd: string; args: string[]; env?: Record<string, string | undefined> }> = []
  let latestVer = opts.npmLatestVersion ?? '0.45.0'
  let nextInstallFails = Boolean(opts.failNextNpmInstall)
  let stagingBroken = Boolean(opts.installedStagingBroken)
  const managedVersions = new Map<string, string>()
  const providers: Array<{
    name: string
    displayName: string
    baseURL: string | null
    apiKeyEnv: string | null
    api: string
    models: string[]
    keyConfigured?: boolean
  }> = [
    {
      name: 'my-relay',
      displayName: 'My Relay',
      baseURL: 'https://relay.example.com/v1',
      apiKeyEnv: 'MY_RELAY_API_KEY',
      api: 'openai-responses',
      models: ['gpt-5-codex', 'o4-mini'],
      keyConfigured: true,
    },
    {
      name: 'claude-relay',
      displayName: 'Claude Relay',
      baseURL: 'https://claude.example.com',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      api: 'anthropic-messages',
      models: ['claude-sonnet-4'],
      keyConfigured: true,
    },
  ]
  const secrets: Record<string, string> = {
    MY_RELAY_API_KEY: 'sk-relay-v1',
    ANTHROPIC_API_KEY: 'sk-ant-v1',
  }

  const deps: LocalAgentRuntimeDeps = {
    paths,
    runtimeHome,
    usesWsl: opts.usesWsl ?? true,
    proxyEnv: () => ({}),
    exists: (p) => existsSync(toHost(p)),
    readText: (p) => readFileSync(toHost(p), 'utf8'),
    readJson: (p) => {
      try {
        return JSON.parse(readFileSync(toHost(p), 'utf8'))
      } catch {
        return undefined
      }
    },
    writeText: (p, content) => ensureHostFile(p, content),
    writeTextAtomic: (p, content) => ensureHostFile(p, content),
    chmod: () => {},
    mkdir: (p) => mkdirSync(toHost(p), { recursive: true }),
    listProviders: () =>
      providers.map((p) => ({ ...p, keyConfigured: Boolean(p.apiKeyEnv && secrets[p.apiKeyEnv]) })),
    readProviderSecret: (envName) => secrets[envName] ?? null,
    moveDir: async (from, to) => {
      const target = toHost(to)
      mkdirSync(dirname(target), { recursive: true })
      renameSync(toHost(from), target)
      for (const [bin, ver] of [...managedVersions.entries()]) {
        if (bin.startsWith(`${from}/`)) {
          managedVersions.delete(bin)
          managedVersions.set(posix.join(to, bin.slice(from.length + 1)), ver)
        }
      }
    },
    removeTree: async (p) => {
      rmSync(toHost(p), { recursive: true, force: true })
      for (const key of [...managedVersions.keys()]) {
        if (key === p || key.startsWith(`${p}/`)) managedVersions.delete(key)
      }
    },
    listDirNames: (dir) => {
      try {
        return readdirSync(toHost(dir), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      } catch {
        return []
      }
    },
    run: async (cmd, args, _timeout, env) => {
      execCalls.push({ cmd, args: [...args], env })

      if (cmd === 'readlink' && args[0] === '-f') {
        const target = args[2] ?? ''
        const spec = systemBins[target]
        return { ok: true, code: 0, stdout: spec?.realpath ?? target, stderr: '' }
      }

      if (cmd === 'which' && args[0] === '-a') {
        const targetName = args[1] ?? ''
        const list = Object.keys(systemBins).filter((p) => {
          const base = posix.basename(p)
          return base === targetName || base.startsWith(`${targetName}-`)
        })
        return { ok: list.length > 0, code: list.length > 0 ? 0 : 1, stdout: list.join('\n'), stderr: '' }
      }

      if (cmd === posix.join(paths.node, 'bin', 'node') && args[0]?.endsWith('npm-cli.js')) {
        if (
          args[1] === 'view' &&
          (args[2] === '@openai/codex' || args[2] === '@anthropic-ai/claude-code') &&
          args[3] === 'version'
        ) {
          return { ok: true, code: 0, stdout: `${latestVer}\n`, stderr: '' }
        }
        if (args[1] === 'install') {
          const pkgArg = args.find((a) => a.startsWith('@')) ?? '@openai/codex@latest'
          const binName = pkgArg.startsWith('@anthropic-ai/claude-code') ? 'claude' : 'codex'
          if (nextInstallFails) {
            nextInstallFails = false
            return { ok: false, code: 1, stdout: '', stderr: `ERR! network timeout fetching ${pkgArg}` }
          }
          const prefixIdx = args.indexOf('--prefix')
          const prefix = prefixIdx >= 0 ? args[prefixIdx + 1] : ''
          if (prefix) {
            const bin = posix.join(prefix, 'bin', binName)
            ensureHostFile(bin, '#!/usr/bin/env node\n')
            managedVersions.set(bin, stagingBroken ? 'BROKEN' : latestVer)
            stagingBroken = false
          }
          return { ok: true, code: 0, stdout: 'added 1 package', stderr: '' }
        }
      }

      const managedVer = managedVersions.get(cmd)
      if (managedVer !== undefined) {
        const binBase = posix.basename(cmd)
        if (args[0] === '--version') {
          if (managedVer === 'BROKEN') {
            return {
              ok: false,
              code: 1,
              stdout: '',
              stderr:
                binBase === 'claude'
                  ? 'Error: Cannot find module @anthropic-ai/claude-code'
                  : 'Error: Missing optional dependency @openai/codex-linux-x64',
            }
          }
          const versionLine =
            binBase === 'claude' ? `${managedVer} (Claude Code)\n` : `codex-cli ${managedVer}\n`
          return { ok: true, code: 0, stdout: versionLine, stderr: '' }
        }
        if (binBase === 'codex' && args[0] === 'login' && args[1] === 'status') {
          const codexHome = env?.CODEX_HOME || posix.join(runtimeHome, '.codex')
          const authPath = toHost(posix.join(codexHome, 'auth.json'))
          const hasAuth = existsSync(authPath)
          if (!hasAuth) return { ok: false, code: 1, stdout: '', stderr: 'Not logged in' }
          const authJson = JSON.parse(readFileSync(authPath, 'utf8'))
          if (authJson.auth_mode === 'apikey' && authJson.OPENAI_API_KEY) {
            return { ok: true, code: 0, stdout: '', stderr: 'API key configured - ***\n' }
          }
          if (authJson.auth_mode || authJson.tokens) {
            return { ok: true, code: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' }
          }
          return { ok: false, code: 1, stdout: '', stderr: 'Not logged in' }
        }
        if (binBase === 'claude' && args[0] === 'auth' && args[1] === 'status') {
          const claudeDir = env?.CLAUDE_CONFIG_DIR || posix.join(runtimeHome, '.claude')
          const credPath = toHost(posix.join(claudeDir, '.credentials.json'))
          if (existsSync(credPath)) {
            const credJson = JSON.parse(readFileSync(credPath, 'utf8'))
            if (credJson.claudeAiOauth?.accessToken) {
              return {
                ok: true,
                code: 0,
                stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
                stderr: '',
              }
            }
          }
          return {
            ok: false,
            code: 1,
            stdout: JSON.stringify({ loggedIn: false }),
            stderr: '',
          }
        }
      }

      const sysSpec = systemBins[cmd]
      if (sysSpec) {
        const isClaude = posix.basename(cmd) === 'claude'
        if (args[0] === '--version') {
          return (
            sysSpec.versionRes ?? {
              ok: true,
              code: 0,
              stdout: isClaude ? '2.1.12 (Claude Code)\n' : 'codex-cli 0.42.0\n',
              stderr: '',
            }
          )
        }
        if (!isClaude && args[0] === 'login' && args[1] === 'status') {
          return (
            sysSpec.loginRes ?? {
              ok: true,
              code: 0,
              stdout: 'Logged in using ChatGPT\n',
              stderr: '',
            }
          )
        }
        if (isClaude && args[0] === 'auth' && args[1] === 'status') {
          return (
            sysSpec.loginRes ?? {
              ok: true,
              code: 0,
              stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
              stderr: '',
            }
          )
        }
      }

      return { ok: false, code: 127, stdout: '', stderr: `${cmd}: command not found` }
    },
  }

  const codexAdapter = createCodexAgentAdapter(deps)
  const claudeAdapter = createClaudeCodeAgentAdapter(deps)
  const registry = createAgentRuntimeRegistry(deps, [codexAdapter, claudeAdapter])

  return {
    hostRoot,
    paths,
    runtimeHome,
    deps,
    adapter: codexAdapter,
    claudeAdapter,
    registry,
    execCalls,
    toHost,
    ensureHostFile,
    setLatestVersion: (v: string) => {
      latestVer = v
    },
    setFailNextInstall: (flag: boolean) => {
      nextInstallFails = flag
    },
    providers,
    secrets,
  }
}

afterEach(() => {
  while (tempRoots.length) {
    const dir = tempRoots.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

it('stores portable Codex defaults separately from existing native settings and rejects stale or node-specific writes', () => {
  const { registry, deps, paths, ensureHostFile, execCalls } = makeHarness()
  const native = { localAgents: { codex: { authMode: 'provider', providerName: 'my-relay', model: 'native-model' } } }
  ensureHostFile(paths.configFile, JSON.stringify(native))

  const { snapshot: empty } = registry.executionDefaults('codex')
  expect(empty.values).toEqual({})
  const saved = registry.saveExecutionDefaults('codex', empty.revision, { model: 'portable-model', reasoningEffort: 'high' })
  expect(registry.executionDefaults('codex').snapshot).toEqual(saved)
  expect(deps.readJson(paths.configFile)).toEqual(native)
  expect(execCalls).toHaveLength(0)

  expect(() => registry.saveExecutionDefaults('codex', empty.revision, {})).toThrow('重新打开配置')
  for (const values of [{ providerName: 'my-relay' }, { model: '/home/tester/models/codex' }]) {
    expect(() => registry.saveExecutionDefaults('codex', saved.revision, values)).toThrow()
  }
  expect(registry.executionDefaults('codex').snapshot).toEqual(saved)
})

describe('local-agent discovery', () => {
  it('uses the first validated CLI per agent at startup and reserves account checks for management', async () => {
    const { registry, execCalls, deps, paths } = makeHarness({ systemBins: {
      '/broken/codex': { versionRes: { ok: false, code: 1, stdout: '', stderr: 'broken' } },
      '/usr/bin/codex': {}, '/usr/bin/claude': {}, '/opt/bin/codex': {}, '/opt/bin/claude': {},
    } })
    const overrides = { DSH_SUPERAGENT_CODEX_HOME: '/project/codex', [CLAUDE_ENV_HOME]: '/project/claude' }
    expect(await registry.resolveProfileEnv(overrides)).toEqual({
      ...overrides, DSH_SUPERAGENT_CODEX_BIN: '/usr/bin/codex', [CLAUDE_ENV_BIN]: '/usr/bin/claude',
    })
    expect(deps.readText!(paths.agentsEnvFile)).not.toContain('/project/')
    const versions = () => execCalls.filter(c => c.args[0] === '--version').map(c => c.cmd).sort()
    const statuses = () => execCalls.filter(c => c.args[1] === 'status').map(c => c.cmd).sort()
    expect(versions()).toEqual(['/broken/codex', '/usr/bin/claude', '/usr/bin/codex'])
    expect(statuses()).toEqual([])

    execCalls.length = 0
    await registry.list()
    expect(versions()).toEqual(expect.arrayContaining(['/opt/bin/claude', '/opt/bin/codex']))
    expect(statuses()).toEqual(['/usr/bin/claude', '/usr/bin/codex'])
  })

  it('reports update-check capability for dedicated CLI adapters', async () => {
    const { registry } = makeHarness({ systemBins: { '/usr/bin/codex': {}, '/usr/bin/claude': {} } })
    const { agents } = await registry.list()
    expect(agents.map((agent) => [agent.id, agent.capabilities.supportsUpdateCheck])).toEqual([
      ['codex', true],
      ['claude-code', true],
    ])
  })

  it('keeps detection read-only across credential changes and provider removal until explicitly applied', async () => {
    const harness = makeHarness({ systemBins: { '/usr/bin/codex': {}, '/usr/bin/claude': {} } })
    const { registry, deps, providers, secrets, paths } = harness
    await registry.configure('codex', { authMode: 'provider', providerName: 'my-relay' })
    await registry.configure('claude-code', { authMode: 'provider', providerName: 'claude-relay' })
    const writes = vi.spyOn(deps, 'writeText')
    const mkdir = vi.spyOn(deps, 'mkdir')
    const chmod = vi.spyOn(deps, 'chmod')
    secrets.MY_RELAY_API_KEY = 'rotated-codex'
    secrets.ANTHROPIC_API_KEY = 'rotated-claude'
    for (let pass = 0; pass < 10; pass++) {
      const { agents } = await registry.list()
      expect(agents).toHaveLength(2)
      for (const agent of agents) {
        expect(agent.available).toBe(true)
        expect(agent.auth.detail).toContain('重新保存')
        expect(agent.modelConfig.configSyncedAt).toBeNull()
      }
    }
    await registry.resolveProfileEnv(null, { syncFile: false })
    await registry.get('codex', { checkUpdate: true })
    await registry.get('claude-code', { checkUpdate: true })
    expect(writes).not.toHaveBeenCalled()
    expect(mkdir).not.toHaveBeenCalled()
    expect(chmod).not.toHaveBeenCalled()
    await registry.resolveProfileEnv(null, { syncFile: true })
    const codexPath = posix.join(paths.agentsDir, 'codex', 'home', 'auth.json')
    const claudePath = posix.join(paths.agentsDir, 'claude-code', 'home', 'settings.json')
    expect(deps.readJson(codexPath).OPENAI_API_KEY).toBe('rotated-codex')
    expect(deps.readJson(claudePath).env.ANTHROPIC_API_KEY).toBe('rotated-claude')

    providers.length = 0
    writes.mockClear()
    for (const agent of (await registry.list()).agents) {
      if (agent.modelConfig.modelSource === 'provider') expect(agent.modelConfig.providerReady).toBe(false)
      if (agent.id === 'codebuddy') expect(agent.auth.status).toBe('unknown')
    }
    expect(writes).not.toHaveBeenCalled()
    await registry.syncFromProviders()
    expect(deps.readJson(codexPath)).toEqual({})
    expect(deps.readJson(claudePath)).toEqual({})
  })

  it('keeps the entire catalog visible on per-agent failure and retries on the next refresh', async () => {
    const { registry, adapter, deps, paths } = makeHarness({ systemBins: { '/usr/bin/claude': {} } })
    vi.spyOn(adapter, 'probe').mockRejectedValueOnce(new Error('private command output'))
    const { agents } = await registry.list()
    expect(agents[0]).toMatchObject({ id: 'codex', available: false, probeFailed: true })
    expect(agents[0].error).toContain('检测失败')
    expect(agents[0].error).not.toContain('private command output')
    expect(agents[1]).toMatchObject({ id: 'claude-code', available: true })
    expect((await registry.list()).agents[0]).toMatchObject({ available: false, error: null })
    expect(deps.exists(paths.agentsEnvFile)).toBe(false)
  })

  it('preserves the applied environment when a partial probe cannot confirm an installed agent', async () => {
    const { registry, adapter, deps, paths } = makeHarness()
    await registry.install('codex')
    await registry.configure('codex', { authMode: 'provider', providerName: 'my-relay' })
    const previous = deps.readText!(paths.agentsEnvFile)
    expect(previous).toContain('export DSH_SUPERAGENT_CODEX_HOME=')
    vi.spyOn(adapter, 'probe').mockRejectedValueOnce(new Error('probe failed'))
    const { agents } = await registry.list()
    await expect(registry.syncAgentsEnvFile(agents)).rejects.toThrow('保留原有智能体环境配置')
    expect(deps.readText!(paths.agentsEnvFile)).toBe(previous)
  })

  it.each(['codex', 'claude-code'])('keeps %s paths on temporary version check failure', async (id) => {
    const { registry, deps, paths } = makeHarness()
    const installed = await registry.install(id)
    const previous = deps.readText!(paths.agentsEnvFile)
    const run = deps.run
    deps.run = (cmd, args, ...options) =>
      cmd === installed.binPath && args[0] === '--version'
        ? Promise.resolve({ ok: false, code: 1, stdout: '', stderr: 'timed out' })
        : run(cmd, args, ...options)
    expect((await registry.get(id)).probeFailed).toBe(true)
    await expect(registry.resolveProfileEnv()).rejects.toThrow('检测失败')
    await expect(registry.syncAgentsEnvFile()).rejects.toThrow('检测失败')
    expect(deps.readText!(paths.agentsEnvFile)).toBe(previous)
  })
})

describe('Local Agent Runtime Manager (Codex CLI)', () => {
  it('rejects WSL /mnt/ Windows wrappers and fake codex binaries missing @openai/codex-linux-x64', async () => {
    const h = makeHarness({
      usesWsl: true,
      systemBins: {
        '/mnt/c/Users/winuser/AppData/Roaming/npm/codex': {},
        '/usr/local/bin/codex-mnt-symlink': {
          realpath: '/mnt/d/nodejs/codex',
        },
        '/usr/local/bin/codex': {
          versionRes: {
            ok: false,
            code: 1,
            stdout: '',
            stderr:
              'Error: Missing optional dependency @openai/codex-linux-x64. Make sure the native binary is installed.',
          },
        },
      },
    })

    expect(isWindowsMountPath('/mnt/c/Users/test/codex')).toBe(true)
    expect(parseCodexVersion(false, '', 'Missing optional dependency @openai/codex-linux-x64').valid).toBe(
      false,
    )

    const outcome = await h.registry.get('codex')
    expect(outcome.available).toBe(false)
    expect(outcome.source).toBe('none')
    expect(outcome.binPath).toBeNull()
    expect(outcome.env.DSH_SUPERAGENT_CODEX_BIN).toBeNull()
    expect(outcome.systemCandidatesChecked).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '/mnt/c/Users/winuser/AppData/Roaming/npm/codex', usable: false }),
        expect.objectContaining({
          path: '/usr/local/bin/codex-mnt-symlink',
          resolvedPath: '/mnt/d/nodejs/codex',
          usable: false,
        }),
        expect.objectContaining({
          path: '/usr/local/bin/codex',
          usable: false,
          reason: expect.stringContaining('@openai/codex-linux-x64'),
        }),
      ]),
    )
    // Cross-Windows /mnt paths must never even be executed as Linux binaries.
    expect(h.execCalls.some((c) => c.cmd.startsWith('/mnt/'))).toBe(false)

    const resolvedEnv = await h.registry.resolveProfileEnv()
    expect(resolvedEnv.DSH_SUPERAGENT_CODEX_BIN).toBeUndefined()
    expect(readFileSync(h.toHost(h.paths.agentsEnvFile), 'utf8')).toBe(renderAgentsEnvFile({}, [], [
      ...h.adapter.injectedEnvKeys, ...h.claudeAdapter.injectedEnvKeys,
    ]))
  })

  it('prefers verified native system codex, blocks duplicate toolchain install, and sets DSH_SUPERAGENT_CODEX_BIN', async () => {
    const h = makeHarness({
      usesWsl: true,
      systemBins: {
        '/mnt/c/Users/win/AppData/Roaming/npm/codex': {},
        '/usr/local/bin/codex': {
          versionRes: { ok: true, code: 0, stdout: 'codex-cli 0.42.0\n', stderr: '' },
          loginRes: { ok: true, code: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' },
        },
      },
    })
    h.ensureHostFile(
      posix.join(h.runtimeHome, '.codex', 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt' }),
    )

    const outcome = await h.registry.get('codex')
    expect(outcome.available).toBe(true)
    expect(outcome.source).toBe('system')
    expect(outcome.binPath).toBe('/usr/local/bin/codex')
    expect(outcome.version).toBe('0.42.0')
    expect(outcome.managedInstalled).toBe(false)
    expect(outcome.auth.status).toBe('logged_in')
    expect(outcome.auth.envStripNote).toContain('OPENAI_API_KEY')

    await expect(h.registry.install('codex')).rejects.toThrow(/禁止重复安装/)
    expect(existsSync(h.toHost(posix.join(h.paths.toolchain, 'codex')))).toBe(false)

    const resolvedEnv = await h.registry.resolveProfileEnv()
    expect(resolvedEnv).toEqual({ DSH_SUPERAGENT_CODEX_BIN: '/usr/local/bin/codex' })
    const sysAgentsEnv = readFileSync(h.toHost(h.paths.agentsEnvFile), 'utf8')
    expect(sysAgentsEnv).toContain("export DSH_SUPERAGENT_CODEX_BIN='/usr/local/bin/codex'")
    // 系统路径已有时不应向 PATH 额外追加托管 toolchain 目录。
    expect(sysAgentsEnv).not.toContain(posix.join(h.paths.toolchain, 'codex'))
  })

  it('installs into toolchain/codex when system codex is absent or unusable, and handles upgrade & uninstall safely', async () => {
    const h = makeHarness({
      usesWsl: true,
      systemBins: {
        '/mnt/c/Users/win/codex': {},
      },
      npmLatestVersion: '0.44.0',
    })

    const installed = await h.registry.install('codex', { checkUpdate: true })
    const expectedManagedBin = posix.join(h.paths.toolchain, 'codex', 'bin', 'codex')
    expect(installed.available).toBe(true)
    expect(installed.source).toBe('managed')
    expect(installed.binPath).toBe(expectedManagedBin)
    expect(installed.managedInstalled).toBe(true)
    expect(installed.version).toBe('0.44.0')
    expect(installed.auth.status).toBe('logged_out')

    // Default injects DSH_SUPERAGENT_CODEX_BIN only; DSH_SUPERAGENT_CODEX_HOME injected only when isolated path is assigned.
    expect(await h.registry.resolveProfileEnv(null)).toEqual({
      DSH_SUPERAGENT_CODEX_BIN: expectedManagedBin,
    })
    const managedAgentsEnv = readFileSync(h.toHost(h.paths.agentsEnvFile), 'utf8')
    expect(managedAgentsEnv).toContain(`export DSH_SUPERAGENT_CODEX_BIN='${expectedManagedBin}'`)
    expect(managedAgentsEnv).toContain(`export PATH="$PATH:"'${posix.dirname(expectedManagedBin)}'`)
    expect(await h.registry.resolveProfileEnv({ DSH_SUPERAGENT_CODEX_HOME: '/custom/profiles/p1/codex-home' })).toEqual({
      DSH_SUPERAGENT_CODEX_BIN: expectedManagedBin,
      DSH_SUPERAGENT_CODEX_HOME: '/custom/profiles/p1/codex-home',
    })

    // Upgrade failure rolls back existing managed copy without losing 0.44.0.
    h.setLatestVersion('0.45.0')
    h.setFailNextInstall(true)
    await expect(h.registry.upgrade('codex')).rejects.toThrow(/失败/)
    const afterFailedUpgrade = await h.registry.get('codex')
    expect(afterFailedUpgrade.version).toBe('0.44.0')

    // Successful upgrade moves to 0.45.0 cleanly.
    const upgraded = await h.registry.upgrade('codex', { checkUpdate: true })
    expect(upgraded.version).toBe('0.45.0')
    expect(upgraded.hasUpdate).toBe(false)

    // Uninstalling managed copy deletes toolchain/codex and clears DSH_SUPERAGENT_CODEX_BIN.
    const uninstalled = await h.registry.uninstall('codex')
    expect(uninstalled.available).toBe(false)
    expect(uninstalled.source).toBe('none')
    expect(uninstalled.managedInstalled).toBe(false)
    expect(existsSync(h.toHost(posix.join(h.paths.toolchain, 'codex')))).toBe(false)
    const agentsEnv = readFileSync(h.toHost(h.paths.agentsEnvFile), 'utf8')
    expect(agentsEnv).toContain('unset DSH_SUPERAGENT_CODEX_BIN')
    expect(agentsEnv).not.toContain('export DSH_SUPERAGENT_CODEX_BIN=')
  })

  it('refuses to uninstall system-native codex binaries', async () => {
    const h = makeHarness({
      usesWsl: false,
      systemBins: {
        '/usr/bin/codex': {
          versionRes: { ok: true, code: 0, stdout: 'codex-cli 0.41.0\n', stderr: '' },
        },
      },
    })

    await expect(h.registry.uninstall('codex')).rejects.toThrow(/严禁卸载或删除用户系统路径下的 CLI/)
    expect(existsSync(h.toHost('/usr/bin/codex'))).toBe(true)
  })

  it('supports provider reuse in isolated CODEX_HOME, syncs key/baseURL updates, and isolates multi-agent env keys', async () => {
    const h = makeHarness({ usesWsl: true, npmLatestVersion: '0.174.0' })
    await h.registry.install('codex')

    // Rejects incompatible anthropic-messages provider for Codex strategy.
    await expect(
      h.registry.configure('codex', {
        authMode: 'provider',
        providerName: 'claude-relay',
        model: 'claude-sonnet-4',
      }),
    ).rejects.toThrow(/不兼容/)

    // Preview generates sanitized config.toml, redacted auth.json, and model_catalog.json before saving.
    const preview = await h.registry.preview('codex', {
      authMode: 'provider',
      providerName: 'my-relay',
      model: 'gpt-5-codex',
      catalogModels: ['gpt-5-codex', 'o4-mini', 'gpt-6.1-sol'],
    })
    expect(preview.models).toEqual(['gpt-5-codex', 'o4-mini', 'gpt-6.1-sol'])
    const authPreview = preview.files.find((f) => f.filename === 'auth.json')
    expect(authPreview?.content).not.toContain('sk-relay-v1')
    expect(authPreview?.content).toContain('sk-r***-v1')
    const catPreview = preview.files.find((f) => f.filename === 'model_catalog.json')
    expect(catPreview?.content).toContain('gpt-6.1-sol')

    // Configures compatible openai-responses provider into isolated managed CODEX_HOME.
    const configured = await h.registry.configure('codex', {
      authMode: 'provider',
      providerName: 'my-relay',
      model: 'gpt-5-codex',
      catalogModels: ['gpt-5-codex', 'o4-mini', 'gpt-6.1-sol'],
    })
    const expectedHome = posix.join(h.paths.agentsDir, 'codex', 'home')
    const expectedCatalogPath = posix.join(expectedHome, 'model_catalog.json')
    expect(configured.modelConfig.modelSource).toBe('provider')
    expect(configured.modelConfig.providerName).toBe('my-relay')
    expect(configured.modelConfig.model).toBe('gpt-5-codex')
    expect(configured.modelConfig.catalogModels).toEqual(['gpt-5-codex', 'o4-mini', 'gpt-6.1-sol'])
    expect(configured.auth.status).toBe('unknown')
    expect(configured.modelConfig.providerReady).toBe(true)
    expect(configured.auth.configHome).toBe(expectedHome)
    expect(configured.env.DSH_SUPERAGENT_CODEX_HOME).toBe(expectedHome)

    // Personal ~/.codex must remain untouched.
    expect(existsSync(h.toHost(posix.join(h.runtimeHome, '.codex', 'config.toml')))).toBe(false)
    expect(existsSync(h.toHost(posix.join(h.runtimeHome, '.codex', 'auth.json')))).toBe(false)

    const toml = readFileSync(h.toHost(posix.join(expectedHome, 'config.toml')), 'utf8')
    expect(toml).toContain('model_provider = "my-relay"')
    expect(toml).toContain('model = "gpt-5-codex"')
    expect(toml).toContain(`model_catalog_json = "${expectedCatalogPath}"`)
    expect(toml).toContain('base_url = "https://relay.example.com/v1"')
    expect(toml).toContain('wire_api = "responses"')
    expect(toml).toContain('requires_openai_auth = true')

    const catalogJson = JSON.parse(readFileSync(h.toHost(expectedCatalogPath), 'utf8'))
    expect(catalogJson.models.map((m: any) => m.slug)).toEqual(['gpt-5-codex', 'o4-mini', 'gpt-6.1-sol'])
    expect(catalogJson.models[0].base_instructions).toContain('Codex CLI')
    expect(catalogJson.models[0].shell_type).toBe('unified_exec')

    const authJson = JSON.parse(readFileSync(h.toHost(posix.join(expectedHome, 'auth.json')), 'utf8'))
    expect(authJson).toEqual({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-relay-v1' })

    const agentsEnv = readFileSync(h.toHost(h.paths.agentsEnvFile), 'utf8')
    expect(agentsEnv).toContain(`export DSH_SUPERAGENT_CODEX_HOME='${expectedHome}'`)

    // Updating provider secret & baseURL propagates automatically via syncFromProviders().
    h.secrets.MY_RELAY_API_KEY = 'sk-relay-v2'
    h.providers[0].baseURL = 'https://relay-v2.example.com/v1'
    const syncRes = await h.registry.syncFromProviders()
    expect(syncRes.changed).toBe(true)
    expect(readFileSync(h.toHost(posix.join(expectedHome, 'config.toml')), 'utf8')).toContain(
      'https://relay-v2.example.com/v1',
    )
    expect(
      JSON.parse(readFileSync(h.toHost(posix.join(expectedHome, 'auth.json')), 'utf8')).OPENAI_API_KEY,
    ).toBe('sk-relay-v2')

    // Switching back to login mode clears DSH_SUPERAGENT_CODEX_HOME injection.
    const loginMode = await h.registry.configure('codex', { authMode: 'login' })
    expect(loginMode.modelConfig.modelSource).toBe('cli')
    expect(loginMode.env.DSH_SUPERAGENT_CODEX_HOME).toBeNull()
    expect(readFileSync(h.toHost(h.paths.agentsEnvFile), 'utf8')).not.toContain(
      'export DSH_SUPERAGENT_CODEX_HOME=',
    )

    // Multi-strategy registry preserves env bindings from every strategy.
    const secondaryStrategy = {
      id: 'mock-agent',
      name: 'Mock Agent',
      description: 'Second agent strategy',
      npmPackage: '@example/mock-agent',
      capabilities: {
        supportedAuthModes: ['login' as const],
        supportedProviderApis: [],
        supportsDefaultModel: false,
        managedSubdir: 'toolchain/mock',
        configHomeSubdir: null,
      },
      injectedEnvKeys: ['DSH_SUPERAGENT_MOCK_BIN'],
      probe: async () => ({
        ...loginMode,
        id: 'mock-agent',
        name: 'Mock Agent',
        envBindings: [{ key: 'DSH_SUPERAGENT_MOCK_BIN', value: '/usr/bin/mock', description: 'mock' }],
        env: { DSH_SUPERAGENT_MOCK_BIN: '/usr/bin/mock' },
      }),
      install: async () => {
        throw new Error('not needed')
      },
      upgrade: async () => {
        throw new Error('not needed')
      },
      uninstall: async () => {
        throw new Error('not needed')
      },
      resolveInjectedEnv: () => ({ DSH_SUPERAGENT_MOCK_BIN: '/usr/bin/mock' }),
    }
    const multiRegistry = createAgentRuntimeRegistry(h.deps, [
      createCodexAgentAdapter(h.deps),
      secondaryStrategy,
    ])
    const listed = await multiRegistry.list()
    expect(listed.agents).toHaveLength(2)
    expect(listed.availableProviders.length).toBe(2)
    await multiRegistry.get('mock-agent')
    expect(readFileSync(h.toHost(h.paths.agentsEnvFile), 'utf8')).not.toContain('DSH_SUPERAGENT_MOCK_BIN')
    await multiRegistry.syncAgentsEnvFile()
    const mergedEnvFile = readFileSync(h.toHost(h.paths.agentsEnvFile), 'utf8')
    expect(mergedEnvFile).toContain('export DSH_SUPERAGENT_CODEX_BIN=')
    expect(mergedEnvFile).toContain("export DSH_SUPERAGENT_MOCK_BIN='/usr/bin/mock'")
  })

  it('automatically backs up baseline ~/.codex and pre-switch provider configs, and restores cleanly', async () => {
    const h = makeHarness({
      usesWsl: true,
      systemBins: {
        '/usr/local/bin/codex': {
          versionRes: { ok: true, code: 0, stdout: 'codex-cli 0.174.0\n', stderr: '' },
        },
      },
    })
    h.providers.push({
      name: 'second-relay',
      displayName: 'Second Relay',
      baseURL: 'https://second.example.com/v1',
      apiKeyEnv: 'SECOND_RELAY_KEY',
      api: 'openai-responses',
      models: ['o4-mini'],
      keyConfigured: true,
    })
    h.secrets.SECOND_RELAY_KEY = 'sk-second-v1'

    const sysConfigPath = posix.join(h.runtimeHome, '.codex', 'config.toml')
    const sysAuthPath = posix.join(h.runtimeHome, '.codex', 'auth.json')
    const originalSystemToml = 'model = "o3"\nmodel_provider = "custom-self"\n'
    const originalSystemAuth = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'orig' } })
    h.ensureHostFile(sysConfigPath, originalSystemToml)
    h.ensureHostFile(sysAuthPath, originalSystemAuth)

    // First provider switch captures system baseline backup without altering ~/.codex.
    const first = await h.registry.configure('codex', {
      authMode: 'provider',
      providerName: 'my-relay',
      model: 'gpt-5-codex',
    })
    expect(first.backups?.some((b) => b.origin === 'system-baseline')).toBe(true)
    expect(readFileSync(h.toHost(sysConfigPath), 'utf8')).toBe(originalSystemToml)

    // Second provider switch captures before-switch snapshot of my-relay.
    const second = await h.registry.configure('codex', {
      authMode: 'provider',
      providerName: 'second-relay',
      model: 'o4-mini',
    })
    expect(second.modelConfig.providerName).toBe('second-relay')
    const switchBackup = second.backups?.find(
      (b) => b.origin === 'before-switch' && b.providerName === 'my-relay',
    )
    expect(switchBackup).toBeDefined()

    // Restore back to my-relay backup.
    const restoredProvider = await h.registry.restore('codex', switchBackup!.id)
    expect(restoredProvider.modelConfig.providerName).toBe('my-relay')
    expect(restoredProvider.modelConfig.model).toBe('gpt-5-codex')

    // Even if user's ~/.codex was modified externally, restoring system-baseline brings it back cleanly.
    h.ensureHostFile(sysConfigPath, '# corrupted externally\n')
    const baselineBackup = restoredProvider.backups?.find((b) => b.origin === 'system-baseline')
    expect(baselineBackup).toBeDefined()
    const restoredBaseline = await h.registry.restore('codex', baselineBackup!.id)
    expect(restoredBaseline.modelConfig.modelSource).toBe('cli')
    expect(restoredBaseline.env.DSH_SUPERAGENT_CODEX_HOME).toBeNull()
    expect(readFileSync(h.toHost(sysConfigPath), 'utf8')).toBe(originalSystemToml)
    expect(readFileSync(h.toHost(sysAuthPath), 'utf8')).toBe(originalSystemAuth)
  })
})

describe('local-agents: claude-code lifecycle, provider reuse & env contract', () => {
  it('rejects /mnt/* Windows claude wrapper while using native Linux claude without duplicate install', async () => {
    const h = makeHarness({
      usesWsl: true,
      systemBins: {
        '/mnt/c/Users/dev/AppData/Roaming/npm/claude': {},
        '/usr/local/bin/claude': {
          versionRes: { ok: true, code: 0, stdout: '2.1.12 (Claude Code)\n', stderr: '' },
          loginRes: {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
            stderr: '',
          },
        },
      },
    })
    h.ensureHostFile(
      posix.join(h.runtimeHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'oauth-token' } }),
    )

    const outcome = await h.claudeAdapter.probe()
    expect(outcome.available).toBe(true)
    expect(outcome.source).toBe('system')
    expect(outcome.binPath).toBe('/usr/local/bin/claude')
    expect(outcome.version).toBe('2.1.12')
    expect(outcome.managedInstalled).toBe(false)
    expect(outcome.env[CLAUDE_ENV_BIN]).toBe('/usr/local/bin/claude')
    expect(outcome.env[CLAUDE_ENV_HOME]).toBeNull()
    expect(outcome.auth.status).toBe('logged_in')
    expect(outcome.auth.authFileExists).toBe(true)

    const mntCheck = outcome.systemCandidatesChecked.find((c) => c.path.startsWith('/mnt/c/'))
    expect(mntCheck?.usable).toBe(false)
    expect(mntCheck?.reason).toContain('/mnt/')

    await expect(h.registry.install('claude-code')).rejects.toThrow(/禁止重复安装/)
    expect(existsSync(h.toHost(posix.join(h.paths.toolchain, 'claude-code')))).toBe(false)

    await expect(h.registry.uninstall('claude-code')).rejects.toThrow(/严禁卸载/)
    expect(existsSync(h.toHost('/usr/local/bin/claude'))).toBe(true)
  })

  it('installs, upgrades, and uninstalls managed claude-code under toolchain/claude-code cleanly', async () => {
    const h = makeHarness({
      usesWsl: true,
      npmLatestVersion: '2.1.20',
    })

    const initial = await h.claudeAdapter.probe()
    expect(initial.available).toBe(false)
    expect(initial.source).toBe('none')
    expect(initial.env[CLAUDE_ENV_BIN]).toBeNull()

    const installed = await h.registry.install('claude-code', { checkUpdate: true })
    expect(installed.available).toBe(true)
    expect(installed.source).toBe('managed')
    expect(installed.version).toBe('2.1.20')
    const expectedManagedBin = posix.join(h.paths.toolchain, 'claude-code', 'bin', 'claude')
    expect(installed.binPath).toBe(expectedManagedBin)
    expect(installed.env[CLAUDE_ENV_BIN]).toBe(expectedManagedBin)
    expect(installed.hasUpdate).toBe(false)

    h.setLatestVersion('2.2.0')
    const withUpdate = await h.claudeAdapter.probe({ checkUpdate: true })
    expect(withUpdate.hasUpdate).toBe(true)
    expect(withUpdate.latestVersion).toBe('2.2.0')

    h.setFailNextInstall(true)
    await expect(h.registry.upgrade('claude-code')).rejects.toThrow(/失败/)
    const preserved = await h.claudeAdapter.probe()
    expect(preserved.version).toBe('2.1.20')

    const upgraded = await h.registry.upgrade('claude-code', { checkUpdate: true })
    expect(upgraded.version).toBe('2.2.0')
    expect(upgraded.hasUpdate).toBe(false)

    const removed = await h.registry.uninstall('claude-code')
    expect(removed.available).toBe(false)
    expect(removed.source).toBe('none')
    expect(removed.env[CLAUDE_ENV_BIN]).toBeNull()

    const agentsEnv = readFileSync(h.toHost(h.paths.agentsEnvFile), 'utf8')
    expect(agentsEnv).toContain('unset DSH_SUPERAGENT_CLAUDE_BIN')
    expect(agentsEnv).toContain('unset DSH_SUPERAGENT_CLAUDE_HOME')
  })

  it('rejects incompatible provider APIs, syncs settings.json + model_catalog.json, redacts previews & syncs agents.env', async () => {
    const h = makeHarness({
      usesWsl: true,
      systemBins: {
        '/usr/bin/claude': {
          versionRes: { ok: true, code: 0, stdout: '2.1.15 (Claude Code)\n', stderr: '' },
        },
      },
    })

    await expect(
      h.registry.configure('claude-code', {
        authMode: 'provider',
        providerName: 'my-relay',
        model: 'gpt-5-codex',
      }),
    ).rejects.toThrow(/不兼容/)

    const preview = await h.registry.preview('claude-code', {
      authMode: 'provider',
      providerName: 'claude-relay',
      model: 'claude-sonnet-4',
      catalogModels: ['claude-sonnet-4', 'claude-opus-4'],
    })
    expect(preview.compatibilityNote).toBeNull()
    expect(preview.models).toEqual(['claude-sonnet-4', 'claude-opus-4'])
    const previewSettings = preview.files.find((f) => f.filename === 'settings.json')
    expect(previewSettings?.content).toContain('ANTHROPIC_API_KEY')
    expect(previewSettings?.content).not.toContain('sk-ant-v1')
    expect(previewSettings?.content).toContain('sk-a***-v1')
    const previewCatalog = preview.files.find((f) => f.filename === 'model_catalog.json')
    expect(JSON.parse(previewCatalog!.content)).toEqual({
      defaultModel: 'claude-sonnet-4',
      models: [
        {
          slug: 'claude-sonnet-4',
          displayName: 'claude-sonnet-4',
          description: 'claude-sonnet-4 via Claude Relay',
        },
        {
          slug: 'claude-opus-4',
          displayName: 'claude-opus-4',
          description: 'claude-opus-4 via Claude Relay',
        },
      ],
    })

    const configured = await h.registry.configure('claude-code', {
      authMode: 'provider',
      providerName: 'claude-relay',
      model: 'claude-sonnet-4',
      catalogModels: ['claude-sonnet-4', 'claude-opus-4'],
    })
    const expectedHome = posix.join(h.paths.agentsDir, 'claude-code', 'home')
    expect(configured.auth.status).toBe('unknown')
    expect(configured.modelConfig.providerReady).toBe(true)
    expect(configured.env[CLAUDE_ENV_BIN]).toBe('/usr/bin/claude')
    expect(configured.env[CLAUDE_ENV_HOME]).toBe(expectedHome)

    const diskSettings = JSON.parse(readFileSync(h.toHost(posix.join(expectedHome, 'settings.json')), 'utf8'))
    expect(diskSettings).toEqual({
      env: {
        ANTHROPIC_BASE_URL: 'https://claude.example.com',
        ANTHROPIC_API_KEY: 'sk-ant-v1',
        ANTHROPIC_MODEL: 'claude-sonnet-4',
      },
    })
    const diskCatalog = JSON.parse(
      readFileSync(h.toHost(posix.join(expectedHome, 'model_catalog.json')), 'utf8'),
    )
    expect(diskCatalog.defaultModel).toBe('claude-sonnet-4')
    expect(diskCatalog.models.map((m: { slug: string }) => m.slug)).toEqual([
      'claude-sonnet-4',
      'claude-opus-4',
    ])

    // Relay with custom _AUTH_TOKEN env writes ANTHROPIC_AUTH_TOKEN rather than ANTHROPIC_API_KEY.
    h.providers.push({
      name: 'cc-proxy',
      displayName: 'CC Proxy',
      baseURL: 'https://proxy.example.com/anthropic',
      apiKeyEnv: 'CC_PROXY_AUTH_TOKEN',
      api: 'anthropic-messages',
      models: ['claude-sonnet-4-5'],
    })
    h.secrets.CC_PROXY_AUTH_TOKEN = 'tok-proxy-9988'
    await h.registry.configure('claude-code', {
      authMode: 'provider',
      providerName: 'cc-proxy',
      model: 'claude-sonnet-4-5',
    })
    const proxySettings = JSON.parse(
      readFileSync(h.toHost(posix.join(expectedHome, 'settings.json')), 'utf8'),
    )
    expect(proxySettings.env.ANTHROPIC_AUTH_TOKEN).toBe('tok-proxy-9988')
    expect(proxySettings.env.ANTHROPIC_API_KEY).toBeUndefined()

    const agentsEnv = readFileSync(h.toHost(h.paths.agentsEnvFile), 'utf8')
    expect(agentsEnv).toContain("export DSH_SUPERAGENT_CLAUDE_BIN='/usr/bin/claude'")
    expect(agentsEnv).toContain(`export DSH_SUPERAGENT_CLAUDE_HOME='${expectedHome}'`)

    const resolvedDefault = await h.registry.resolveProfileEnv(null, { syncFile: false })
    expect(resolvedDefault[CLAUDE_ENV_BIN]).toBe('/usr/bin/claude')
    expect(resolvedDefault[CLAUDE_ENV_HOME]).toBe(expectedHome)

    const resolvedOverride = await h.registry.resolveProfileEnv(
      { [CLAUDE_ENV_HOME]: '/isolated/claude-profile' },
      { syncFile: false },
    )
    expect(resolvedOverride[CLAUDE_ENV_HOME]).toBe('/isolated/claude-profile')

    // Removing the provider clears the Provider settings without claiming that CLI login was lost.
    h.providers.pop()
    const syncRes = await h.registry.syncFromProviders()
    expect(syncRes.changed).toBe(true)
    expect(JSON.parse(readFileSync(h.toHost(posix.join(expectedHome, 'settings.json')), 'utf8'))).toEqual({})
    const afterDelete = await h.claudeAdapter.probe()
    expect(afterDelete.auth.status).toBe('unknown')
  })

  it('captures and restores system-baseline and before-switch backups for claude-code', async () => {
    const h = makeHarness({
      usesWsl: true,
      systemBins: {
        '/usr/bin/claude': {
          versionRes: { ok: true, code: 0, stdout: '2.1.12 (Claude Code)\n', stderr: '' },
          loginRes: {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
            stderr: '',
          },
        },
      },
    })
    const sysSettings = posix.join(h.runtimeHome, '.claude', 'settings.json')
    const sysCreds = posix.join(h.runtimeHome, '.claude', '.credentials.json')
    const originalSettings = '{\n  "theme": "dark"\n}\n'
    const originalCreds = '{"claudeAiOauth":{"accessToken":"orig-oauth"}}\n'
    h.ensureHostFile(sysSettings, originalSettings)
    h.ensureHostFile(sysCreds, originalCreds)

    const first = await h.registry.configure('claude-code', {
      authMode: 'provider',
      providerName: 'claude-relay',
      model: 'claude-sonnet-4',
    })
    expect(first.backups?.some((b) => b.origin === 'system-baseline')).toBe(true)

    h.providers.push({
      name: 'claude-relay-2',
      displayName: 'Claude Relay 2',
      baseURL: 'https://relay2.example.com',
      apiKeyEnv: 'RELAY2_AUTH_TOKEN',
      api: 'anthropic-messages',
      models: ['claude-opus-4'],
    })
    h.secrets.RELAY2_AUTH_TOKEN = 'tok-second'
    const second = await h.registry.configure('claude-code', {
      authMode: 'provider',
      providerName: 'claude-relay-2',
      model: 'claude-opus-4',
    })
    const switchBackup = second.backups?.find(
      (b) => b.origin === 'before-switch' && b.providerName === 'claude-relay',
    )
    expect(switchBackup).toBeDefined()

    const restoredProvider = await h.registry.restore('claude-code', switchBackup!.id)
    expect(restoredProvider.modelConfig.providerName).toBe('claude-relay')
    expect(restoredProvider.modelConfig.model).toBe('claude-sonnet-4')

    h.ensureHostFile(sysSettings, '{"corrupted":true}\n')
    const baseline = restoredProvider.backups?.find((b) => b.origin === 'system-baseline')
    expect(baseline).toBeDefined()
    const restoredLogin = await h.registry.restore('claude-code', baseline!.id)
    expect(restoredLogin.modelConfig.modelSource).toBe('cli')
    expect(restoredLogin.env[CLAUDE_ENV_HOME]).toBeNull()
    expect(readFileSync(h.toHost(sysSettings), 'utf8')).toBe(originalSettings)
    expect(readFileSync(h.toHost(sysCreds), 'utf8')).toBe(originalCreds)
  })

  it('parses claude --version and rejects missing-module errors', () => {
    expect(parseClaudeVersion(true, '2.1.12 (Claude Code)\n', '')).toEqual({
      valid: true,
      version: '2.1.12',
    })
    expect(parseClaudeVersion(false, '', 'Error: Cannot find module @anthropic-ai/claude-code').valid).toBe(
      false,
    )
  })

  it('strips trailing /v1 for claude-code ANTHROPIC_BASE_URL while keeping codex /v1 intact and rewrites existing settings.json', async () => {
    expect(normalizeClaudeBaseUrl('http://10.1.102.48:3425/v1')).toBe('http://10.1.102.48:3425')
    expect(normalizeClaudeBaseUrl('http://10.1.102.48:3425/v1/')).toBe('http://10.1.102.48:3425')
    expect(normalizeClaudeBaseUrl('https://proxy.example.com/anthropic/v1/')).toBe(
      'https://proxy.example.com/anthropic',
    )
    expect(normalizeClaudeBaseUrl('https://api.anthropic.com/')).toBe('https://api.anthropic.com')
    expect(normalizeClaudeBaseUrl('https://example.com/v1beta')).toBe('https://example.com/v1beta')

    const h = makeHarness({
      usesWsl: true,
      systemBins: {
        '/usr/bin/codex': {
          versionRes: { ok: true, code: 0, stdout: 'codex-cli 0.45.0\n', stderr: '' },
        },
        '/usr/bin/claude': {
          versionRes: { ok: true, code: 0, stdout: '2.1.15 (Claude Code)\n', stderr: '' },
        },
      },
    })

    h.providers.push({
      name: 'claude-v1-gateway',
      displayName: 'Claude V1 Gateway',
      baseURL: 'http://10.1.102.48:3425/v1',
      apiKeyEnv: 'CLAUDE_V1_KEY',
      api: 'anthropic-messages',
      models: ['claude-sonnet-4'],
    })
    h.secrets.CLAUDE_V1_KEY = 'sk-ant-gw-123'

    // Codex keeps its /v1 path untouched.
    const codexPreview = await h.registry.preview('codex', {
      authMode: 'provider',
      providerName: 'my-relay',
      model: 'gpt-5-codex',
    })
    expect(codexPreview.files.find((f) => f.filename === 'config.toml')?.content).toContain(
      'base_url = "https://relay.example.com/v1"',
    )
    await h.registry.configure('codex', {
      authMode: 'provider',
      providerName: 'my-relay',
      model: 'gpt-5-codex',
    })
    const codexDiskToml = readFileSync(
      h.toHost(posix.join(h.paths.agentsDir, 'codex', 'home', 'config.toml')),
      'utf8',
    )
    expect(codexDiskToml).toContain('base_url = "https://relay.example.com/v1"')

    // Claude preview and configure strip /v1.
    const claudePreview = await h.registry.preview('claude-code', {
      authMode: 'provider',
      providerName: 'claude-v1-gateway',
      model: 'claude-sonnet-4',
    })
    const previewSettings = JSON.parse(
      claudePreview.files.find((f) => f.filename === 'settings.json')!.content,
    )
    expect(previewSettings.env.ANTHROPIC_BASE_URL).toBe('http://10.1.102.48:3425')

    await h.registry.configure('claude-code', {
      authMode: 'provider',
      providerName: 'claude-v1-gateway',
      model: 'claude-sonnet-4',
    })
    const claudeSettingsPath = posix.join(h.paths.agentsDir, 'claude-code', 'home', 'settings.json')
    const writtenSettings = JSON.parse(readFileSync(h.toHost(claudeSettingsPath), 'utf8'))
    expect(writtenSettings.env.ANTHROPIC_BASE_URL).toBe('http://10.1.102.48:3425')

    // Simulate legacy settings.json already on disk with /v1 before upgrade: next sync / profile start rewrites it.
    h.ensureHostFile(
      claudeSettingsPath,
      `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://10.1.102.48:3425/v1/', ANTHROPIC_AUTH_TOKEN: 'sk-ant-gw-123', ANTHROPIC_MODEL: 'claude-sonnet-4' } }, null, 2)}\n`,
    )
    const syncRes = await h.registry.syncFromProviders()
    expect(syncRes.changed).toBe(true)
    expect(JSON.parse(readFileSync(h.toHost(claudeSettingsPath), 'utf8')).env.ANTHROPIC_BASE_URL).toBe(
      'http://10.1.102.48:3425',
    )

    // Also verify resolveProfileEnv (invoked when starting a profile) normalizes stale settings.json.
    h.ensureHostFile(
      claudeSettingsPath,
      `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://10.1.102.48:3425/v1', ANTHROPIC_AUTH_TOKEN: 'sk-ant-gw-123', ANTHROPIC_MODEL: 'claude-sonnet-4' } }, null, 2)}\n`,
    )
    await h.registry.resolveProfileEnv(null, { syncFile: true })
    expect(JSON.parse(readFileSync(h.toHost(claudeSettingsPath), 'utf8')).env.ANTHROPIC_BASE_URL).toBe(
      'http://10.1.102.48:3425',
    )
  })
})
