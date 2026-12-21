// Prints the persisted master session id from a superagent state database.
// `.cjs` because the checkout declares "type": "module"; node:sqlite replaces the
// system SQLite, which is too old to parse the schema DSH writes.
const { DatabaseSync } = require('node:sqlite')

const db = new DatabaseSync(process.argv[2], { readOnly: true })
let id = ''
try {
  const row = db.prepare("SELECT value FROM kv WHERE key = 'master-id'").get()
  if (row && typeof row.value === 'string') {
    try { id = JSON.parse(row.value) } catch { id = row.value }
  }
} catch {
  // A missing or unreadable database yields an empty id; callers treat that as unknown.
} finally {
  db.close()
}
console.log(id)
