import { createReadStream, mkdirSync } from 'node:fs'
import { lstat, open, rm } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import type { ArtifactChunk } from './chunk.ts'
import { ARTIFACT_UPLOAD_ID, artifactError, validateOffer, type ArtifactOffer, type ArtifactUploadStatus } from './protocol.ts'

interface ArtifactRow {
  id: string
  offer: string
  size: number
  offset: number
  state: ArtifactUploadStatus['state']
}

export type AuthorizeArtifact = (ref: AttemptRef, requestKey?: string) => void
const STORAGE_LIMIT = 4 * 1024 * 1024 * 1024
const RECORD_LIMIT = 4096
const NODE_INCOMPLETE_BYTES = 1024 * 1024 * 1024
const NODE_INCOMPLETE_RECORDS = 128
const ABANDONED_AFTER = 24 * 60 * 60 * 1000

export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path, { signal })) hash.update(bytes)
  return hash.digest('hex')
}

/** The database offset is the committed prefix. A crash can leave an extra tail, which is overwritten on replay. */
export class ArtifactStore {
  private readonly busy = new Set<string>()
  private nextSweep = 0

  async sweep(now = Date.now()): Promise<void> {
    if (now < this.nextSweep) return
    this.nextSweep = now + 60_000
    const rows = this.db.prepare(`SELECT id FROM remote_artifact_upload WHERE state != 'published'
      AND updated_at < datetime(?, 'unixepoch') LIMIT 64`).all(Math.floor((now - ABANDONED_AFTER) / 1000)) as { id: string }[]
    for (const { id } of rows) {
      if (this.busy.has(id)) continue
      await this.exclusive(id, async () => {
        const cutoff = Math.floor((now - ABANDONED_AFTER) / 1000)
        const row = this.db.prepare(`SELECT 1 FROM remote_artifact_upload WHERE id = ? AND state != 'published'
          AND updated_at < datetime(?, 'unixepoch')`).get(id, cutoff)
        if (!row) return
        await rm(this.path(id), { force: true })
        this.db.prepare('DELETE FROM remote_artifact_upload WHERE id = ?').run(id)
      })
    }
  }

  constructor(private readonly db: DatabaseSync, private readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    db.exec(`CREATE TABLE IF NOT EXISTS remote_artifact_upload (
      id TEXT PRIMARY KEY, owner_key TEXT NOT NULL UNIQUE, offer TEXT NOT NULL,
      size INTEGER NOT NULL, offset INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'uploading',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`)
  }

