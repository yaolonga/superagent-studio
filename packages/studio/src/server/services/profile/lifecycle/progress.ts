import { posix } from 'node:path'
import type { ProfileLifecycleStep, ProfileLifecycleTrace } from '../../../../shared/types.js'
import { PATHS } from '../../../infra/exec.js'
import { rtExists, rtMkdir, rtReadText, rtWriteText } from '../../../infra/runtime.js'

const MAX_LINES = 400
const LOG_DIR = posix.join(PATHS.root, 'state', 'profile-logs')
const traces = new Map<string, ProfileLifecycleTrace>()

const redact = (line: string) => line.replace(/([?&]token=)[^&\s]+/gi, '$1***REDACTED***')

function formatClock(date: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

function logFilePath(name: string): string {
  return posix.join(LOG_DIR, `${name}.log`)
}

function persist(name: string, trace: ProfileLifecycleTrace): void {
  try {
    rtMkdir(LOG_DIR)
    rtWriteText(logFilePath(name), `${trace.lines.join('\n')}\n`, 0o600)
  } catch {
    // 过程日志持久化失败不能阻断真实的启停流程。
  }
}

export function readProfileLifecycleTrace(name: string): ProfileLifecycleTrace | null {
  const active = traces.get(name)
  if (active) {
    return {
      ...active,
      steps: active.steps.map((step) => ({ ...step })),
      lines: [...active.lines],
    }
  }
  try {
    const file = logFilePath(name)
    if (!rtExists(file)) return null
    const text = rtReadText(file).trimEnd()
    if (!text) return null
    const lines = text.split('\n').slice(-MAX_LINES)
    return {
      action: 'start',
      status: lines.some((line) => /\[失败\]/.test(line)) ? 'failed' : 'done',
      startedAt: new Date().toISOString(),
      steps: [],
      lines,
    }
  } catch {
    return null
  }
}

export function createProfileLifecycleTracker(name: string, action: 'start' | 'stop' | 'restart') {
  const startedAtMs = Date.now()
  const label = action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'
  const trace: ProfileLifecycleTrace = {
    action,
    status: 'running',
    startedAt: new Date(startedAtMs).toISOString(),
    steps: [],
    lines: [],
  }
  traces.set(name, trace)

  let lastFlush = 0
  const flush = (force = false) => {
    const now = Date.now()
    if (!force && now - lastFlush < 800) return
    lastFlush = now
    persist(name, trace)
  }

  const push = (text: string, force = false) => {
    const parts = redact(String(text)).replace(/\r\n/g, '\n').split('\n')
    for (const part of parts) {
      const cleaned = part.trimEnd()
      if (!cleaned) continue
      const stamp = formatClock(new Date())
      trace.lines.push(`[${stamp}] ${cleaned}`)
    }
    if (trace.lines.length > MAX_LINES) {
      trace.lines.splice(0, trace.lines.length - MAX_LINES)
    }
    flush(force)
  }

  push(`=== 开始${label}项目 ${name} ===`, true)

  const beginStep = (key: string, stepLabel: string) => {
    const startMs = Date.now()
    const step: ProfileLifecycleStep = {
      key,
      label: stepLabel,
      state: 'running',
      startedAt: new Date(startMs).toISOString(),
    }
    trace.steps.push(step)
    trace.currentStep = stepLabel
    push(`[步骤] ${stepLabel}…`, true)
    return {
      log: (detail: string) => push(`  ${detail}`),
      done: (detail?: string) => {
        step.state = 'done'
        step.endedAt = new Date().toISOString()
        step.durationMs = Date.now() - startMs
        if (detail) step.detail = detail
        push(`[完成] ${stepLabel}（${step.durationMs}ms）${detail ? ` · ${detail}` : ''}`, true)
      },
      fail: (error: string) => {
        step.state = 'failed'
        step.endedAt = new Date().toISOString()
        step.durationMs = Date.now() - startMs
        step.detail = error
        push(`[失败] ${stepLabel}（${step.durationMs}ms）：${error}`, true)
      },
    }
  }

  const finish = (ok: boolean, summary?: string) => {
    trace.status = ok ? 'done' : 'failed'
    trace.endedAt = new Date().toISOString()
    trace.durationMs = Date.now() - startedAtMs
    trace.currentStep = undefined
    if (!ok && summary) trace.error = summary
    push(
      `=== ${label}${ok ? '完成' : '失败'}（总耗时 ${(trace.durationMs / 1000).toFixed(1)}s）${summary ? ` · ${summary}` : ''} ===`,
      true,
    )
  }

  return { beginStep, log: push, finish }
}
