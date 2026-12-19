import type { RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import type { JsonRpcPeer } from '../json-rpc-peer.ts'
import { decodeArtifactChunk } from './chunk.ts'
import { artifactError, uploadIdOf, type ArtifactOffer, type ArtifactUploadStatus } from './protocol.ts'
import type { ArtifactStore, AuthorizeArtifact } from './store.ts'

/** A single unacknowledged block per connection bounds receive memory independently of file size. */
export function bindArtifactReceiver(
  peer: JsonRpcPeer,
  binary: NonNullable<RemoteTransport['binary']>,
  store: ArtifactStore,
  authorize: AuthorizeArtifact,
): void {
  let finishing = false
  let pending: { id: string; write: Promise<{ error?: unknown }> } | undefined
  binary.onMessage(bytes => {
    if (pending) return peer.close(1008, 'Unacknowledged artifact block')
    let chunk
    try { chunk = decodeArtifactChunk(bytes) } catch { return peer.close(1008, 'Invalid artifact block') }
    pending = { id: chunk.transferId, write: store.write(chunk, authorize).then(() => ({}), error => ({ error })) }
  })
  peer.onRequest<ArtifactOffer, ArtifactUploadStatus>('artifact.begin', async (offer, signal) => {
    if (offer?.ref?.scope) authorize(offer.ref, offer.requestKey)
    await store.sweep()
    signal.throwIfAborted()
    return store.begin(offer, authorize)
  })
  peer.onRequest('artifact.status', params => store.status(uploadIdOf(params as { uploadId: string }), authorize))
  peer.onRequest('artifact.checkpoint', async (params: { uploadId: string }) => {
    const id = uploadIdOf(params)
    const block = pending
    if (!block) return store.status(id, authorize)
    if (block.id !== id) throw artifactError('ARTIFACT_OFFSET', 'No pending block for this upload')
    try {
      const result = await block.write
      if (result.error) throw result.error
      return store.status(id, authorize)
    } finally {
      if (pending === block) pending = undefined
    }
  })
  peer.onRequest('artifact.pause', (params: { uploadId: string }) => store.transition(uploadIdOf(params), 'paused', authorize))
  peer.onRequest('artifact.resume', (params: { uploadId: string }) => store.transition(uploadIdOf(params), 'uploading', authorize))
  peer.onRequest('artifact.cancel', (params: { uploadId: string }) => store.cancel(uploadIdOf(params), authorize))
  peer.onRequest('artifact.finish', async (params: { uploadId: string }, signal) => {
    if (finishing) throw artifactError('ARTIFACT_BUSY', 'Connection is already verifying an upload', true)
    finishing = true
    try { return await store.finish(uploadIdOf(params), authorize, signal) } finally { finishing = false }
  })
}
