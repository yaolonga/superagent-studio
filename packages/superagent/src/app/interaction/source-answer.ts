/** 当前部署与来源授权检查；卡片选择通过专用领域命令定向投递，不进入普通消息广播。 */
import type { AnswerAttentionRequest, AnswerAttentionResult, Engine, Ticket, Trigger } from '@superagent-studio/core'
import type { Deployment } from '../../deployment.ts'
import { executionMatchesDeployment } from '../../execution/application/repository-origin.ts'
import { allowedSender, type Settings } from '../../policy.ts'
import type { SourceRegistry } from '../../sources/registry.ts'

export interface SourceAnswerHost {
  configured(): boolean
  closing(): boolean
  readonly deployment: Deployment
  settings(): Settings
  readonly sources: Pick<SourceRegistry, 'instance' | 'scope' | 'channelAllowed'>
  readonly tickets: { get(id: string): Ticket | undefined }
  readonly triggers: { get(id: string): Trigger | undefined }
  readonly engine: Pick<Engine, 'answerAttention'>
  requestPass(): void
}

/** 使用点击发生时的名单、接收范围和冻结仓库身份；旧连接或旧授权不能继续操作。 */
export function answerFromSource(host: SourceAnswerHost, source: string, request: AnswerAttentionRequest): AnswerAttentionResult {
  if (!host.configured() || host.closing()) return { status: 'stale' }
  const { trigger } = request
  if (!trigger.human || trigger.source !== source || trigger.actor.source !== source || !trigger.actor.id || trigger.channel?.source !== source) {
    return { status: 'forbidden' }
  }
  const settings = host.settings()
  if (!host.sources.instance(source)?.enabled || !allowedSender(settings, trigger.actor)
    || !host.sources.scope(trigger).listened || !host.sources.channelAllowed(trigger.channel)) return { status: 'forbidden' }
  const ticket = host.tickets.get(request.ticketId)
  if (!ticket || !executionMatchesDeployment(ticket, host.triggers.get(ticket.origin.triggerId), host.deployment)) return { status: 'stale' }
  const result = host.engine.answerAttention(request)
  if (result.status === 'accepted') host.requestPass()
  return result
}
