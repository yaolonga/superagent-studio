import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it } from 'vitest'
import { z } from 'zod'
import { LocalProviderCatalog } from '../src/execution/providers/registry.ts'
import { NodeAgentConfigStore } from '../src/execution/remote/management/agent-config-store.ts'
import { NodeAgentConfigService } from '../src/execution/remote/management/agent-config.ts'
import { runAgentHostCommand } from '../src/execution/remote/management/commands.ts'
import { writeAgentHostConfig } from '../src/execution/remote/management/config.ts'

it('适配器可注册新字段，修订按次递增，恢复备份后旧版本和回执失效', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'node-config-'))
  const path = join(directory, 'config.json')
  const schema = z.strictObject({ allowed: z.boolean().optional(), limit: z.number().int().min(0).max(10).optional() })
  const catalog = new LocalProviderCatalog([{
    id: 'fixture-agent',
    createAdapter() { throw new Error('Test does not launch an agent') },
    optionsFromSettings: () => ({}),
    resolveRuntime: () => undefined,
    configuration: { providerId: 'fixture-agent', settingsKey: 'fixture', snapshotVersion: 1,
      profileSchema: schema, snapshotValues: schema, defaults: { allowed: true, limit: 5 },
      remoteDefaults: [{ kind: 'boolean', key: 'allowed', label: '允许执行' }, { kind: 'integer', key: 'limit', label: '上限', min: 0, max: 10 }],
    },
  }])
  mkdirSync(directory, { recursive: true })
  const database = new DatabaseSync(join(directory, 'agent-host.sqlite'))
  try {
    writeAgentHostConfig({ nodeId: 'fixture', stateDir: directory, servers: [] }, path)
    const service = new NodeAgentConfigService(new NodeAgentConfigStore(database), catalog)
    const providerId = 'fixture-agent'
    const unconfigured = service.get({ providerId })
    expect(unconfigured.effective).toEqual({ allowed: true, limit: 5 })
    const { revision: baseRevision, schemaVersion } = unconfigured.snapshot
    const change = { providerId, schemaVersion, baseRevision, operationId: 'first-override', patch: { set: { allowed: false, limit: 0 }, unset: [] } }
    const applied = service.apply('local-web', change)
    assert(applied.status === 'applied')
    expect(applied.snapshot.values).toEqual({ allowed: false, limit: 0 })
    expect(applied.revision).toBe(baseRevision.replace(/:0$/, ':1'))
    expect(service.operation('local-web', { providerId, baseRevision, operationId: change.operationId })).toEqual(applied)

    await runAgentHostCommand(['rekey-config-store', '--config', path], 'unused', async () => { throw new Error('unused') }, () => undefined)
    const restored = service.get({ providerId }).snapshot
    expect(restored.values).toEqual(applied.snapshot.values)
    expect(restored.revision).not.toBe(applied.revision)
    expect(() => service.apply('local-web', change)).toThrow('存储已更换')
    expect(service.operation('local-web', { providerId, baseRevision: restored.revision, operationId: change.operationId })).toMatchObject({ status: 'unknown' })
  } finally {
    database.close()
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
})
