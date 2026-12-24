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

  prepareConfig(config) {
    const callbackUrl = typeof config.callbackUrl === 'string' ? config.callbackUrl.trim() : ''
    if (callbackUrl) {
      let parsed: URL
      try {
        parsed = new URL(callbackUrl)
      } catch {
        throw new Error('Studio 回调地址格式无效')
      }
      const host = parsed.hostname.toLowerCase()
      if (parsed.protocol !== 'http:' || parsed.username || parsed.password
        || (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1')) {
        throw new Error('Studio 回调地址仅允许本机回环 http:// 地址')
      }
    }
  },

  // Studio 助手来源为每项目独立密钥，不会产生跨项目群聊或私聊冲突。
  extractConflictScope: () => EMPTY_SCOPE,
  extractConfigScope: () => EMPTY_SCOPE,
}
