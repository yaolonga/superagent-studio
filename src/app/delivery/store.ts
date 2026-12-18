import type { DatabaseSync } from 'node:sqlite'
import type { ForgeDeliveryReceipt } from '../../sources/repo/changes/contract.ts'

export type DeliveryIntentState = 'pending' | 'created' | 'adopted' | 'reported' | 'failed'

export interface DeliveryIntent {
  intentKey: string
  ticketId: string
  assignmentId: string
  branch: string
  headSha: string
  provider: 'github' | 'gitea'
  repository: string
  forgeSite: string
  baseBranch: string
  state: DeliveryIntentState
  receiptId: string
  prNumber?: number
  prUrl?: string
  errorCode?: string
  errorMessage?: string
  createdAt: string
  updatedAt: string
  receipt?: ForgeDeliveryReceipt
}

/** Durable PR delivery intent. It is separate from the Ticket aggregate so a Forge retry can be adopted after a crash. */
export class DeliveryIntentStore {
  constructor(private readonly db: DatabaseSync) {}

  /** Creates and upgrades the independently versioned receipt table inside Store's SQLite transaction. */
  ensureSchema(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS delivery_intent (' +
      'intent_key TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL,' +
      'branch TEXT NOT NULL, head_sha TEXT NOT NULL, provider TEXT NOT NULL, repository TEXT NOT NULL,' +
      'base_branch TEXT NOT NULL, forge_site TEXT NOT NULL, state TEXT NOT NULL, receipt_id TEXT NOT NULL,' +
      'pr_number INTEGER, pr_url TEXT, receipt_json TEXT, error_code TEXT, error_message TEXT,' +
      'created_at TEXT NOT NULL, updated_at TEXT NOT NULL);')
    const columns = new Set(this.db.prepare('SELECT name FROM pragma_table_xinfo(?)').all('delivery_intent').map(row => String(row.name)))
    const additions: Record<string, string> = {
      ticket_id: "TEXT NOT NULL DEFAULT ''", assignment_id: "TEXT NOT NULL DEFAULT ''", branch: "TEXT NOT NULL DEFAULT ''",
      head_sha: "TEXT NOT NULL DEFAULT ''", provider: "TEXT NOT NULL DEFAULT 'github'", repository: "TEXT NOT NULL DEFAULT ''",
      base_branch: "TEXT NOT NULL DEFAULT ''", forge_site: "TEXT NOT NULL DEFAULT ''", state: "TEXT NOT NULL DEFAULT 'pending'",
      receipt_id: "TEXT NOT NULL DEFAULT ''", pr_number: 'INTEGER', pr_url: 'TEXT', receipt_json: 'TEXT', error_code: 'TEXT',
      error_message: 'TEXT', created_at: "TEXT NOT NULL DEFAULT ''", updated_at: "TEXT NOT NULL DEFAULT ''",
    }
    for (const [name, definition] of Object.entries(additions)) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE delivery_intent ADD COLUMN ${name} ${definition}`)
    }
    // Replace the pre-site indexes once so upgrades also acquire the full Forge site identity.
    this.db.exec('DROP INDEX IF EXISTS delivery_intent_pr; DROP INDEX IF EXISTS delivery_intent_branch;' +
      'CREATE INDEX IF NOT EXISTS delivery_intent_pr_v2 ON delivery_intent(provider, lower(repository), forge_site, pr_number);' +
      'CREATE INDEX IF NOT EXISTS delivery_intent_branch_v2 ON delivery_intent(provider, lower(repository), forge_site, branch, state);' +
      'CREATE INDEX IF NOT EXISTS delivery_intent_ticket ON delivery_intent(ticket_id, assignment_id);')
  }

  get(intentKey: string): DeliveryIntent | undefined {
    const row = this.db.prepare('SELECT * FROM delivery_intent WHERE intent_key = ?').get(intentKey) as Record<string, unknown> | undefined
    return row ? this.fromRow(row) : undefined
  }

  save(intent: DeliveryIntent): void {
    this.db.prepare('INSERT INTO delivery_intent(intent_key,ticket_id,assignment_id,branch,head_sha,provider,repository,base_branch,forge_site,state,receipt_id,pr_number,pr_url,receipt_json,error_code,error_message,created_at,updated_at) ' +
      'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(intent_key) DO UPDATE SET ' +
      'state=excluded.state, pr_number=excluded.pr_number, pr_url=excluded.pr_url, receipt_json=excluded.receipt_json, error_code=excluded.error_code, error_message=excluded.error_message, updated_at=excluded.updated_at')
      .run(intent.intentKey, intent.ticketId, intent.assignmentId, intent.branch, intent.headSha, intent.provider, intent.repository,
        intent.baseBranch, intent.forgeSite ?? '', intent.state, intent.receiptId, intent.prNumber ?? null, intent.prUrl ?? null,
        intent.receipt ? JSON.stringify(intent.receipt) : null, intent.errorCode ?? null, intent.errorMessage ?? null, intent.createdAt, intent.updatedAt)
  }

  forTicket(ticketId: string, assignmentId?: string): DeliveryIntent[] {
    const rows = assignmentId === undefined
      ? this.db.prepare('SELECT * FROM delivery_intent WHERE ticket_id = ? ORDER BY created_at DESC').all(ticketId)
      : this.db.prepare('SELECT * FROM delivery_intent WHERE ticket_id = ? AND assignment_id = ? ORDER BY created_at DESC').all(ticketId, assignmentId)
    return (rows as Record<string, unknown>[]).map(row => this.fromRow(row))
  }

  findByPull(provider: string, repository: string, forgeSite: string, prNumber: number): DeliveryIntent | undefined {
    const row = this.db.prepare('SELECT * FROM delivery_intent WHERE provider = ? AND lower(repository) = lower(?) AND forge_site = ? AND pr_number = ? ORDER BY created_at DESC LIMIT 1')
      .get(provider, repository, forgeSite, prNumber) as Record<string, unknown> | undefined
    return row ? this.fromRow(row) : undefined
  }

  activeForBranch(provider: string, repository: string, forgeSite: string, branch: string, ticketId: string): DeliveryIntent | undefined {
    const row = this.db.prepare("SELECT * FROM delivery_intent WHERE provider = ? AND lower(repository) = lower(?) AND forge_site = ? AND branch = ? AND ticket_id <> ? AND state IN ('pending','created','adopted','reported') ORDER BY created_at DESC LIMIT 1")
      .get(provider, repository, forgeSite, branch, ticketId) as Record<string, unknown> | undefined
    return row ? this.fromRow(row) : undefined
  }

  markReported(intentKey: string, at = new Date().toISOString()): void {
    this.db.prepare("UPDATE delivery_intent SET state='reported', updated_at=? WHERE intent_key=? AND state IN ('created','adopted')").run(at, intentKey)
  }

  private fromRow(row: Record<string, unknown>): DeliveryIntent {
    return { intentKey: String(row.intent_key), ticketId: String(row.ticket_id), assignmentId: String(row.assignment_id),
      branch: String(row.branch), headSha: String(row.head_sha), provider: String(row.provider) as DeliveryIntent['provider'],
      repository: String(row.repository), forgeSite: String(row.forge_site ?? ''), baseBranch: String(row.base_branch), state: String(row.state) as DeliveryIntentState,
      receiptId: String(row.receipt_id), ...(row.pr_number == null ? {} : { prNumber: Number(row.pr_number) }),
      ...(row.pr_url == null ? {} : { prUrl: String(row.pr_url) }), ...(row.error_code == null ? {} : { errorCode: String(row.error_code) }),
      ...(row.error_message == null ? {} : { errorMessage: String(row.error_message) }), ...(row.receipt_json == null ? {} : { receipt: JSON.parse(String(row.receipt_json)) as ForgeDeliveryReceipt }),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at) }
  }
}
