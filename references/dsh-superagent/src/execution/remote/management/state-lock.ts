import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Distinct configs can point at one state directory. Never hold a write lock on the execution ledger. */
export function lockAgentHostState(stateDir: string): () => void {
  const lock = new DatabaseSync(join(stateDir, 'agent-host.lock.sqlite'))
  try {
    // SQLite releases this reservation on close or process death, including on Windows and Linux.
    lock.exec('BEGIN IMMEDIATE')
  } catch (error) {
    lock.close()
    if ((error as { errcode?: number }).errcode === 5) throw new Error('状态目录正在使用，请先停止使用该目录的 AgentHost')
    throw error
  }
  return () => lock.close()
}
