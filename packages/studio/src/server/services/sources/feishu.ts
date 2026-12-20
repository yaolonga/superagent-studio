import { posix } from 'node:path'
import { SOURCE_BY_ID } from '../../../shared/sources.js'
import { rtExists } from '../../infra/runtime.js'
import { resolveFeishuCli } from '../identity.js'
import { extractStandardScope, type ServerSourceStrategy } from './types.js'

export const feishuStrategy: ServerSourceStrategy = {
  descriptor: SOURCE_BY_ID.feishu,

  prepareConfig(config, { runtime }) {
    const identityRef = typeof config.identityRef === 'string' ? config.identityRef : undefined
    delete config.identityRef
    if (identityRef) {
      config.cli = resolveFeishuCli(identityRef)
    } else if (!config.cli && runtime) {
      config.cli = `${runtime}/bin/lark-bot`
    }
    if (!(config.chats ?? []).length && config.otherChats !== 'mentions' && config.directMessages !== true) {
      throw new Error('飞书来源至少要开启私聊、选一个群或勾选「接收所有群的 @」')
    }
  },

  extractConflictScope(project) {
    return extractStandardScope(project.feishu)
  },

  extractConfigScope: extractStandardScope,

  extraDoctorCheck({ profile, runtimeHome, add }) {
    const botConfig = posix.join(runtimeHome, '.lark-cli-dsh-superagent', 'config.json')
    add(
      `p:${profile}:feishu-bot`,
      `${profile} · 飞书 bot 配置`,
      rtExists(botConfig) ? 'ok' : 'fail',
      rtExists(botConfig) ? botConfig : '还没有 robot-only 配置',
      'printf %s "$SECRET" | lark-cli config init --app-id cli_xxx --app-secret-stdin',
    )
  },
}
