import { SOURCE_BY_ID } from '../../../shared/sources.js'
import { readDingtalkIdentity } from '../identity.js'
import { extractStandardScope, type ServerSourceStrategy } from './types.js'

export const dingtalkStrategy: ServerSourceStrategy = {
  descriptor: SOURCE_BY_ID.dingtalk,

  prepareConfig(config) {
    const identityRef = typeof config.identityRef === 'string' ? config.identityRef : undefined
    delete config.identityRef
    const dt = readDingtalkIdentity(identityRef)
    if (!dt?.clientId || !dt?.clientSecret) {
      throw new Error('请先在「机器人身份」页配置钉钉应用的 Client ID 和 Client Secret')
    }
    config.clientId = dt.clientId
    config.clientSecret = dt.clientSecret
    if (!(config.chats ?? []).length && config.otherChats !== 'mentions' && config.directMessages !== true) {
      throw new Error('钉钉来源至少要开启私聊、指定群或所有群的 @ 中的一项')
    }
  },

  extractConflictScope(project) {
    return extractStandardScope(project.dingtalk)
  },

  extractConfigScope: extractStandardScope,
}
