import type { ExecutionScope } from './hosted.js'
import { canonicalDigest } from './canonical-digest.js'

export function remoteHeadBranch(scope: Pick<ExecutionScope, 'controllerId' | 'profileId' | 'ticketId'>, name: string): string {
  return `ticket/${canonicalDigest([scope.controllerId ?? '', scope.profileId, scope.ticketId]).slice(0, 16)}/${name}`
}
