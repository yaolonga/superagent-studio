import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { discoverAcpRuntime } from '../src/execution/providers/acp/discovery.ts'
import { probeAcpSessionMetadata } from '../src/execution/providers/acp/session-discovery.ts'
import { geminiProvider, geminiSessionMetadata } from '../src/execution/providers/gemini/provider.ts'
import { defaultLocalProviderCatalog } from '../src/execution/providers/registry.ts'
import { NodeAgentConfigStore } from '../src/execution/remote/management/agent-config-store.ts'
import { NodeAgentConfigService } from '../src/execution/remote/management/agent-config.ts'

let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-gemini-discovery-test-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) })

it('normalizes node model metadata and restricts approval choices to advertised session modes', () => {
  expect(geminiSessionMetadata({ models: { currentModelId: 'auto', availableModels: [
    { modelId: 'auto', name: 'Automatic' }, { modelId: 'node-model', name: 'Node Model', description: 'Node supported' },
    { modelId: 'node-model', name: 'Duplicate' }, { modelId: '\nunsafe' }, { name: 'No ID' },
  ] }, modes: { availableModes: [{ id: 'default' }, { id: 'auto_edit' }, { id: 'yolo' }] } })).toEqual({
    defaultModel: 'auto', models: [{ slug: 'auto', displayName: 'Automatic' },
      { slug: 'node-model', displayName: 'Node Model', description: 'Node supported' }],
    configuration: { model: true, sandbox: ['cli-default', 'enabled', 'disabled'],
      approvalMode: ['cli-default', 'default', 'auto_edit', 'yolo'] },
  })
})

it('does not advertise unconfirmed Gemini approval modes', () => {
  expect(geminiSessionMetadata({ models: { currentModelId: 'auto' } }).configuration?.approvalMode).toEqual(['cli-default'])
})

it('opens only metadata protocol requests in an isolated directory and reaps the process', async () => {
  const script = join(directory, 'fake.mjs'), trace = join(directory, 'trace.json')
  writeFileSync(script, `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const methods = []
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  methods.push(method)
  if (!['initialize', 'session/new'].includes(method)) process.exit(9)
  const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} }
    : { sessionId: 'metadata', models: { currentModelId: 'node-model', availableModels: [{ modelId: 'node-model' }] } }
  if (method === 'session/new') writeFileSync(process.env.TRACE_FILE, JSON.stringify({ methods,
    cwd: params.cwd, servers: params.mcpServers, sandbox: process.env.GEMINI_SANDBOX, pid: process.pid }))
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
}
`)
  const result = await probeAcpSessionMetadata({ ...geminiProvider, args: [script] }, process.execPath,
    { env: { ...process.env, TRACE_FILE: trace, GEMINI_SANDBOX: 'docker' }, timeoutMs: 3000 })
  expect(result.models).toEqual([{ slug: 'node-model' }])
  const observed = JSON.parse(readFileSync(trace, 'utf8'))
  expect(observed).toMatchObject({ methods: ['initialize', 'session/new'], servers: [], sandbox: 'false' })
  expect(observed.cwd).not.toBe(directory)
  expect(() => process.kill(observed.pid, 0)).toThrow()
})

it('forwards lightweight probe extraArgs and populates Gemini models/defaultModel from local settings when ACP probe falls back', async () => {
  const home = join(directory, 'home')
  const binDir = join(directory, 'bin')
  mkdirSync(join(home, '.gemini'), { recursive: true })
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(home, '.gemini', 'settings.json'), JSON.stringify({
    model: { name: 'auto/deepseek-v4.1-flash' },
    security: { auth: { selectedType: 'gemini-api-key' } },
  }))
  const bin = join(binDir, process.platform === 'win32' ? 'gemini.cmd' : 'gemini')
  writeFileSync(bin, process.platform === 'win32' ? '@echo off\r\necho 0.33.1\r\n' : '#!/bin/sh\necho 0.33.1\n', { mode: 0o755 })
  const env = { ...process.env, DSH_SUPERAGENT_GEMINI_BIN: bin, GEMINI_API_KEY: 'test-key' }

  const fallback = await discoverAcpRuntime(geminiProvider, {
    stateDir: directory,
    homeDir: home,
    env,
    execProbe: async () => ({ stdout: '0.33.1\n', stderr: '' }),
  })
  expect(fallback).toMatchObject({
    state: 'available',
    binaryPath: bin,
    binaryVersion: '0.33.1',
    authentication: 'known-valid',
    defaultModel: 'auto/deepseek-v4.1-flash',
    models: expect.arrayContaining([
      { slug: 'auto/deepseek-v4.1-flash', displayName: 'auto/deepseek-v4.1-flash' },
      expect.objectContaining({ slug: 'auto-gemini-3' }),
      expect.objectContaining({ slug: 'gemini-2.5-pro' }),
    ]),
  })

  const live = await discoverAcpRuntime(geminiProvider, {
    stateDir: directory,
    homeDir: home,
    env,
    execProbe: async () => ({ stdout: '0.33.1\n', stderr: '' }),
    metadataProbe: async (provider) => {
      expect(provider.sessionMetadata?.extraArgs).toEqual(
        expect.arrayContaining(['--extensions', 'none', '--allowed-mcp-server-names']),
      )
      return { defaultModel: 'gemini-3.1-pro-preview', models: [{ slug: 'gemini-3.1-pro-preview' }] }
    },
  })
  expect(live).toMatchObject({
    defaultModel: 'gemini-3.1-pro-preview',
    models: [{ slug: 'gemini-3.1-pro-preview' }],
  })
})

it('exposes remoteDefaults configuration for Gemini on AgentHost', () => {
  const db = new DatabaseSync(join(directory, 'agent-host.sqlite'))
  try {
    const service = new NodeAgentConfigService(new NodeAgentConfigStore(db), defaultLocalProviderCatalog)
    expect(service.supports('gemini')).toBe(true)
    const form = service.get({ providerId: 'gemini' }, {
      state: 'available',
      source: 'system-path',
      checkedAt: new Date().toISOString(),
      authentication: 'known-valid',
      defaultModel: 'auto/deepseek-v4.1-flash',
      models: [{ slug: 'auto/deepseek-v4.1-flash' }, { slug: 'gemini-2.5-pro' }],
    })
    expect(form.schema.fields.map(field => field.key)).toEqual(['model', 'sandbox', 'approvalMode'])
    expect(form.models).toEqual(['auto/deepseek-v4.1-flash', 'gemini-2.5-pro'])
    expect(form.effective).toMatchObject({ model: 'auto/deepseek-v4.1-flash', sandbox: 'cli-default', approvalMode: 'cli-default' })
  } finally {
    db.close()
  }
})

it('bounds a nonresponsive CLI probe and cleans up its process tree', async () => {
  const script = join(directory, 'hang.mjs'), pidFile = join(directory, 'pid')
  writeFileSync(script, `import { writeFileSync } from 'node:fs'; writeFileSync(process.env.PID_FILE, String(process.pid)); setInterval(() => {}, 1000)`)
  await expect(probeAcpSessionMetadata({ ...geminiProvider, args: [script] }, process.execPath,
    { env: { ...process.env, PID_FILE: pidFile }, timeoutMs: 600 })).rejects.toThrow('timed out')
  const pid = Number(readFileSync(pidFile, 'utf8'))
  expect(() => process.kill(pid, 0)).toThrow()
})
