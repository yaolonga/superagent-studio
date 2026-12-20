import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { latestAssignment, latestReport, type Ticket } from '@superagent-studio/core'
import { sameAttemptRef } from '@superagent-studio/agent-host/remote/ownership'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import type { ArtifactStore } from '@superagent-studio/agent-host/remote/artifacts/store'
import { IMAGE_MIME_BY_EXT } from '../sources/media.ts'

export function validateReportArtifacts(store: ArtifactStore | undefined, ids: string[], ref?: AttemptRef): void {
  if (ids.some(id => {
    const artifact = store?.published(id)
    return !artifact || !ref || !sameAttemptRef(artifact.ref, ref)
  })) throw new Error('Choose published artifacts from this execution Attempt')
}

export function reportArtifact(store: ArtifactStore | undefined, ticket: Ticket, id: string) {
  const report = latestReport(ticket)
  if (!report?.artifactIds?.includes(id)) return undefined
  const artifact = store?.published(id)
  return artifact?.ref.scope.ticketId === ticket.id && artifact.ref.scope.assignmentId === latestAssignment(ticket)?.id ? artifact : undefined
}

export function listReportArtifacts(store: ArtifactStore | undefined, ticket: Ticket) {
  return (latestReport(ticket)?.artifactIds ?? []).flatMap(id => {
    const artifact = reportArtifact(store, ticket, id)
    if (!artifact) return []
    const { artifactId, fileName, caption, size, sha256 } = artifact
    return [{ artifactId, fileName, caption, size, sha256 }]
  })
}

export async function attachReportImage(agent: Agent, artifact: NonNullable<ReturnType<typeof reportArtifact>>, signal: AbortSignal) {
  const attachments = agent.ctx.get('attachments')
  const llm = agent.ctx.get('llm')
  const route = agent.session.requestHeader()?.config
  const provider = route?.provider ?? agent.options.provider
  const model = route?.model ?? agent.options.model
  if (!attachments || !llm || !provider || !model) throw new Error('The current Session cannot attach images')
  const info = await llm.resolveModelInfo(provider, model, signal)
  if (!info.inputModalities?.includes('image')) throw new Error('The current model cannot inspect images')
  const mediaType = IMAGE_MIME_BY_EXT[extname(artifact.fileName).toLowerCase()] as ImageMediaType | undefined
  if (!mediaType || artifact.size > Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)) {
    throw new Error('The artifact is not a supported image within the Session size limit')
  }
  const data = await readFile(artifact.path, { signal })
  signal.throwIfAborted()
  if (data.length !== artifact.size || createHash('sha256').update(data).digest('hex') !== artifact.sha256) {
    throw new Error('The published image has changed. Request a new artifact.')
  }
  return attachments.saveImage({ data, mediaType, name: artifact.fileName })
}
