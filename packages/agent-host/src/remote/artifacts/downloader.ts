import { createHash } from 'node:crypto'
import { copyFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import type { RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import type { JsonRpcPeer } from '../json-rpc-peer.ts'
import { sameAttemptRef } from '../ownership.ts'
import { artifactError } from './protocol.ts'
import { bindArtifactReceiver } from './receiver.ts'
import type { ArtifactStore } from './store.ts'

/** Node-side inbox. It accepts only a file that this connection is actively requesting. */
export class ArtifactDownloader {
  private readonly requested = new Map<string, { ref: AttemptRef; signal: AbortSignal }>()
  private tail = Promise.resolve()

  constructor(private readonly peer: JsonRpcPeer, transport: RemoteTransport, private readonly store: ArtifactStore) {
    let connected = true
    transport.onClose(() => { connected = false })
    bindArtifactReceiver(peer, transport.binary!, store, (ref, key) => {
      const request = key ? this.requested.get(key) : undefined
      if (!connected || !request || request.signal.aborted || !sameAttemptRef(ref, request.ref)) {
        throw artifactError('ARTIFACT_NOT_REQUESTED', 'This connection has not requested the artifact')
      }
    })
  }

  fetch(ref: AttemptRef, path: string, directory: string, signal: AbortSignal): Promise<string> {
    const next = this.tail.then(() => this.download(ref, path, directory, signal))
    this.tail = next.then(() => {}, () => {})
    return next
  }

  private async download(ref: AttemptRef, path: string, directory: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const transferKey = createHash('sha256').update(path).digest('hex')
    this.requested.set(transferKey, { ref, signal })
    try {
      const { artifactId } = await this.peer.request<{ ref: AttemptRef; path: string; transferKey: string }, { artifactId: string }>(
        'artifact.fetchBinary', { ref, path, transferKey }, 120_000, signal)
      const artifact = this.store.published(artifactId)
      if (!artifact || artifact.requestKey !== transferKey || !sameAttemptRef(ref, artifact.ref)) {
        throw artifactError('ARTIFACT_NOT_FOUND', 'Downloaded artifact was not verified for this attempt')
      }
      const targetDir = join(directory, artifactId)
      await mkdir(targetDir, { recursive: true, mode: 0o700 })
      const extension = /\.[a-z0-9]{1,12}$/i.exec(artifact.fileName)?.[0] ?? ''
      const name = /^[a-z0-9_-][a-z0-9_.-]{0,127}$/i.test(artifact.fileName) && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(artifact.fileName)
        ? artifact.fileName : `attachment${extension}`
      const target = join(targetDir, name)
      await copyFile(artifact.path, target)
      return target
    } finally {
      this.requested.delete(transferKey)
    }
  }
}
