import { createHash } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep, win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import type { RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import { JsonRpcRemoteError, type JsonRpcPeer } from '../json-rpc-peer.ts'
import { ARTIFACT_CHUNK_LIMIT, encodeArtifactChunk } from './chunk.ts'
import { ARTIFACT_FILE_LIMIT, artifactError, validateOffer, type ArtifactOffer, type ArtifactUploadStatus } from './protocol.ts'
import { sha256File } from './store.ts'

export async function prepareArtifact(ref: AttemptRef, workspace: string, input: unknown, signal: AbortSignal) {
  const { relativePath, caption } = (input ?? {}) as { relativePath?: unknown; caption?: unknown }
  if (typeof relativePath !== 'string' || !relativePath || /[:\0]/.test(relativePath) || win32.isAbsolute(relativePath)
    || relativePath.split(/[\\/]/).some(part => part === '..') || (caption !== undefined && typeof caption !== 'string')) {
    throw artifactError('ARTIFACT_PATH_INVALID', 'Use a relative path inside the worker workspace')
  }
  const root = await realpath(workspace)
  const path = await realpath(resolve(root, relativePath))
  const location = relative(root, path)
  if (!location || isAbsolute(location) || location === '..' || location.startsWith(`..${sep}`)) {
    throw artifactError('ARTIFACT_PATH_INVALID', 'Artifact is outside the worker workspace')
  }
  return prepareArtifactFile(ref, path, location, caption, signal)
}

export async function prepareArtifactFile(ref: AttemptRef, path: string, location: string, caption: string | undefined, signal: AbortSignal, requestKey?: string) {
  const info = await stat(path)
  if (!info.isFile() || info.size > ARTIFACT_FILE_LIMIT) throw artifactError('ARTIFACT_INVALID', 'Artifact must be a regular file within the size limit')
  const sha256 = await sha256File(path, signal)
  const key = createHash('sha256').update(JSON.stringify([requestKey ?? location, sha256, caption])).digest('hex')
  const offer = { ref, key, ...(requestKey ? { requestKey } : {}), fileName: basename(location), caption, size: info.size, sha256 }
  validateOffer(offer)
  return { offer, path, info }
}

type PreparedArtifact = Awaited<ReturnType<typeof prepareArtifact>>

/** Serializes uploads on a connection to match its one-block receive window. */
export class ArtifactSender {
  private tail = Promise.resolve()

  constructor(private readonly peer: JsonRpcPeer, private readonly binary: NonNullable<RemoteTransport['binary']>) {}

  upload(source: PreparedArtifact, signal: AbortSignal, authorize?: () => void): Promise<{ artifactId: string }> {
    const next = this.tail.then(() => this.send(source, signal, authorize))
    this.tail = next.then(() => {}, () => {})
    return next
  }

  private trySend(frame: Uint8Array): boolean {
    try { return this.binary.trySend(frame) } catch {
      throw artifactError('NODE_UNAVAILABLE', 'Artifact connection closed during send', true)
    }
  }

  private async send({ offer, path, info }: PreparedArtifact, signal: AbortSignal, authorize?: () => void): Promise<{ artifactId: string }> {
    signal.throwIfAborted()
    authorize?.()
    let status = await this.peer.request<ArtifactOffer, ArtifactUploadStatus>('artifact.begin', offer, 15_000, signal)
    if (status.artifactId) return { artifactId: status.artifactId }
    const params = { uploadId: status.uploadId }
    if (status.state === 'paused') status = await this.peer.request('artifact.resume', params, 15_000, signal)
    if (status.state !== 'uploading' || !Number.isSafeInteger(status.offset) || status.offset < 0 || status.offset > offer.size) {
      throw artifactError('ARTIFACT_STATE', 'Upload cannot be resumed')
    }
    const file = await open(path, 'r')
    const matchesSource = async () => {
      const now = await file.stat()
      if (now.size !== info.size || now.mtimeMs !== info.mtimeMs || now.ino !== info.ino || now.dev !== info.dev || now.ctimeMs !== info.ctimeMs) {
        throw artifactError('ARTIFACT_SOURCE_CHANGED', 'Artifact changed during transfer. Publish its current version again.')
      }
    }
    try {
      await matchesSource()
      const buffer = Buffer.allocUnsafe(Math.min(offer.size, ARTIFACT_CHUNK_LIMIT))
      for (let offset = status.offset; offset < offer.size;) {
        signal.throwIfAborted()
        authorize?.()
        const length = Math.min(buffer.length, offer.size - offset)
        const { bytesRead } = await file.read(buffer, 0, length, offset)
        if (bytesRead !== length) throw artifactError('ARTIFACT_SOURCE_CHANGED', 'Artifact was truncated during upload')
        const frame = encodeArtifactChunk({ transferId: status.uploadId, offset, bytes: buffer.subarray(0, length) })
        const until = Date.now() + 15_000
        while (!this.trySend(frame)) {
          if (Date.now() >= until) throw artifactError('ARTIFACT_BACKPRESSURE', 'Artifact transport is unavailable', true)
          await delay(25, undefined, { signal })
        }
        status = await this.peer.request('artifact.checkpoint', params, 15_000, signal)
        offset += length
        if (status.uploadId !== params.uploadId || status.offset !== offset) throw artifactError('ARTIFACT_OFFSET', 'Receiver did not confirm the expected offset')
      }
      await matchesSource()
      authorize?.()
      status = await this.peer.request('artifact.finish', params, 30_000, signal)
      if (!status.artifactId) throw artifactError('ARTIFACT_INCOMPLETE', 'Receiver did not publish the artifact')
      return { artifactId: status.artifactId }
    } finally {
      await file.close()
    }
  }
}

export async function publishPreparedArtifact(
  source: PreparedArtifact,
  resolveBridge: () => { artifacts?: ArtifactSender } | undefined,
  signal: AbortSignal,
): Promise<{ artifactId: string }> {
  while (true) {
    signal.throwIfAborted()
    const bridge = resolveBridge()
    if (bridge) {
      if (!bridge.artifacts) throw artifactError('ARTIFACT_UNSUPPORTED', 'The control plane does not support binary artifact uploads')
      try { return await bridge.artifacts.upload(source, signal) } catch (error) {
        if (!(error instanceof JsonRpcRemoteError) || !error.executionError?.retryable) throw error
      }
    }
    await delay(250, undefined, { signal })
  }
}