  begin(offer: ArtifactOffer, authorize: AuthorizeArtifact): ArtifactUploadStatus {
    validateOffer(offer)
    const { ref, key, requestKey } = offer
    authorize(ref, requestKey)
    const { scope } = ref
    const ownerKey = JSON.stringify([scope.controllerId, scope.profileId, scope.nodeId, scope.ticketId,
      scope.assignmentId, ref.runId, ref.attemptId, ref.attemptNumber, ref.fence, key])
    const previous = this.db.prepare('SELECT * FROM remote_artifact_upload WHERE owner_key = ?').get(ownerKey) as unknown as ArtifactRow | undefined
    if (previous) {
      if (this.busy.has(previous.id)) throw artifactError('ARTIFACT_BUSY', 'Upload is processing a block', true)
      const saved: ArtifactOffer = JSON.parse(previous.offer)
      if (saved.size !== offer.size || saved.sha256 !== offer.sha256 || saved.fileName !== offer.fileName || saved.caption !== offer.caption || saved.requestKey !== requestKey) {
        throw artifactError('ARTIFACT_CONFLICT', 'The upload key was already used for different metadata')
      }
      if (previous.state === 'uploading' || previous.state === 'paused') this.save(previous.id, previous.offset, previous.state)
      return this.view(previous)
    }
    const usage = this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN state != 'cancelled' THEN size ELSE 0 END), 0) AS bytes,
      COUNT(*) AS records FROM remote_artifact_upload`).get() as { bytes: number; records: number }
    if (usage.bytes + offer.size > STORAGE_LIMIT || usage.records >= RECORD_LIMIT) throw artifactError('ARTIFACT_QUOTA', 'Artifact storage quota is full')
    const node = this.db.prepare(`SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS records FROM remote_artifact_upload
      WHERE state IN ('uploading', 'paused') AND offer ->> '$.ref.scope.controllerId' = ?
        AND offer ->> '$.ref.scope.profileId' = ? AND offer ->> '$.ref.scope.nodeId' = ?`)
      .get(scope.controllerId ?? '', scope.profileId, scope.nodeId ?? '') as { bytes: number; records: number }
    if (node.bytes + offer.size > NODE_INCOMPLETE_BYTES || node.records >= NODE_INCOMPLETE_RECORDS) {
      throw artifactError('ARTIFACT_QUOTA', 'This node has too many incomplete uploads in this Profile')
    }
    const id = randomUUID()
    this.db.prepare('INSERT INTO remote_artifact_upload (id, owner_key, offer, size) VALUES (?, ?, ?, ?)')
      .run(id, ownerKey, JSON.stringify({ ref, key, requestKey, fileName: offer.fileName, caption: offer.caption, size: offer.size, sha256: offer.sha256 }), offer.size)
    return this.view(this.row(id, authorize))
  }

  status(id: string, authorize: AuthorizeArtifact): ArtifactUploadStatus {
    return this.view(this.row(id, authorize))
  }

  transition(id: string, state: 'paused' | 'uploading', authorize: AuthorizeArtifact): ArtifactUploadStatus {
    const row = this.row(id, authorize)
    if (this.busy.has(id)) throw artifactError('ARTIFACT_BUSY', 'Upload is processing a block', true)
    if (row.state === 'uploading' || row.state === 'paused') this.save(id, row.offset, state)
    return this.status(id, authorize)
  }

  async write(chunk: ArtifactChunk, authorize: AuthorizeArtifact): Promise<void> {
    const { transferId: id, offset, bytes } = chunk
    await this.exclusive(id, async () => {
      const row = this.row(id, authorize)
      if (row.state !== 'uploading') throw artifactError('ARTIFACT_STATE', 'Upload is not accepting blocks')
      if (offset !== row.offset || offset + bytes.length > row.size) {
        throw artifactError('ARTIFACT_OFFSET', `Expected offset ${row.offset}`)
      }
      const file = await this.openPrefix(id, row.offset)
      try {
        const result = await file.write(bytes, 0, bytes.length, offset)
        if (result.bytesWritten !== bytes.length) throw artifactError('ARTIFACT_WRITE_FAILED', 'Artifact block was only partially written', true)
        await file.sync()
      } finally {
        await file.close()
      }
      this.row(id, authorize)
      this.save(id, offset + bytes.length, 'uploading')
    })
  }

  async finish(id: string, authorize: AuthorizeArtifact, signal?: AbortSignal): Promise<ArtifactUploadStatus> {
    return this.exclusive(id, async () => {
      const row = this.row(id, authorize)
      if (row.state === 'published') return this.view(row)
      if (row.state !== 'uploading' || row.offset !== row.size) throw artifactError('ARTIFACT_INCOMPLETE', 'Artifact is not fully uploaded')
      const file = await this.openPrefix(id, row.offset)
      try { await file.sync() } finally { await file.close() }
      const offer: ArtifactOffer = JSON.parse(row.offer)
      const digest = await sha256File(this.path(id), signal)
      signal?.throwIfAborted()
      this.row(id, authorize)
      if (digest !== offer.sha256) {
        // Allow retransmission under the same key, preserving the reservation and identity.
        this.save(id, 0, 'uploading')
        throw artifactError('ARTIFACT_DIGEST_MISMATCH', 'Artifact content did not match the advertised SHA-256')
      }
      this.save(id, row.offset, 'published')
      return this.status(id, authorize)
    })
  }

  async cancel(id: string, authorize: AuthorizeArtifact): Promise<ArtifactUploadStatus> {
    return this.exclusive(id, async () => {
      const row = this.row(id, authorize)
      if (row.state === 'published') return this.view(row)
      if (row.state !== 'cancelled') this.save(id, 0, 'cancelled')
      await rm(this.path(id), { force: true })
      return this.view({ ...row, offset: 0, state: 'cancelled' })
    })
  }

  published(id: string): (ArtifactOffer & { artifactId: string; path: string }) | undefined {
    if (!ARTIFACT_UPLOAD_ID.test(id)) return undefined
    const row = this.db.prepare("SELECT offer FROM remote_artifact_upload WHERE id = ? AND state = 'published'").get(id) as { offer: string } | undefined
    return row ? { ...JSON.parse(row.offer), artifactId: id, path: this.path(id) } : undefined
  }

  /** A publication receipt survives a missing, truncated or replaced file. Verify the bytes at use time. */
  async verified(id: string, signal?: AbortSignal) {
    const item = this.published(id)
    if (!item) return
    signal?.throwIfAborted()
    try {
      const info = await lstat(item.path)
      if (!info.isFile() || info.size !== item.size) return
      if (await sha256File(item.path, signal) === item.sha256) return item
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }

  private path(id: string): string { return join(this.directory, id) }

  private async openPrefix(id: string, offset: number) {
    const path = this.path(id)
    if (offset === 0) return open(path, 'w+', 0o600)
    const file = await open(path, 'r+')
    try {
      const { size } = await file.stat()
      if (size < offset) throw artifactError('ARTIFACT_STORAGE_DAMAGED', 'Persisted artifact prefix is missing bytes')
      if (size > offset) await file.truncate(offset)
      return file
    } catch (error) {
      await file.close()
      throw error
    }
  }

  private row(id: string, authorize: AuthorizeArtifact): ArtifactRow {
    const row = this.db.prepare('SELECT * FROM remote_artifact_upload WHERE id = ?').get(id) as unknown as ArtifactRow | undefined
    if (!row) throw artifactError('ARTIFACT_NOT_FOUND', 'Upload was not found')
    const { ref, requestKey }: ArtifactOffer = JSON.parse(row.offer)
    authorize(ref, requestKey)
    return row
  }

  private save(id: string, offset: number, state: ArtifactUploadStatus['state']): void {
    this.db.prepare('UPDATE remote_artifact_upload SET offset = ?, state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(offset, state, id)
  }

  private view(row: ArtifactRow): ArtifactUploadStatus {
    return { uploadId: row.id, offset: row.offset, size: row.size, state: row.state,
      ...(row.state === 'published' ? { artifactId: row.id } : {}) }
  }

  private async exclusive<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw artifactError('ARTIFACT_BUSY', 'Upload is already processing a request', true)
    this.busy.add(id)
    try { return await run() } finally { this.busy.delete(id) }
  }
}
