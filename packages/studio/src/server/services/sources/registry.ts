import { dingtalkStrategy } from './dingtalk.js'
import { feishuStrategy } from './feishu.js'
import { studioStrategy } from './studio.js'
import type { ServerSourceStrategy } from './types.js'

export const ALL_SOURCE_STRATEGIES: readonly ServerSourceStrategy[] = [feishuStrategy, dingtalkStrategy, studioStrategy]

const STRATEGY_MAP = new Map<string, ServerSourceStrategy>(
  ALL_SOURCE_STRATEGIES.map((strategy) => [strategy.descriptor.id, strategy]),
)

export function getSourceStrategy(id: string): ServerSourceStrategy | undefined {
  return STRATEGY_MAP.get(id)
}
