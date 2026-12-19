/** Prepares a ticket workspace and validates its Git configuration before every worker entry. */
import { mkdir, rmdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Ticket } from '@superagent-studio/core'
import { runAsWorker, verifyDirectory } from '../infra/environment.ts'
import type { ExecutorHost } from './dsh.ts'

const PREPARE_TIMEOUT_MS = 10 * 60_000
/** A failed prepare is not replayed automatically because its partial side effects may require human recovery. */
export class PrepareFailed extends Error {}

/** Creates only absent workspaces; existing and newly prepared directories both undergo the same safety validation. */
export async function ensureWorkspace(host: Pick<ExecutorHost, 'context' | 'store' | 'environment' | 'lifetime'>, ticket: Ticket): Promise<void> {
  const directory = ticket.execution?.directory ?? ''
  if (!directory) throw new PrepareFailed('The ticket has no workspace directory')
  const existing = await stat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (existing && !existing.isDirectory()) throw new PrepareFailed('The ticket workspace is not a directory')
  if (!existing) {
    await mkdir(dirname(directory), { recursive: true })
    const command = host.store.settings().executor.prepare.trim()
    const env = Object.fromEntries(host.environment(ticket).map(variable => [variable.key, variable.value]))
    const signal = AbortSignal.any([host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    if (command) await runAsWorker(host.context.subprocess, ['sh', '-c', command], dirname(directory), signal, env)
      .catch(async (error: unknown) => {
        await rmdir(directory).catch(() => { /* Preserve non-empty directories for explicit recovery. */ })
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    await mkdir(directory, { recursive: true })
  }
  await verifyDirectory(directory, host.context.subprocess, host.lifetime)
}
