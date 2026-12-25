import { SOURCE_BY_ID } from '../../../shared/sources.js'
import type { ServerSourceStrategy, SourceScope } from './types.js'

const EMPTY_SCOPE: SourceScope = {
  identityRef: 'default',
  chatIds: [],
  directMessages: false,
  broad: false,
}

export const studioStrategy: ServerSourceStrategy = {
  descriptor: SOURCE_BY_ID.studio,

  prepareConfig() {
    // SSE 事件流模式无需配置反向 callbackUrl，全部鉴权走项目独立 HMAC ingestSecret。
  },

  // Studio 助手来源为每项目独立密钥，不会产生跨项目群聊或私聊冲突。
  extractConflictScope: () => EMPTY_SCOPE,
  extractConfigScope: () => EMPTY_SCOPE,
}
