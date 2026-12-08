/**
 * Cross-platform process-tree supervision: owns a detached process group on POSIX
 * and uses `taskkill /T /F` on Windows so grandchild processes never survive cancellation.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface ManagedProcess {
  readonly pid: number | undefined
  readonly child: ChildProcess
  readonly exited: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
  isRunning(): boolean
  terminate(graceMs?: number): Promise<'confirmed-stopped' | 'unknown'>
}

export interface SpawnTreeOptions {
  command: string
  args: readonly string[]
  cwd: string
  env: Record<string, string | undefined>
  stdinText?: string
  onStdoutChunk?: (chunk: Buffer) => void
  onStderrChunk?: (chunk: Buffer) => void
}

export function spawnProcessTree(options: SpawnTreeOptions): ManagedProcess {
  const isWin = process.platform === 'win32'
  const cleanEnv = Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: cleanEnv,
    detached: !isWin,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let closed = false
  child.stdout?.on('data', chunk => { options.onStdoutChunk?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
  child.stderr?.on('data', chunk => { options.onStderrChunk?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })

  const exited = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('error', () => {
      closed = true
      resolve({ exitCode: null, signal: null })
    })
    child.once('close', (code, signal) => {
      closed = true
      resolve({ exitCode: code, signal })
    })
  })

  if (options.stdinText !== undefined) {
    child.stdin?.end(options.stdinText)
  } else {
    child.stdin?.end()
  }

  const terminate = async (graceMs = 1500): Promise<'confirmed-stopped' | 'unknown'> => {
    if (closed) return 'confirmed-stopped'
    const pid = child.pid
    if (!pid) return closed ? 'confirmed-stopped' : 'unknown'

    try {
      if (isWin) {
        child.kill('SIGTERM')
      } else {
        try { process.kill(-pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
      }
    } catch { /* Process may have exited between check and signal. */ }

    const settled = await Promise.race([
      exited.then(() => true),
      new Promise<false>(resolve => {
        const t = setTimeout(() => resolve(false), Math.max(50, graceMs))
        t.unref?.()
      }),
    ])
    if (settled || closed) return 'confirmed-stopped'

    try {
      if (isWin) {
        await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }).catch(() => {})
      } else {
        try { process.kill(-pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
    } catch { /* Already stopped. */ }

    const forced = await Promise.race([
      exited.then(() => true),
      new Promise<false>(resolve => {
        const t = setTimeout(() => resolve(false), 2000)
        t.unref?.()
      }),
    ])
    return forced || closed ? 'confirmed-stopped' : 'unknown'
  }

  return {
    pid: child.pid,
    child,
    exited,
    isRunning: () => !closed,
    terminate,
  }
}
