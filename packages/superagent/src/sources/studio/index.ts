/** Studio global assistant source kind definition and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { sourceContext } from '../host.ts'
import type { SourceKind } from '../kind.ts'
import { bindStudioConfigReader, isLoopbackCallbackUrl, sendStudio, sendStudioArtifact, studioLink } from './channel.ts'
import { SOURCE } from './trigger.ts'

export { SOURCE, StudioIngestPayloadSchema, StudioOriginSchema, studioChannel, studioThreadId, studioTrigger, studioTriggerId } from './trigger.ts'
export type { StudioIngestPayload, StudioOrigin } from './trigger.ts'
export { isLoopbackCallbackUrl, sendStudio, sendStudioArtifact, studioLink } from './channel.ts'

export const StudioConfigSchema = z.object({
  callbackUrl: z.string().trim().default('').refine(isLoopbackCallbackUrl, 'callbackUrl must be a loopback http:// URL without credentials'),
  ingestSecret: z.string().trim().default(''),
  callbackToken: z.string().trim().default(''),
  allowedProjectId: z.string().trim().max(120).default(''),
  timeoutMs: z.number().int().min(1000).max(30_000).default(10_000),
  acceptFollowups: z.boolean().default(true),
}).strict()

export type StudioConfig = z.infer<typeof StudioConfigSchema>

export const studioKind: SourceKind<StudioConfig> = {
  kind: SOURCE,
  title: { zh: 'Studio 助手', en: 'Studio assistant' },
  description: {
    zh: '接收来自 SuperAgent Studio 全局助手经人工审批确认的任务交接，并将确认、追问、阻塞与结果回推回原全局会话。',
    en: 'Receives human-approved task handoffs from the SuperAgent Studio global assistant and posts replies back to the originating conversation.',
  },
  schema: StudioConfigSchema,
  fields: [
    {
      key: 'callbackUrl',
      type: 'text',
      label: { zh: 'Studio 回调地址', en: 'Studio callback URL' },
      placeholder: { zh: 'http://127.0.0.1:3091/api/assistant/callbacks/studio-source', en: 'http://127.0.0.1:3091/api/assistant/callbacks/studio-source' },
      hint: { zh: '仅允许本机回环 http:// 地址（由 Studio 启用时自动写入）。', en: 'Loopback http:// URL only; populated automatically by Studio.' },
    },
    {
      key: 'ingestSecret',
      type: 'secret',
      label: { zh: '入站签名密钥', en: 'Ingest signing secret' },
      hint: { zh: '用于校验 Studio → 项目任务投递的 HMAC-SHA256 签名。', en: 'Used to verify HMAC-SHA256 signatures from Studio.' },
    },
    {
      key: 'callbackToken',
      type: 'secret',
      label: { zh: '回推令牌', en: 'Callback token' },
      hint: { zh: '用于项目 → Studio 回推的每项目独立 Bearer 令牌，不复用管理台主密钥。', en: 'Per-project Bearer token for posting replies back to Studio.' },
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
    {
      key: 'timeoutMs',
      type: 'number',
      advanced: true,
      min: 1000,
      max: 30_000,
      label: { zh: '回推超时 / 毫秒', en: 'Callback timeout / ms' },
    },
  ],
  health: [SOURCE],
  scope({ meta }, config) {
    if (meta.direct !== true) return { listened: false, reason: 'direct_messages_not_allowed' }
    if (!config.ingestSecret) return { listened: false, reason: 'studio_not_configured' }
    return { listened: true, observed: false, row: 'dispatch' }
  },
  channel: {
    allowed: (_address, config) => Boolean(config.callbackUrl && config.callbackToken && isLoopbackCallbackUrl(config.callbackUrl)),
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
  const reader = () => {
    const instance = ctx.orchestrator.sources.instance<StudioConfig>(SOURCE)
    if (!instance?.enabled) return undefined
    return {
      callbackUrl: instance.config.callbackUrl,
      callbackToken: instance.config.callbackToken,
      timeoutMs: instance.config.timeoutMs,
    }
  }
  bindStudioConfigReader(reader)
  const sourceCtx = sourceContext(ctx.orchestrator, studioKind)
  const cfg = sourceCtx.config<StudioConfig>(SOURCE)
  if (cfg?.callbackUrl && cfg.ingestSecret && cfg.callbackToken) {
    sourceCtx.report(SOURCE, { state: 'ready', detail: 'Studio handoff channel ready' })
  } else {
    sourceCtx.report(SOURCE, { state: 'paused', detail: 'Waiting for Studio source credentials' })
  }
  ctx.effect(() => () => {
    bindStudioConfigReader(undefined)
    disposeKind()
  }, 'studio: source kind')
}
