import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import type { AttemptRef } from '../src/execution/contracts/hosted.ts'
import { REMOTE_PROTOCOL_VERSION } from '../src/execution/contracts/remote-protocol.ts'
import { encodeArtifactChunk } from '../src/execution/remote/artifacts/chunk.ts'
import { artifactError, type ArtifactOffer, type ArtifactUploadStatus } from '../src/execution/remote/artifacts/protocol.ts'
import { ArtifactSender, prepareArtifact } from '../src/execution/remote/artifacts/sender.ts'
import { ArtifactDownloader } from '../src/execution/remote/artifacts/downloader.ts'
import { ArtifactStore } from '../src/execution/remote/artifacts/store.ts'
import { JsonRpcPeer } from '../src/execution/remote/json-rpc-peer.ts'
import { RemoteNodeRegistry } from '../src/execution/remote/node-registry.ts'
import { sameAttemptRef } from '../src/execution/remote/ownership.ts'
import { connectWebSocketTransport, RemoteWsServer } from '../src/execution/remote/ws-transport.ts'

const ref: AttemptRef = {
  runId: 'run', attemptId: 'attempt', attemptNumber: 1, fence: 1,
  scope: { ticketId: 'ticket', assignmentId: 'assignment', nodeId: 'node', controllerId: 'control', profileId: 'test' },
}
const owner = { controllerId: 'control', profileId: 'test' }
const cleanups: Array<() => Promise<unknown> | void> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-artifacts-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  let current = ref
  return {
    dir,
    revoke: () => { current = { ...ref, fence: 2 } },
    async start(downloadPath?: string) {
      const db = new DatabaseSync(join(dir, 'artifacts.sqlite'))
      db.exec('PRAGMA synchronous=FULL')
      const store = new ArtifactStore(db, join(dir, 'data'))
      const registry = new RemoteNodeRegistry({ owner, artifactUploads: { store, authorize(node, candidate) {
        if (node !== 'node' || !sameAttemptRef(current, candidate)) throw artifactError('ATTEMPT_INVALID', 'Wrong execution')
      } }, ...(downloadPath ? { resolveArtifactDownload(node: string, params: { ref: AttemptRef }) {
        if (node !== 'node' || !sameAttemptRef(params.ref, current)) throw artifactError('ATTEMPT_INVALID', 'Wrong execution')
        return downloadPath
      } } : {}) })
      const server = new RemoteWsServer({ host: '127.0.0.1', port: 0, registry })
      const address = await server.start()
      let stopped = false
      const stop = async () => {
        if (stopped) return
        stopped = true
        await server.stop()
        db.close()
      }
      cleanups.push(stop)
      return { store, stop, async connect(nodeId = 'node', handshake = true) {
        const transport = await connectWebSocketTransport(`ws://127.0.0.1:${address.port}/ws/nodes`)
        const peer = new JsonRpcPeer(transport)
        cleanups.push(() => peer.close())
        if (handshake) {
          const hello = await peer.request('node.hello', { nodeId, nodeIncarnation: 'test', protocolVersion: REMOTE_PROTOCOL_VERSION,
            minSupportedVersion: REMOTE_PROTOCOL_VERSION, hostname: 'test', platform: process.platform, arch: process.arch,
            artifactUploadVersion: 1, artifactDownloadVersion: 1, agentHostVersion: 'test', providers: [], activeAttempts: [] })
          expect(hello).toMatchObject({ accepted: true, artifactUploadVersion: 1 })
        }
        return { peer, transport, binary: transport.binary! }
      } }
    },
  }
}

async function block(client: Awaited<ReturnType<Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['start']>>['connect']>>,
  uploadId: string, offset: number, bytes: Uint8Array) {
  expect(client.binary.trySend(encodeArtifactChunk({ transferId: uploadId, offset, bytes }))).toBe(true)
  return client.peer.request<{ uploadId: string }, ArtifactUploadStatus>('artifact.checkpoint', { uploadId })
}

