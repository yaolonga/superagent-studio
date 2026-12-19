import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import {
  NodeAgentConfigError, type AgentConfigApply, type AgentConfigOperation, type AgentConfigReceipt,
  type NodeAgentConfigSnapshot,
} from './agent-config-protocol.ts'

const retentionMs = 7 * 24 * 60 * 60 * 1000

/** Local Web and the daemon may have separate connections to this same state database. */
export class NodeAgentConfigStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`PRAGMA busy_timeout = 1500;
      CREATE TABLE IF NOT EXISTS node_agent_config_meta (id INTEGER PRIMARY KEY CHECK(id = 1), store_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS node_agent_config (
        provider_id TEXT PRIMARY KEY, revision TEXT NOT NULL, snapshot TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS node_agent_config_receipt (
        store_id TEXT NOT NULL, source TEXT NOT NULL, provider_id TEXT NOT NULL, operation_id TEXT NOT NULL, base_revision TEXT NOT NULL,
        digest TEXT NOT NULL, result TEXT NOT NULL, fields TEXT NOT NULL, recorded_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY(store_id, source, provider_id, operation_id)
      );
      CREATE INDEX IF NOT EXISTS node_agent_config_receipt_expiry ON node_agent_config_receipt(expires_at);
    `)
    if (!db.prepare('SELECT 1 FROM node_agent_config_meta WHERE id = 1').get()) {
      db.prepare('INSERT OR IGNORE INTO node_agent_config_meta VALUES (1, ?)').run(randomUUID())
    }
  }

  revision(providerId: string): string {
    const row = this.db.prepare('SELECT revision FROM node_agent_config WHERE provider_id = ?').get(providerId)
    return row ? String(row.revision) : `${this.storeId()}:0`
  }

  read(providerId: string, schemaVersion: number): NodeAgentConfigSnapshot {
    const row = this.db.prepare('SELECT snapshot FROM node_agent_config WHERE provider_id = ?').get(providerId)
    if (!row) return { providerId, schemaVersion, revision: `${this.storeId()}:0`, values: {} }
    const snapshot = JSON.parse(String(row.snapshot)) as NodeAgentConfigSnapshot
    if (snapshot.schemaVersion !== schemaVersion) throw new NodeAgentConfigError('schemaMismatch')
    return snapshot
  }

  operation(source: string, providerId: string, operationId: string, baseRevision: string): AgentConfigOperation {
    const storeId = this.storeId()
    assertStore(baseRevision, storeId)
    const row = this.receipt(storeId, source, providerId, operationId, Date.now())
    return row?.base_revision === baseRevision ? JSON.parse(String(row.result)) as AgentConfigReceipt : { status: 'unknown', operationId }
  }

  apply(source: string, input: AgentConfigApply, update: (revision: string, updatedAt: string) => NodeAgentConfigSnapshot): AgentConfigReceipt {
    const { providerId, operationId } = input
    const now = Date.now()
    const digest = canonicalDigest(input)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const storeId = this.storeId()
      assertStore(input.baseRevision, storeId)
      const previous = this.receipt(storeId, source, providerId, operationId, now)
      if (previous && previous.digest !== digest) throw new NodeAgentConfigError('operationConflict')
      if (previous) {
        this.db.exec('COMMIT')
        return JSON.parse(String(previous.result)) as AgentConfigReceipt
      }
      let result: AgentConfigReceipt
      try {
        const revision = this.revision(providerId)
        if (input.baseRevision !== revision) throw new NodeAgentConfigError('revisionConflict', { revision })
        const sequence = Number(revision.slice(storeId.length + 1))
        const snapshot = update(`${storeId}:${sequence + 1}`, new Date(now).toISOString())
        this.db.prepare(`INSERT INTO node_agent_config VALUES (?, ?, ?)
          ON CONFLICT(provider_id) DO UPDATE SET revision = excluded.revision, snapshot = excluded.snapshot`)
          .run(providerId, snapshot.revision, JSON.stringify(snapshot))
        result = { status: 'applied', operationId, revision: snapshot.revision, snapshot }
      } catch (error) {
        if (!(error instanceof NodeAgentConfigError)) throw error
        result = { status: 'rejected', operationId, error: error.failure }
      }
      this.db.prepare('DELETE FROM node_agent_config_receipt WHERE expires_at <= ?').run(now)
      const fields = [...new Set([...Object.keys(input.patch.set), ...input.patch.unset])].sort()
      this.db.prepare(`INSERT INTO node_agent_config_receipt
        (store_id, source, provider_id, operation_id, base_revision, digest, result, fields, recorded_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(storeId, source, providerId, operationId, input.baseRevision, digest, JSON.stringify(result), JSON.stringify(fields), now, now + retentionMs)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Invalidate forms and pending operations from the previous database history after restoring a backup. */
  rekey(): void {
    const id = randomUUID()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('UPDATE node_agent_config_meta SET store_id = ? WHERE id = 1').run(id)
      this.db.prepare(`UPDATE node_agent_config SET
        snapshot = json_set(snapshot, '$.revision', ? || substr(revision, instr(revision, ':'))),
        revision = ? || substr(revision, instr(revision, ':'))`).run(id, id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private storeId(): string {
    return String(this.db.prepare('SELECT store_id FROM node_agent_config_meta WHERE id = 1').get()?.store_id)
  }

  private receipt(storeId: string, source: string, providerId: string, operationId: string, now: number) {
    return this.db.prepare(`SELECT digest, result, base_revision FROM node_agent_config_receipt
      WHERE store_id = ? AND source = ? AND provider_id = ? AND operation_id = ? AND expires_at > ?`)
      .get(storeId, source, providerId, operationId, now)
  }
}

function assertStore(revision: string, storeId: string): void {
  if (!revision.startsWith(`${storeId}:`)) throw new NodeAgentConfigError('storeChanged')
}
