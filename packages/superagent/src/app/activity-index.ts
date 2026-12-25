/** The 24h window is based on Trigger time, not decision time. An old Trigger may be re-evaluated today. */
import type { DatabaseSync } from 'node:sqlite'

/** A rebuildable reverse lookup, updated atomically even by an older writer. Called in Store's open transaction. */
export function ensureActivityIndexes(db: DatabaseSync) {
  const installed = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE
    (type = 'table' AND name = 'decision_trigger') OR (type = 'trigger' AND name IN
      ('decision_trigger_insert', 'decision_trigger_update', 'decision_trigger_delete'))`).get()?.n === 4
  db.exec(`
    CREATE INDEX IF NOT EXISTS trigger_source_at ON trigger(json_extract(value, '$.source'), at);
    CREATE TABLE IF NOT EXISTS decision_trigger (
      trigger_id TEXT NOT NULL, decision_id TEXT NOT NULL, PRIMARY KEY(trigger_id, decision_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS decision_trigger_by_decision ON decision_trigger(decision_id);
    CREATE TRIGGER IF NOT EXISTS decision_trigger_insert AFTER INSERT ON decision BEGIN
      DELETE FROM decision_trigger WHERE decision_id = NEW.id;
      INSERT INTO decision_trigger SELECT DISTINCT value, NEW.id FROM json_each(NEW.value, '$.triggerIds') WHERE type='text';
    END;
    CREATE TRIGGER IF NOT EXISTS decision_trigger_update AFTER UPDATE OF id, value ON decision
      WHEN OLD.id <> NEW.id OR (OLD.value -> '$.triggerIds') IS NOT (NEW.value -> '$.triggerIds') BEGIN
      DELETE FROM decision_trigger WHERE decision_id = OLD.id;
      INSERT INTO decision_trigger SELECT DISTINCT value, NEW.id FROM json_each(NEW.value, '$.triggerIds') WHERE type='text';
    END;
    CREATE TRIGGER IF NOT EXISTS decision_trigger_delete AFTER DELETE ON decision BEGIN
      DELETE FROM decision_trigger WHERE decision_id = OLD.id;
    END;
  `)
  if (!installed) db.exec(`
    DELETE FROM decision_trigger;
    INSERT OR IGNORE INTO decision_trigger
      SELECT j.value, d.id FROM decision d, json_each(d.value, '$.triggerIds') j WHERE j.type='text';
  `)
}
