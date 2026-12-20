import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { discoverAcpRuntime, probeAcpBinary } from '@superagent-studio/agent-host/providers/acp/discovery'
import { probeAcpSessionMetadata } from '@superagent-studio/agent-host/providers/acp/session-discovery'
import {
  DOUBAO_EFFORT_LEVELS,
  DOUBAO_PERMISSION_MODES,
  doubaoConfiguration,
  doubaoProvider,
  doubaoSessionMetadata,
  prepareDoubao,
} from '@superagent-studio/agent-host/providers/doubao/provider'
import { createBuiltinLocalProviderCatalog } from '@superagent-studio/agent-host/providers/registry'
import { cliIcons, cliTitle } from '@superagent-studio/agent-host/providers/shared/cli-presentation'
import { withDefaultHomeEnv } from '@superagent-studio/agent-host/providers/shared/discovery'
import { modelTestProviders } from '@superagent-studio/agent-host/remote/management/model-test'
import { SettingsSchema } from '../src/policy.ts'

describe('Doubao CLI provider', () => {
  it('registers provider metadata, icon, model test, and auth terminal', () => {
    const catalog = createBuiltinLocalProviderCatalog()
    const registered = catalog.get('doubao')
    expect(registered).toBeDefined()
    expect(registered?.modelTest).toBe(true)
    expect(registered?.configuration?.providerId).toBe('doubao')
    expect(cliTitle('doubao')).toBe('Doubao CLI')
    expect(cliIcons.get('doubao')).toContain('data:image/svg+xml,')
    expect(modelTestProviders(catalog)).toContainEqual({ providerId: 'doubao', modelOverride: true })

    const authLaunch = doubaoProvider.authenticationTerminal.createLaunch()
    expect(authLaunch.args).toEqual(['login'])
    expect(authLaunch.instructions).toContain('二维码')
  })

  it('builds launch args and permission policies for all permission modes and model tests', () => {
    expect(prepareDoubao(doubaoProvider.args, {})).toMatchObject({
      args: ['acp', 'serve'],
    })
    expect(prepareDoubao(doubaoProvider.args, {}).permission?.('execute')).toBe('ask')

    expect(prepareDoubao(doubaoProvider.args, {
      model: 'doubao-seed-code',
      effort: 'high',
      permissionMode: 'auto',
    })).toMatchObject({
      args: ['acp', 'serve', '--model', 'doubao-seed-code', '--effort', 'high', '--permission-mode', 'auto'],
    })
    expect(prepareDoubao(doubaoProvider.args, { permissionMode: 'auto' }).permission?.('execute')).toBe('ask')
    expect(prepareDoubao(doubaoProvider.args, { permissionMode: 'default' }).permission?.('edit')).toBe('ask')
    expect(prepareDoubao(doubaoProvider.args, { permissionMode: 'plan' }).permission?.('execute')).toBe('deny')
    expect(prepareDoubao(doubaoProvider.args, { permissionMode: 'bypass_permissions' }).permission?.('execute')).toBe('allow-once')

    const modelTestLaunch = doubaoProvider.prepareModelTest(doubaoProvider.args, 'doubao-pro')
    expect(modelTestLaunch.args).toEqual(['acp', 'serve', '--model', 'doubao-pro', '--permission-mode', 'plan'])
    expect(modelTestLaunch.permission?.('execute')).toBe('deny')
  })

  it('parses Doubao ACP session/new metadata including models, effort, modes, and auth status', () => {
    const meta = doubaoSessionMetadata({
      sessionId: 'sess-1',
      modes: {
        currentModeId: 'auto',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'auto', name: 'Auto' },
          { id: 'plan', name: 'Plan' },
          { id: 'bypass_permissions', name: 'Bypass' },
        ],
      },
      models: {
        currentModelId: 'doubao-seed-code',
        availableModels: [
          { modelId: 'doubao-seed-code', name: 'Doubao Seed Code', description: 'Coding model' },
          { modelId: 'doubao-pro', name: 'Doubao Pro' },
        ],
      },
      configOptions: [
        {
          type: 'select',
          id: 'model',
          category: 'model',
          currentValue: 'doubao-seed-code',
          options: [
            { value: 'doubao-seed-code', name: 'Doubao Seed Code' },
            { value: 'doubao-extra', name: 'Doubao Extra' },
          ],
        },
        {
          type: 'select',
          id: 'effort',
          category: 'thought_level',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    })

    expect(meta.authentication).toBe('known-valid')
    expect(meta.defaultModel).toBe('doubao-seed-code')
    expect(meta.defaultEffort).toBe('medium')
    expect(meta.models).toEqual([
      {
        slug: 'doubao-seed-code',
        displayName: 'Doubao Seed Code',
        description: 'Coding model',
        defaultEffortLevel: 'medium',
        supportedEffortLevels: ['low', 'medium', 'high'],
      },
      { slug: 'doubao-pro', displayName: 'Doubao Pro' },
      { slug: 'doubao-extra', displayName: 'Doubao Extra' },
    ])
    expect(meta.configuration).toEqual({
      model: true,
      sandbox: [],
      approvalMode: [],
      effort: DOUBAO_EFFORT_LEVELS,
      permissionMode: DOUBAO_PERMISSION_MODES,
    })
  })

  it('verifies --version and --acp help flag during discovery and respects DSH_SUPERAGENT_DOUBAO_BIN', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-doubao-probe-'))
    try {
      const bin = join(dir, process.platform === 'win32' ? 'doubao.cmd' : 'doubao')
      writeFileSync(bin, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 })
      if (process.platform !== 'win32') chmodSync(bin, 0o755)

      const calls: string[][] = []
      const version = await probeAcpBinary(doubaoProvider, bin, undefined, async (_path, args) => {
        calls.push(args)
        if (args[0] === '--version') return { stdout: 'doubao 2.41.1\n' }
        return { stdout: 'ACP 客户端接入：\n  acp serve / --acp          通过标准输入输出提供 ACP v1 JSON-RPC 服务\n' }
      })
      expect(version).toBe('doubao 2.41.1')
      expect(calls).toEqual([['--version'], ['--help']])

      const status = await discoverAcpRuntime(doubaoProvider, {
        stateDir: dir,
        env: { DSH_SUPERAGENT_DOUBAO_BIN: bin },
        execProbe: async (_path, args) => {
          if (args[0] === '--version') return { stdout: 'doubao 2.41.1\n' }
          return { stdout: '  acp serve / --acp\n' }
        },
        metadataProbe: async () => ({ authentication: 'required' }),
      })
      expect(status).toMatchObject({
        state: 'available',
        source: 'env-override',
        binaryPath: bin,
        binaryVersion: 'doubao 2.41.1',
        authentication: 'required',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports authentication required when ACP session/new rejects with -32000', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-doubao-auth-'))
    try {
      const script = join(dir, 'mock-doubao.mjs')
      writeFileSync(script, `
import { createInterface } from 'node:readline'
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  } else if (method === 'session/new') {
    send({ id, error: { code: -32000, message: 'Authentication required: Run doubao login in a terminal and reconnect.' } })
  }
}
`)
      const bin = join(dir, process.platform === 'win32' ? 'doubao.cmd' : 'doubao')
      writeFileSync(bin, process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 })
      if (process.platform !== 'win32') chmodSync(bin, 0o755)

      const metadata = await probeAcpSessionMetadata(doubaoProvider, bin, { timeoutMs: 5000 })
      expect(metadata).toEqual({ authentication: 'required' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('accepts doubao execution settings and defaults snapshot in SettingsSchema', () => {
    const parsed = SettingsSchema.parse({
      executor: {
        doubao: {
          model: 'doubao-seed-code',
          effort: 'high',
          permissionMode: 'bypass_permissions',
        },
      },
    })
    expect(parsed.executor.doubao).toEqual({
      model: 'doubao-seed-code',
      effort: 'high',
      permissionMode: 'bypass_permissions',
    })
    expect(doubaoConfiguration.snapshotValues.safeParse({
      model: 'doubao-seed-code',
      effort: 'high',
      permissionMode: 'auto',
    }).success).toBe(true)
  })

  it('fills HOME from os.homedir on POSIX when systemd omits HOME, without overriding explicit HOME', () => {
    expect(withDefaultHomeEnv({ PATH: '/usr/local/node/bin' }, 'linux', () => '/root')).toEqual({
      PATH: '/usr/local/node/bin',
      HOME: '/root',
    })
    expect(withDefaultHomeEnv({ PATH: '/usr/bin', HOME: '/home/dev' }, 'linux', () => '/root')).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/dev',
    })
  })
})
