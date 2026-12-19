import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { discoverAcpRuntime } from '../src/execution/providers/acp/discovery.ts'
import { probeAcpSessionMetadata } from '../src/execution/providers/acp/session-discovery.ts'
import { codeBuddySessionMetadata, readCodeBuddyLocalFallback } from '../src/execution/providers/codebuddy/discovery.ts'
import { codeBuddyProvider } from '../src/execution/providers/codebuddy/provider.ts'

let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-codebuddy-discovery-test-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) })

it('reads models and defaultModel from DSH_SUPERAGENT_CODEBUDDY_HOME without leaking credentials', () => {
  const managedHome = join(directory, 'managed-codebuddy')
  const nativeHome = join(directory, 'user-home')
  mkdirSync(managedHome, { recursive: true })
  mkdirSync(join(nativeHome, '.codebuddy'), { recursive: true })

  writeFileSync(join(managedHome, 'settings.json'), JSON.stringify({ model: 'group/xingchi-gpt' }))
  writeFileSync(join(managedHome, 'models.json'), JSON.stringify({
    models: [
      { id: 'group/xingchi-gpt', name: 'XingChi GPT', vendor: 'magpie', apiKey: 'secret-token', url: 'https://private.example' },
      { id: '\nbad-model', name: 'Invalid' },
    ],
    availableModels: ['group/xingchi-gpt', 'auto/deepseek-v4.1-flash'],
  }))
  writeFileSync(join(nativeHome, '.codebuddy', 'settings.json'), JSON.stringify({ model: 'native-only' }))

  const result = readCodeBuddyLocalFallback({
    homeDir: nativeHome,
    env: { DSH_SUPERAGENT_CODEBUDDY_HOME: managedHome },
  })
  expect(result).toEqual({
    homeDir: managedHome,
    metadata: {
      defaultModel: 'group/xingchi-gpt',
      models: [
        { slug: 'group/xingchi-gpt', displayName: 'XingChi GPT', description: 'magpie' },
        { slug: 'auto/deepseek-v4.1-flash' },
      ],
    },
  })
  expect(JSON.stringify(result)).not.toContain('secret-token')
  expect(JSON.stringify(result)).not.toContain('private.example')
})

it('parses both string and object models from CodeBuddy ACP session/new responses', () => {
  expect(codeBuddySessionMetadata({
    models: {
      currentModelId: 'glm-4.6',
      availableModels: [
        'deepseek-v3.1',
        { modelId: 'glm-4.6', name: 'GLM 4.6', description: 'Built-in model' },
        { id: 'deepseek-v3.1', name: 'Duplicate' },
        { value: 'kimi-k2' },
        '\nunsafe-id',
      ],
    },
  })).toEqual({
    defaultModel: 'glm-4.6',
    models: [
      { slug: 'deepseek-v3.1' },
      { slug: 'glm-4.6', displayName: 'GLM 4.6', description: 'Built-in model' },
      { slug: 'kimi-k2' },
    ],
  })
})

it('maps DSH_SUPERAGENT_CODEBUDDY_HOME to CODEBUDDY_CONFIG_DIR during ACP metadata probe', async () => {
  const managedHome = join(directory, 'managed-home')
  const script = join(directory, 'fake-codebuddy.mjs')
  const trace = join(directory, 'trace.json')
  mkdirSync(managedHome, { recursive: true })
  writeFileSync(script, `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
  } else if (method === 'session/new') {
    writeFileSync(process.env.TRACE_FILE, JSON.stringify({
      args: process.argv.slice(2),
      configDir: process.env.CODEBUDDY_CONFIG_DIR,
      pid: process.pid,
    }))
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { sessionId: 's1', models: { currentModelId: 'acp-default', availableModels: ['acp-default', 'acp-extra'] } },
    }) + '\\n')
  }
}
`)
  const result = await probeAcpSessionMetadata({ ...codeBuddyProvider, args: [script] }, process.execPath, {
    env: { ...process.env, TRACE_FILE: trace, DSH_SUPERAGENT_CODEBUDDY_HOME: managedHome },
    timeoutMs: 3000,
  })
  expect(result).toEqual({
    defaultModel: 'acp-default',
    models: [{ slug: 'acp-default' }, { slug: 'acp-extra' }],
  })
  const observed = JSON.parse(readFileSync(trace, 'utf8'))
  expect(observed.configDir).toBe(managedHome)
  expect(observed.args).toContain('--no-session-persistence')
  expect(() => process.kill(observed.pid, 0)).toThrow()
})

it('merges local CodeBuddy models.json with live ACP session models in discoverAcpRuntime', async () => {
  const managedHome = join(directory, 'managed-codebuddy')
  const binDir = join(directory, 'bin')
  mkdirSync(managedHome, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(managedHome, 'settings.json'), JSON.stringify({ model: 'group/xingchi-gpt' }))
  writeFileSync(join(managedHome, 'models.json'), JSON.stringify({
    models: [{ id: 'group/xingchi-gpt', name: 'XingChi GPT', vendor: 'magpie' }],
    availableModels: ['group/xingchi-gpt', 'auto/deepseek-v4.1-flash'],
  }))
  const bin = join(binDir, process.platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy')
  writeFileSync(bin, process.platform === 'win32' ? '@echo off\r\necho 1.0.0\r\n' : '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 })

  const env = { ...process.env, DSH_SUPERAGENT_CODEBUDDY_BIN: bin, DSH_SUPERAGENT_CODEBUDDY_HOME: managedHome }
  const runtime = await discoverAcpRuntime(codeBuddyProvider, {
    stateDir: directory,
    homeDir: directory,
    env,
    metadataProbe: async () => ({
      defaultModel: 'glm-4.6',
      models: [{ slug: 'glm-4.6', displayName: 'GLM 4.6' }],
    }),
  })
  expect(runtime).toMatchObject({
    state: 'available',
    binaryPath: bin,
    homeDir: managedHome,
    defaultModel: 'glm-4.6',
    models: [
      { slug: 'group/xingchi-gpt', displayName: 'XingChi GPT', description: 'magpie' },
      { slug: 'auto/deepseek-v4.1-flash' },
      { slug: 'glm-4.6', displayName: 'GLM 4.6' },
    ],
  })
})
