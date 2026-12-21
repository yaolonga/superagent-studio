import type { ManagementClient } from '../../infra/dsh-client.js'

export interface PromptSnapshot {
  revision: number
  config: Record<string, unknown> & { delivery: string }
}

export interface DeliveryChange {
  before: PromptSnapshot
  expectedDelivery: string
  after?: PromptSnapshot
}

export async function readPromptSnapshot(client: ManagementClient): Promise<PromptSnapshot> {
  const view = await client.get('prompts')
  const current = view?.current
  if (
    !current ||
    !Number.isInteger(current.revision) ||
    !current.config ||
    typeof current.config.delivery !== 'string'
  ) {
    throw new Error('读取运行时提示词版本失败')
  }
  return { revision: current.revision, config: current.config }
}

/** 每次冲突都基于最新配置重建 delivery；其它提示词字段不变，保存后必须回读核对。 */
export async function syncDeliveryPrompt(
  client: ManagementClient,
  buildDelivery: (current: string) => string,
  onWrite?: (change: DeliveryChange) => void,
  verify: (actual: string, expected: string) => boolean = (actual, expected) => actual === expected,
): Promise<DeliveryChange> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await readPromptSnapshot(client)
    const expectedDelivery = buildDelivery(before.config.delivery)
    const change: DeliveryChange = { before, expectedDelivery }
    if (expectedDelivery === before.config.delivery) return { ...change, after: before }
    let response: Response
    try {
      response = await fetch(`${client.base}/orchestrator/api/prompts`, {
        method: 'PUT',
        headers: {
          'x-orchestrator-request': '1',
          origin: client.base,
          cookie: client.cookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          config: { ...before.config, delivery: expectedDelivery },
          baseRevision: before.revision,
        }),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (error) {
      // 连接中断时服务端可能已经提交；调用者可只补偿仍由本操作拥有的 managed 段。
      onWrite?.(change)
      throw error
    }
    if (response.status === 409 && attempt < 2) continue
    if (!response.ok) {
      if (response.status >= 500) onWrite?.(change)
      const body = (await response.json().catch(() => ({}))) as { error?: string }
      throw new Error(`保存运行时提示词失败：${body.error || `HTTP ${response.status}`}`)
    }
    onWrite?.(change)
    change.after = await readPromptSnapshot(client)
    if (!verify(change.after.config.delivery, expectedDelivery)) {
      throw new Error('运行时提示词回读与发布规则不一致，请重新加载后检查')
    }
    return change
  }
  throw new Error('运行时提示词正在被修改，请稍后重试')
}

function ownedBlock(current: string, name: string): { text: string; start: number; end: number } | null {
  const startMarker = `<!-- dsh-sam:${name}:start -->`
  const endMarker = `<!-- dsh-sam:${name}:end -->`
  const start = current.indexOf(startMarker)
  const end = current.indexOf(endMarker)
  if (start < 0 && end < 0) return null
  if (
    start < 0 ||
    end < start ||
    current.indexOf(startMarker, start + startMarker.length) >= 0 ||
    current.indexOf(endMarker, end + endMarker.length) >= 0
  )
    throw new Error(`${name} 标记已损坏`)
  return { text: current.slice(start, end + endMarker.length), start, end: end + endMarker.length }
}

/** 逐段补偿本次仍拥有的模板与发布段；保留其它正文及提示词字段的并发修改。 */
export async function rollbackDeliveryPrompt(
  client: ManagementClient,
  change: DeliveryChange,
): Promise<void> {
  let conflicts: string[] = []
  await syncDeliveryPrompt(client, (current) => {
    conflicts = []
    if (current === change.before.config.delivery) return current
    if (current === change.expectedDelivery) return change.before.config.delivery
    let next = current
    for (const name of ['template-delivery', 'release-workflow']) {
      try {
        const before = ownedBlock(change.before.config.delivery, name)
        const expected = ownedBlock(change.expectedDelivery, name)
        const actual = ownedBlock(next, name)
        if (actual?.text === before?.text) continue
        if (actual?.text !== expected?.text) {
          conflicts.push(`${name} 已被再次修改`)
          continue
        }
        next = actual
          ? next.slice(0, actual.start) + (before?.text ?? '') + next.slice(actual.end)
          : `${before?.text ?? ''}\n\n${next}`
      } catch (error) {
        conflicts.push(String((error as Error).message))
      }
    }
    return next
  })
  if (conflicts.length) throw new Error(`${conflicts.join('；')}，未覆盖后续修改，请重新核对配置`)
}
