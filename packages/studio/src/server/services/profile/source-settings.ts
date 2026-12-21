import type { ManagementClient } from '../../infra/dsh-client.js'

interface SettingsBlock {
  revision: number
  value: Record<string, any>
}

export function normalizeSyncChat(raw: string): string {
  const value = String(raw ?? '').trim()
  if (value && !/^oc_[A-Za-z0-9]+$/.test(value)) throw new Error('同步群要以 oc_ 开头')
  return value
}

export function editSourcePolicy(
  policy: SettingsBlock | undefined,
  sourceId: string,
  expectedRevision: number | undefined,
  mutate: (section: Record<string, any>) => void,
) {
  if (!policy) throw new Error('读不到 policy 配置块')
  if (!Number.isInteger(expectedRevision)) throw new Error('策略配置版本缺失，请重新加载页面后再保存')
  if (expectedRevision !== policy.revision)
    throw new Error('策略配置已被其他页面修改，请重新加载后再保存（revision conflict）')
  const value = structuredClone(policy.value ?? {})
  value.sources ??= {}
  value.sources[sourceId] ??= {}
  if (!Array.isArray(value.sources[sourceId].allowed)) value.sources[sourceId].allowed = []
  mutate(value.sources[sourceId])
  return { value, revision: policy.revision }
}

export async function putSetting(client: ManagementClient, block: string, change: SettingsBlock) {
  const response = await fetch(`${client.base}/orchestrator/api/settings/${block}`, {
    method: 'PUT',
    headers: {
      'x-orchestrator-request': '1',
      origin: client.base,
      cookie: client.cookie,
      'content-type': 'application/json',
    },
    body: JSON.stringify(change),
    signal: AbortSignal.timeout(15_000),
  })
  const body = (await response.json().catch(() => ({}))) as any
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
  return body
}

/** Source writes may restart the plugin. Commit policy first and use only our returned revisions for compensation. */
export async function saveFeishuSettings(
  client: ManagementClient,
  entry: SettingsBlock,
  value: SettingsBlock['value'],
  policy: SettingsBlock | undefined,
  options: { syncChat: string; policyRevision?: number; creating: boolean },
  commitMetadata: () => void,
) {
  const chat = normalizeSyncChat(options.syncChat)
  const currentChat = policy?.value?.sources?.feishu?.syncChat ?? ''
  const expected = options.creating ? policy?.revision : options.policyRevision
  const change = editSourcePolicy(policy, 'feishu', expected, section => { section.syncChat = chat })
  const undo: Array<() => Promise<unknown>> = []
  async function save(block: string, next: SettingsBlock, original: SettingsBlock) {
    const result = await putSetting(client, block, next)
    if (!Number.isInteger(result.revision)) throw new Error(`${block} 写入后未返回版本，请重新加载并核对配置`)
    if (result.revision !== original.revision) {
      undo.push(() => putSetting(client, block, { value: original.value, revision: result.revision }))
    }
    return result
  }
  try {
    if (policy && chat !== currentChat) await save('policy', change, policy)
    const result = await save('source:feishu', { value, revision: entry.revision }, entry)
    commitMetadata()
    return result
  } catch (error) {
    const failures: string[] = []
    for (const rollback of undo.reverse()) {
      try { await rollback() } catch (failure) { failures.push(String(failure)) }
    }
    if (failures.length) throw new Error(`${String(error)}。配置回滚未完成，请重新加载核对。${failures.join('，')}`)
    throw error
  }
}