it('resumes an upload above the old inline limit after reopening both endpoints', async () => {
  const env = await fixture()
  const bytes = Buffer.alloc(3 * 1024 * 1024, 42)
  const path = join(env.dir, 'proof.bin')
  await writeFile(path, bytes)
  const signal = AbortSignal.timeout(12_000)
  const source = await prepareArtifact(ref, env.dir, { relativePath: 'proof.bin' }, signal)
  const first = await env.start()
  const client = await first.connect()
  const { uploadId } = await client.peer.request<ArtifactOffer, ArtifactUploadStatus>('artifact.begin', source.offer)
  expect(await block(client, uploadId, 0, bytes.subarray(0, 65536))).toMatchObject({ offset: 65536 })
  client.peer.close()
  await first.stop()
  // Simulate a crash after writing bytes but before publishing the durable checkpoint.
  await writeFile(join(env.dir, 'data', uploadId), Buffer.concat([bytes.subarray(0, 65536), Buffer.alloc(128, 5)]))
  const second = await env.start()
  const replacement = await second.connect()
  expect(await replacement.peer.request('artifact.status', { uploadId })).toMatchObject({ offset: 65536 })
  const sender = new ArtifactSender(replacement.peer, replacement.binary)
  expect(await sender.upload(source, signal)).toEqual({ artifactId: uploadId })
  expect(await sender.upload(source, signal)).toEqual({ artifactId: uploadId })
  expect((await readFile(second.store.published(uploadId)!.path)).equals(bytes)).toBe(true)
  const file = (await second.store.verified(uploadId))!.path
  const changed = Buffer.from(bytes)
  changed[0] = changed[0]! ^ 1
  await writeFile(file, changed)
  expect(await second.store.verified(uploadId)).toBeUndefined()
  await writeFile(file, bytes.subarray(0, 4))
  expect(await second.store.verified(uploadId)).toBeUndefined()
  await rm(file)
  expect(await second.store.verified(uploadId)).toBeUndefined()
})

it('requires negotiation and current ownership on start, blocks, and finish', async () => {
  const env = await fixture()
  const server = await env.start()
  const bytes = Buffer.from('proof')
  const digest = createHash('sha256').update(bytes).digest('hex')
  const offer: ArtifactOffer = { ref, key: digest, sha256: digest, size: bytes.length, fileName: 'proof.bin' }
  const unbound = await server.connect('unbound', false)
  await expect(unbound.peer.request('artifact.begin', offer)).rejects.toThrow('negotiated connection')
  const owner = await server.connect()
  const { uploadId } = await owner.peer.request<ArtifactOffer, ArtifactUploadStatus>('artifact.begin', offer)
  const other = await server.connect('other')
  await expect(other.peer.request('artifact.status', { uploadId })).rejects.toThrow('Wrong execution')
  await expect(block(other, uploadId, 0, bytes)).rejects.toThrow('Wrong execution')
  await expect(block(owner, uploadId, 0, Buffer.from('wrong'))).resolves.toMatchObject({ offset: bytes.length })
  await expect(owner.peer.request('artifact.finish', { uploadId })).rejects.toThrow('SHA-256')
  expect(server.store.published(uploadId)).toBeUndefined()
  await block(owner, uploadId, 0, bytes)
  env.revoke()
  await expect(owner.peer.request('artifact.finish', { uploadId })).rejects.toThrow('Wrong execution')
  expect(server.store.published(uploadId)).toBeUndefined()
})


it('downloads a large input on the existing authenticated connection and verifies local bytes', async () => {
  const env = await fixture()
  const bytes = Buffer.alloc(3 * 1024 * 1024, 37)
  const path = join(env.dir, 'input.png')
  await writeFile(path, bytes)
  const server = await env.start(path)
  const node = await server.connect()
  const db = new DatabaseSync(':memory:')
  cleanups.push(() => db.close())
  const downloads = new ArtifactDownloader(node.peer, node.transport, new ArtifactStore(db, join(env.dir, 'inbox')))
  const output = await downloads.fetch(ref, path, join(env.dir, 'localized'), AbortSignal.timeout(10_000))
  expect((await readFile(output)).equals(bytes)).toBe(true)
  env.revoke()
  await expect(downloads.fetch(ref, path, join(env.dir, 'localized'), AbortSignal.timeout(10_000))).rejects.toThrow('Wrong execution')
})
