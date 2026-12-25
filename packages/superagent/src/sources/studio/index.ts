/** Studio global assistant source kind definition and Cordis plugin entry (SSE stream mode). */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { sourceContext } from '../host.ts'
import type { SourceKind } from '../kind.ts'
import { sendStudio, sendStudioArtifact, studioLink } from './channel.ts'
import { SOURCE } from './trigger.ts'

export { SOURCE, StudioIngestPayloadSchema, StudioOriginSchema, studioChannel, studioThreadId, studioTrigger, studioTriggerId } from './trigger.ts'
export type { StudioIngestPayload, StudioOrigin } from './trigger.ts'
export { StudioEventBus, bindStudioEventBus, sendStudio, sendStudioAlert, sendStudioArtifact, studioEventBus, studioLink } from './channel.ts'
export type { StudioEventArtifact, StudioStreamAlert, StudioStreamEvent } from './channel.ts'

export const StudioConfigSchema = z.object({
  ingestSecret: z.string().trim().default(''),
  allowedProjectId: z.string().trim().max(120).default(''),
  acceptFollowups: z.boolean().default(true),
}).strict()

export type StudioConfig = z.infer<typeof StudioConfigSchema>

function projectAllowed(projectId: unknown, config: StudioConfig): boolean {
  return typeof projectId === 'string' && projectId.length > 0
    && (!config.allowedProjectId || config.allowedProjectId === projectId)
}

export const studioKind: SourceKind<StudioConfig> = {
  kind: SOURCE,
  title: { zh: 'Studio 助手', en: 'Studio assistant' },
  description: {
    zh: '接收来自 SuperAgent Studio 全局助手经人工审批确认的任务交接，并通过项目 SSE 事件流（Studio 主动拉取，无需反向回调）将确认、追问、阻塞与结果实时送回原全局会话。',
    en: 'Receives approved task handoffs from the SuperAgent Studio global assistant and streams replies back over an authenticated SSE stream.',
  },
  schema: StudioConfigSchema,
  fields: [
    {
      key: 'ingestSecret',
      type: 'secret',
      label: { zh: '签名密钥', en: 'Signing secret' },
      hint: { zh: '用于校验 Studio → 项目任务投递与 SSE 事件流订阅的每项目独立 HMAC-SHA256 密钥。', en: 'Per-project HMAC-SHA256 secret authenticating handoff ingest and SSE stream subscription.' },
    },
    {
      key: 'allowedProjectId',
      type: 'text',
      label: { zh: '绑定项目 ID', en: 'Bound project ID' },
      hint: { zh: '填写后只接受发给该项目的交接请求。', en: 'Rejects handoffs targeted at a different project ID.' },
    },
    {
      key: 'acceptFollowups',
      type: 'switch',
      label: { zh: '接受后续追问', en: 'Accept follow-ups' },
    },
  ],
  health: [SOURCE],
  scope({ meta }, config) {
    if (meta.direct !== true) return { listened: false, reason: 'direct_messages_not_allowed' }
    if (!config.ingestSecret) return { listened: false, reason: 'studio_not_configured' }
    if (!projectAllowed(meta.projectId, config)) return { listened: false, reason: 'studio_project_not_allowed' }
    if (meta.followUp === true && !config.acceptFollowups) return { listened: false, reason: 'studio_followups_disabled' }
    return { listened: true, observed: false, row: 'dispatch' }
  },
  channel: {
    allowed: (address, config) => Boolean(config.ingestSecret) && projectAllowed(address.projectId, config),
    send: (_host, message) => sendStudio(message),
    sendArtifact: (_host, message, artifact) => sendStudioArtifact(message, artifact),
    link: address => studioLink(address),
  },
  policy: {
    unnamed: { person: { zh: 'Studio 操作员', en: 'Studio operator' }, bot: { zh: 'Studio 系统', en: 'Studio system' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().trim().regex(/^[A-Za-z0-9._-]+$/), name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(u => u.id)).size === users.length, 'Duplicate operator ids').default([]),
    }).strict(),
    fields: [
      {
        key: 'allowed',
        type: 'rows',
        label: { zh: '能通过 Studio 发起交接的操作员', en: 'Studio operators who may hand off work' },
        columns: [
          { key: 'id', type: 'text', label: { zh: '操作员 ID', en: 'Operator ID' }, pattern: '[A-Za-z0-9._-]+' },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
        ],
      },
    ],
    explicit: {
      zh: '名单内的操作员在 Studio 审批卡片确认交接后，会以明确请求直接进入本项目的评估与工单流程。',
      en: 'An operator on the list confirming a handoff in Studio submits an explicit request.',
    },
    rows() {
      return [
        {
          id: 'dispatch',
          label: { zh: 'Studio 任务交接', en: 'Studio handoff' },
          note: { zh: '审批确认后投递', en: 'Approved handoff' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: false },
        },
      ]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_STUDIO_DISPATCH', description: { zh: '发起本工单的 Studio 交接 ID；非 Studio 来源时为空', en: 'Studio dispatch ID that originated this ticket' } },
    ],
    values: ({ trigger }) => ({
      DSH_SUPERAGENT_STUDIO_DISPATCH: trigger?.source === SOURCE ? String(trigger.meta.dispatchId ?? '') : '',
    }),
  },
}

export const name = 'dsh-superagent-studio'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  const disposeKind = ctx.orchestrator.sources.register(studioKind)
  const sourceCtx = sourceContext(ctx.orchestrator, studioKind)
  const cfg = sourceCtx.config<StudioConfig>(SOURCE)
  if (cfg?.ingestSecret) {
    sourceCtx.report(SOURCE, { state: 'ready', detail: 'Studio handoff stream ready' })
  } else {
    sourceCtx.report(SOURCE, { state: 'paused', detail: 'Waiting for Studio source secret' })
  }
  ctx.effect(() => () => {
    disposeKind()
  }, 'studio: source kind')
}
