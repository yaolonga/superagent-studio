import { z } from 'zod'
import { managementAccess, managementDenied, managementReply, managementTimeout, MANAGEMENT_ACTION_BYTES,
  type ManagementActionQuery, type ManagementCommand, type ManagementGrant, type ManagementReply } from './management-actions.js'
export * from './management-actions.js'

/** v1 is a read-only view, never an HTTP request or a remote HTML document. */
export const MANAGEMENT_PREVIEW_VERSION = 1 as const
export const PREVIEW_PAGE_BYTES = 48 * 1024
export const previewResource = z.enum(['status', 'providers', 'workspaces'])
export type ManagementPreviewResource = z.infer<typeof previewResource>
export const previewRequest = z.strictObject({ resource: previewResource, cursor: z.uuid().optional() })
export type ManagementPreviewRequest = z.infer<typeof previewRequest>
export const managementTarget = z.strictObject({ nodeId: z.string().min(1).max(256), connection: z.uuid() })
export const previewQuery = managementTarget.extend({ resource: previewResource })
export type ManagementPreviewQuery = z.infer<typeof previewQuery>

const text = z.string().max(512)
const count = z.int().nonnegative()
const list = z.array(text).max(32)
const binary = z.object({ available: z.boolean(), version: text.optional() })
// Both endpoints project into the same allow-list. Only an authenticated connection selects the owner.
const rows = {
  status: z.object({ nodeId: text, hostname: text, platform: text, arch: text, agentHostVersion: text,
    access: managementAccess.optional(), secure: z.boolean().optional(), defaults: z.boolean().optional(), modelTest: z.boolean().optional(),
    scope: z.enum(['project', 'hub']), runningCount: count, git: binary, lfs: binary, checkedAt: text }),
  providers: z.object({ id: text, title: text, available: z.boolean(), checkedAt: text, version: text.optional(),
    authentication: z.enum(['known-valid', 'required', 'unknown']), defaultModel: text.optional(),
    configurable: z.boolean().optional(), authSupported: z.boolean().optional(), modelTestSupported: z.boolean().optional(),
    models: z.array(text).max(100).optional(), modelCount: count.optional(), installable: z.boolean().optional(),
    managedInstalled: z.boolean().optional(), managedVersion: text.optional(), installScope: text.optional(),
    npmPackage: text.optional(), installHint: text.optional(), providerConfig: z.object({ supported: z.boolean(),
      mode: z.enum(['cli', 'provider']), providerName: text.optional(), model: text.optional() }).optional(),
    capabilities: z.object({ inputModes: list, resume: list, cancellation: text, toolBridges: list, images: list, subagents: text }).optional() }),
  workspaces: z.object({ id: text, directory: z.string().max(4096), exists: z.boolean(), ownership: z.literal('ledger'),
    state: z.enum(['starting', 'running', 'idle', 'stopping', 'terminal', 'unknown', 'missing']),
    ownedWork: text.optional(), currentAttempt: z.boolean().optional(), ticketId: text, assignmentId: text,
    profileId: text, controllerId: text, attemptId: text, attemptNumber: count, providerId: text.optional(), runtimeId: text.optional(),
    repository: z.object({ name: text }).optional(), branch: text.optional(), createdAt: text, lastActivityAt: text.optional(),
    git: z.object({ kind: z.enum(['clean', 'dirty', 'not-git', 'unavailable']), changed: count, staged: count, untracked: count }).optional() }),
}
const page = previewRequest.extend({ items: z.array(z.unknown()).max(200), truncated: z.boolean().optional(), ledgerAvailable: z.boolean().optional() })
export type ManagementPreviewPage = z.infer<typeof page>
export function projectPreviewItems(resource: ManagementPreviewResource, items: unknown[]) {
  return items.map(item => rows[resource].parse(item))
}

export class PreviewConnectionChanged extends Error {
  override name = 'PreviewConnectionChanged'
}

// Grants cannot change on a live binding. A replacement socket or a new binding always renegotiates.
const grants = new WeakMap<object, { connection: string; grant: ManagementGrant }>()
export async function requestManagementAction(peer: object | undefined, query: ManagementActionQuery, signal: AbortSignal,
  current: () => boolean, status: () => Promise<unknown>,
  send: (command: ManagementCommand, timeout: number) => Promise<unknown>): Promise<ManagementReply> {
  const { command, connection } = query
  if (!peer || !current()) throw new PreviewConnectionChanged()
  try {
    // Verify the connection BEFORE handing any credentials to a transport, including older read-only nodes.
    let cached = grants.get(peer)
    if (cached?.connection !== connection) {
      const grant = rows.status.parse(await status())
      if (grant.nodeId !== query.nodeId || !current()) throw new PreviewConnectionChanged()
      cached = { connection, grant }
      grants.set(peer, cached)
    }
    const message = managementDenied(cached.grant, command.action)
    if (message) return { ok: false, code: 'denied', message }
    signal.throwIfAborted()
    const raw = await send(command, managementTimeout(command.action))
    signal.throwIfAborted()
    if (!raw || typeof raw !== 'object' || Buffer.byteLength(JSON.stringify(raw)) > MANAGEMENT_ACTION_BYTES) throw new Error('Invalid management response')
    return managementReply.parse(raw)
  } finally {
    if (!current()) throw new PreviewConnectionChanged()
  }
}
/** Bound the total time, frame count and item count, including for a faulty or outdated peer. */
export async function collectManagementPreview(resource: ManagementPreviewResource, signal: AbortSignal,
  isCurrent: () => boolean, request: (params: ManagementPreviewRequest, signal: AbortSignal) => Promise<unknown>) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  const cursors = new Set<string>()
  let cursor: string | undefined
  const items: unknown[] = []
  do {
    deadline.throwIfAborted()
    if (!isCurrent()) throw new PreviewConnectionChanged()
    const raw = await request({ resource, ...(cursor ? { cursor } : {}) }, deadline)
    deadline.throwIfAborted()
    if (!isCurrent()) throw new PreviewConnectionChanged()
    const reply = page.parse(raw)
    if (reply.resource !== resource || Buffer.byteLength(JSON.stringify(reply)) > PREVIEW_PAGE_BYTES
      || items.length + reply.items.length > 200 || (reply.cursor && (!reply.items.length || cursors.has(reply.cursor) || cursors.size >= 31))) {
      throw new Error('Invalid preview response')
    }
    items.push(...projectPreviewItems(resource, reply.items))
    cursor = reply.cursor
    if (cursor) cursors.add(cursor)
    else if (resource === 'workspaces') return { workspaces: items, truncated: reply.truncated, ledgerAvailable: reply.ledgerAvailable }
  } while (cursor)
  if (resource === 'providers') return { providers: items }
  if (items.length !== 1) throw new Error('Invalid preview status')
  return items[0]
}
