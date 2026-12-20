import { posix } from 'node:path'
import type { CreateJobFailure, CreateJobStep } from '../../../shared/types.js'
import { PATHS } from '../../infra/exec.js'
import { rtListDir, rtReadText, rtRemoveFileSync, rtStat, rtWriteTextAtomic } from '../../infra/runtime.js'

export interface StoredCreateJob {
  id: string
  name: string
  status: 'running' | 'done' | 'failed'
  steps: CreateJobStep[]
  log: string
  startedAt: string
  finishedAt?: string
  error: string | null
  result: unknown
  warning?: string
  failure?: CreateJobFailure
}

export const CREATE_JOB_LOG_LIMIT = 40_000
export const CREATE_JOB_RETENTION = 20
const CREATE_JOB_DIR = posix.join(PATHS.state, 'profile-create-jobs')
const INTERRUPTED_ERROR = 'Studio 重启时创建任务仍在运行，任务可能已中断；请先核对 Profile 状态，不要直接重复提交。'

/** Mask credentials before a diagnostic log is shown in the UI or written to disk. */
export function sanitizeCreateJobText(value: string): string {
  return value
    .replace(/(https?:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})\b/g, '[REDACTED_TOKEN]')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
    .replace(/\b(token|password|secret|authorization|api[_-]?key)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[REDACTED]')
}

function sanitizeResult(result: unknown, depth = 0): unknown {
  if (typeof result === 'string') return sanitizeCreateJobText(result).slice(-CREATE_JOB_LOG_LIMIT)
  if (!result || typeof result !== 'object' || depth > 8) return result
  if (Array.isArray(result)) return result.map((item) => sanitizeResult(item, depth + 1))
  const safe: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
    safe[key] = sanitizeResult(value, depth + 1)
  }
  return safe
}

function isStoredCreateJob(value: unknown): value is StoredCreateJob {
  if (!value || typeof value !== 'object') return false
  const job = value as Partial<StoredCreateJob>
  return (
    typeof job.id === 'string' &&
    /^[a-f0-9]+$/.test(job.id) &&
    typeof job.name === 'string' &&
    ['running', 'done', 'failed'].includes(String(job.status)) &&
    Array.isArray(job.steps) &&
    typeof job.log === 'string' &&
    typeof job.startedAt === 'string'
  )
}

function listJobFiles(): Array<{ name: string; path: string; at: number }> {
  return rtListDir(CREATE_JOB_DIR)
    .filter((entry) => entry.isFile() && /^[a-f0-9]+\.json$/.test(entry.name))
    .map((entry) => {
      const path = posix.join(CREATE_JOB_DIR, entry.name)
      let at = 0
      try {
        at = rtStat(path).mtimeMs
      } catch {
        /* A concurrently removed or inaccessible record is skipped during pruning. */
      }
      return { name: entry.name, path, at }
    })
    .sort((a, b) => b.at - a.at)
}

export function persistCreateJob(job: StoredCreateJob): void {
  if (!/^[a-f0-9]+$/.test(job.id)) throw new Error('Invalid create job id')
  const safe: StoredCreateJob = {
    ...job,
    name: sanitizeCreateJobText(job.name).slice(0, 128),
    steps: job.steps.map((step) => ({
      ...step,
      key: sanitizeCreateJobText(step.key).slice(0, 160),
      title: sanitizeCreateJobText(step.title).slice(0, 300),
    })),
    log: sanitizeCreateJobText(job.log).slice(-CREATE_JOB_LOG_LIMIT),
    error: job.error ? sanitizeCreateJobText(job.error).slice(-CREATE_JOB_LOG_LIMIT) : null,
    ...(job.failure
      ? {
          failure: {
            ...job.failure,
            stage: sanitizeCreateJobText(job.failure.stage).slice(0, 160),
            command: job.failure.command ? sanitizeCreateJobText(job.failure.command).slice(0, 500) : null,
          },
        }
      : {}),
    result: sanitizeResult(job.result),
    ...(job.warning ? { warning: sanitizeCreateJobText(job.warning).slice(0, 1000) } : {}),
  }
  rtWriteTextAtomic(posix.join(CREATE_JOB_DIR, `${job.id}.json`), JSON.stringify(safe), 0o600)
  prunePersistedCreateJobs()
}

export function loadPersistedCreateJobs(): StoredCreateJob[] {
  const files = listJobFiles()
  const jobs: StoredCreateJob[] = []
  for (const file of files) {
    try {
      const parsed: unknown = JSON.parse(rtReadText(file.path))
      if (!isStoredCreateJob(parsed)) continue
      const job: StoredCreateJob = {
        ...parsed,
        name: sanitizeCreateJobText(parsed.name).slice(0, 128),
        steps: parsed.steps.map((step) => ({
          ...step,
          key: sanitizeCreateJobText(step.key).slice(0, 160),
          title: sanitizeCreateJobText(step.title).slice(0, 300),
        })),
        log: sanitizeCreateJobText(parsed.log).slice(-CREATE_JOB_LOG_LIMIT),
        error: parsed.error ? sanitizeCreateJobText(parsed.error).slice(-CREATE_JOB_LOG_LIMIT) : null,
      }
      if (job.failure) {
        job.failure = {
          ...job.failure,
          stage: sanitizeCreateJobText(job.failure.stage).slice(0, 160),
          command: job.failure.command ? sanitizeCreateJobText(job.failure.command).slice(0, 500) : null,
        }
      }
      if (job.status === 'running') {
        job.status = 'failed'
        job.finishedAt = new Date().toISOString()
        job.error = INTERRUPTED_ERROR
        job.failure = { stage: 'Studio 重启', line: null, command: null, exitCode: null }
        try {
          persistCreateJob(job)
        } catch {
          /* Keep the recovered in-memory record even if the runtime is temporarily read-only. */
        }
      }
      jobs.push(job)
    } catch {
      /* Ignore a corrupt record without blocking Manager startup. */
    }
  }
  return jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, CREATE_JOB_RETENTION)
}

export function prunePersistedCreateJobs(): void {
  try {
    for (const file of listJobFiles().slice(CREATE_JOB_RETENTION)) rtRemoveFileSync(file.path)
  } catch {
    /* Retention cleanup is best effort; task persistence itself remains authoritative. */
  }
}
