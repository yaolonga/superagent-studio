import { expect, it, vi } from 'vitest'
import type { ExecutionEventPayload, ExecutionTurn, JsonValue } from '../src/execution/contracts/hosted.ts'
import { prepareGemini } from '../src/execution/providers/gemini/provider.ts'
import { ACP_CLI_PROVIDERS } from '../src/execution/providers/acp/catalog.ts'
import { AcpUpdates } from '../src/execution/providers/acp/updates.ts'
import { AcpAdapter } from '../src/execution/providers/acp/adapter.ts'
import { assertRemoteProviderOptions } from '../src/execution/remote/management/providers.ts'

const turn: ExecutionTurn = { id: 't', mode: 'next-turn', inputs: [], providedThroughSeq: 0 }
const options = [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' }, { kind: 'reject_once', optionId: 'no' }]
const target = { id: 'g', placement: 'remote' as const, nodeId: 'n', providerId: 'gemini', runtimeId: 'g', configRevision: '1' }

it('inherits CLI defaults and explicitly overrides sandbox environment precedence', () => {
  expect(prepareGemini(['--acp'], { sandbox: 'cli-default', approvalMode: 'cli-default' })).toMatchObject({ args: ['--acp'], env: {} })
  const launch = prepareGemini(['--acp'], { model: 'auto', approvalMode: 'auto_edit', sandbox: 'disabled' })
  expect(launch.args).toEqual(['--acp', '--model', 'auto', '--sandbox=false', '--approval-mode', 'auto_edit'])
  expect(launch.env).toEqual({ GEMINI_SANDBOX: 'false' })
  expect(prepareGemini([], { sandbox: 'enabled' }).env).toEqual({ GEMINI_SANDBOX: 'true' })
})

it('accepts only declared remote Gemini options and bounded model names', () => {
  expect(() => assertRemoteProviderOptions({ target, runtimeOptions: { model: 'auto', sandbox: 'enabled', approvalMode: 'plan' } })).not.toThrow()
  const invalid: JsonValue[] = [{ binary: '/other' }, { sandbox: 'danger-full-access' }, { approvalMode: 'bypassPermissions' }, { model: 'a\nb' }]
  for (const runtimeOptions of invalid) {
    expect(() => assertRemoteProviderOptions({ target, runtimeOptions })).toThrow('CONFIG_MISMATCH')
  }
  expect(() => assertRemoteProviderOptions({ target, runtimeOptions: { model: 'a'.repeat(201) } })).toThrow('CONFIG_MISMATCH')
})

it('publishes Gemini option schemas while keeping generic ACP configuration empty', () => {
  const provider = ACP_CLI_PROVIDERS.find(entry => entry.id === 'gemini')!
  expect(new AcpAdapter(provider).describe()).toMatchObject({ configSchemaVersion: 2, configSchema: {
    properties: { model: { type: 'string', maxLength: 200 },
      sandbox: { enum: ['cli-default', 'enabled', 'disabled'] },
      approvalMode: { enum: ['cli-default', 'default', 'auto_edit', 'yolo', 'plan'] } },
  } })
  expect(new AcpAdapter({ id: 'other', title: 'Other', args: [], binary: 'other' }).describe()).toMatchObject({ configSchemaVersion: 1, configSchema: { properties: {} } })
})

it.each(['yolo', 'auto_edit'] as const)('auto-approves only once within the explicit %s policy', async mode => {
  const request = vi.fn().mockResolvedValue(false)
  const updates = new AcpUpdates(turn, async () => {}, { decide: prepareGemini([], { approvalMode: mode }).permission!, request })
  expect(await updates.permission({ options, toolCall: { kind: 'edit' } })).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
  expect(request).not.toHaveBeenCalled()
  if (mode === 'auto_edit') {
    expect(await updates.permission({ options, toolCall: { kind: 'execute', title: 'Run command' } })).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
    expect(request).toHaveBeenCalledExactlyOnceWith('command', 'Run command', { toolCall: { kind: 'execute', title: 'Run command' } })
  }
})

it('routes default approvals to the control plane and never promotes a one-time decision', async () => {
  const request = vi.fn().mockResolvedValue(true)
  const updates = new AcpUpdates(turn, async () => {}, { decide: prepareGemini([], { approvalMode: 'default' }).permission!, request })
  expect(await updates.permission({ options, toolCall: { kind: 'execute' } })).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
  expect(request).toHaveBeenCalledOnce()
  expect(await updates.permission({ options: options.filter(option => option.kind !== 'allow_once') })).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
  expect(request).toHaveBeenCalledOnce()
})

it('never requests approval or grants a plan-mode permission', async () => {
  const events: ExecutionEventPayload[] = []
  const request = vi.fn().mockResolvedValue(true)
  const updates = new AcpUpdates(turn, async event => { events.push(event) }, { decide: prepareGemini([], { approvalMode: 'plan' }).permission!, request })
  expect(await updates.permission({ options, toolCall: { kind: 'edit' } })).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
  expect(request).not.toHaveBeenCalled()
  expect(events).toMatchObject([{ kind: 'warning', error: { code: 'ACP_PERMISSION_DENIED' } }])
})
