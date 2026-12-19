import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import { REMOTE_ERROR_CODES } from '@superagent-studio/contracts/remote-protocol'
import { JsonRpcRemoteError } from '../json-rpc-peer.ts'

export const PUBLISH_ARTIFACT = 'publish_artifact'
export const ARTIFACT_UPLOAD_VERSION = 1
export const ARTIFACT_FILE_LIMIT = 512 * 1024 * 1024
export const ARTIFACT_UPLOAD_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export const publishArtifactSchema = {
  name: PUBLISH_ARTIFACT,
  description: 'Publish a file from this worker workspace and return its artifactId for orchestrator_report. Use a workspace-relative path.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['relativePath'],
    properties: { relativePath: { type: 'string' }, caption: { type: 'string', maxLength: 500 } },
  },
}

export interface ArtifactDownloadRequest {
  ref: AttemptRef
  path: string
  transferKey: string
}

export interface ArtifactOffer {
  ref: AttemptRef
  key: string
  requestKey?: string
  fileName: string
  caption?: string
  size: number
  sha256: string
}

export interface ArtifactUploadStatus {
  uploadId: string
  offset: number
  size: number
  state: 'uploading' | 'paused' | 'cancelled' | 'published'
  artifactId?: string
}

export function artifactError(code: string, message: string, retryable = false): JsonRpcRemoteError {
  return new JsonRpcRemoteError({ code: REMOTE_ERROR_CODES.INTERNAL_ERROR, message,
    data: { code, message, phase: 'tool', retryable } })
}

export function validateOffer(offer: ArtifactOffer): void {
  if (!offer?.ref?.scope || !/^[a-f0-9]{64}$/.test(offer.key) || !/^[a-f0-9]{64}$/.test(offer.sha256)
    || (offer.requestKey !== undefined && !/^[a-f0-9]{64}$/.test(offer.requestKey))
    || typeof offer.fileName !== 'string' || !offer.fileName || offer.fileName.length > 255
    || /^[.]{1,2}$|[\x00-\x1f\x7f/\\:]/.test(offer.fileName)
    || (offer.caption !== undefined && (typeof offer.caption !== 'string' || offer.caption.length > 500))
    || !Number.isSafeInteger(offer.size) || offer.size < 0 || offer.size > ARTIFACT_FILE_LIMIT) {
    throw artifactError('ARTIFACT_INVALID', 'Invalid artifact name, size, or metadata')
  }
}

export function uploadIdOf(params: { uploadId: string }): string {
  if (typeof params?.uploadId !== 'string' || !ARTIFACT_UPLOAD_ID.test(params.uploadId)) {
    throw artifactError('ARTIFACT_INVALID', 'Invalid upload ID')
  }
  return params.uploadId
}
