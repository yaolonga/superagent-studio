/** Resolves an inbound Ticket attachment without exposing other control-plane files. */
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Only files physically contained in the Ticket's inbound attachment directory may
 * be fetched by a remote worker. Resolve symlinks before checking containment.
 */
export function resolveRemoteInboundAttachment(ticketWorkDir: string | undefined, requestedPath: string): string {
  if (!ticketWorkDir) throw new Error('ARTIFACT_TICKET_WORKSPACE_REQUIRED: Ticket workspace is unavailable')

  let realWorkDir: string
  let attachmentRoot: string
  let requested: string
  try {
    realWorkDir = realpathSync(ticketWorkDir)
    attachmentRoot = realpathSync(join(realWorkDir, '.dsh-attachments'))
    requested = realpathSync(requestedPath)
  } catch {
    throw new Error('ARTIFACT_NOT_FOUND: Ticket attachment does not exist')
  }

  if (!isWithin(realWorkDir, attachmentRoot) || !isWithin(attachmentRoot, requested)) {
    throw new Error('ARTIFACT_PATH_DENIED: Remote workers may read only this Ticket’s inbound attachments')
  }
  if (!statSync(requested).isFile()) throw new Error('ARTIFACT_NOT_FILE: Requested attachment is not a regular file')
  return requested
}
