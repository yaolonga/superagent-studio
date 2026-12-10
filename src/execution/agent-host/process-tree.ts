/**
 * Cross-platform process-tree supervision: owns a detached process group on POSIX
 * and uses `taskkill /T /F` on Windows so grandchild processes never survive turn completion or cancellation.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function quoteWinCmdArg(arg: string): string {
  if (!arg) return '""'
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  return `"${escaped.replace(/%/g, '^%')}"`
}

/** Resolves native binaries and Windows `.cmd`/`.bat` shims with lossless argument forwarding. */
export function resolveCliSpawn(command: string, args: readonly string[]): {
  command: string
  args: string[]
  windowsVerbatimArguments?: boolean
} {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command.trim())) {
    const line = `"${quoteWinCmdArg(command)} ${args.map(quoteWinCmdArg).join(' ')}"`.trim()
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', line],
      windowsVerbatimArguments: true,
    }
  }
  return { command, args: [...args] }
}

/** Runs a short CLI invocation such as `--version` cleanly across POSIX executables and Windows `.cmd`/`.bat` wrappers. */
export async function execCliCommand(
  command: string,
  args: readonly string[],
  options: { timeout?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string }> {
  const resolved = resolveCliSpawn(command, args)
  return execFileAsync(resolved.command, resolved.args, {
    timeout: options.timeout ?? 10_000,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.env ? { env: options.env } : {}),
    windowsHide: true,
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  })
}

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
  closeGraceMs?: number
  onStdoutChunk?: (chunk: Buffer) => void
  onStderrChunk?: (chunk: Buffer) => void
}

function isGroupAlive(pid: number): boolean {
  if (pid <= 1 || pid === process.pid) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

async function waitForGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(50, timeoutMs)
  while (isGroupAlive(pid)) {
    if (Date.now() >= deadline) return false
    await new Promise<void>(resolve => {
      const t = setTimeout(resolve, 40)
      t.unref?.()
    })
  }
  return true
}

export function spawnProcessTree(options: SpawnTreeOptions): ManagedProcess {
  const isWin = process.platform === 'win32'
  const cleanEnv = Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  const resolved = resolveCliSpawn(options.command, options.args)
  const child = spawn(resolved.command, resolved.args, {
    cwd: options.cwd,
    env: cleanEnv,
    detached: !isWin,
    windowsHide: true,
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let closed = false
  let settled = false
  let groupReaped = false
  let forcedPipeDestroy = false
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  child.stdout?.on('data', chunk => { options.onStdoutChunk?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
  child.stderr?.on('data', chunk => { options.onStderrChunk?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })

  const exited = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(resolve => {
    const finish = (code: number | null, signal: NodeJS.Signals | null, forcedClose = false) => {
      if (closeTimer) {
        clearTimeout(closeTimer)
        closeTimer = undefined
      }
      closed = true
      if (forcedClose) forcedPipeDestroy = true
      if (!forcedClose && (isWin || (child.pid && !isGroupAlive(child.pid)))) {
        groupReaped = true
      }
      if (settled) return
      settled = true
      resolve({ exitCode: code, signal })
    }
    child.once('error', () => finish(null, null))
    child.once('close', (code, signal) => finish(code, signal))
    // If a grandchild inherited stdout/stderr and keeps the pipe open after the direct child exits,
    // unblock `exited` after a brief drain window so turn completion can reap the process group.
    child.once('exit', (code, signal) => {
      if (settled) return
      const waitMs = options.closeGraceMs ?? 400
      closeTimer = setTimeout(() => {
        if (settled) return
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish(code, signal, true)
      }, Math.max(50, waitMs))
      closeTimer.unref?.()
    })
  })

  if (options.stdinText !== undefined) {
    child.stdin?.end(options.stdinText)
  } else {
    child.stdin?.end()
  }

  const terminate = async (graceMs = 1500): Promise<'confirmed-stopped' | 'unknown'> => {
    const pid = child.pid
    if (!pid || pid <= 1 || pid === process.pid) return closed && !forcedPipeDestroy ? 'confirmed-stopped' : 'unknown'
    if (groupReaped) return 'confirmed-stopped'

    if (closed) {
      if (isWin) {
        if (!forcedPipeDestroy) {
          groupReaped = true
          return 'confirmed-stopped'
        }
        // A descendant kept stdio pipes open after parent exited on Windows; try `taskkill /T /F`
        // and confirm only if it actually located/terminated the tree rather than hitting an already-gone PID.
        const killed = await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
          .then(() => true)
          .catch(() => false)
        if (killed) {
          groupReaped = true
          return 'confirmed-stopped'
        }
        return 'unknown'
      }
      if (!isGroupAlive(pid)) {
        groupReaped = true
        return 'confirmed-stopped'
      }
      try { process.kill(-pid, 'SIGTERM') } catch { /* Group may have already exited. */ }
      if (await waitForGroupExit(pid, graceMs)) {
        groupReaped = true
        return 'confirmed-stopped'
      }
      try { process.kill(-pid, 'SIGKILL') } catch { /* Already stopped. */ }
      if (await waitForGroupExit(pid, 1000)) {
        groupReaped = true
        return 'confirmed-stopped'
      }
      return 'unknown'
    }

    let taskkillOk = false
    if (isWin) {
      // Kill the live process tree BEFORE `child.kill` terminates a wrapper PID (such as `cmd.exe`),
      // otherwise `taskkill /T` loses parent->child linkage to surviving grandchildren.
      taskkillOk = await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
        .then(() => true)
        .catch(() => false)
    }

    try {
      if (isWin) {
        if (!taskkillOk) child.kill('SIGTERM')
      } else {
        try { process.kill(-pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
      }
    } catch { /* Process may have exited between check and signal. */ }

    const graceDone = await Promise.race([
      exited.then(() => true),
      new Promise<false>(resolve => {
        const t = setTimeout(() => resolve(false), Math.max(50, isWin && taskkillOk ? 500 : graceMs))
        t.unref?.()
      }),
    ])
    if ((graceDone || closed) && (!forcedPipeDestroy || taskkillOk) && (isWin || !isGroupAlive(pid))) {
      groupReaped = true
      return 'confirmed-stopped'
    }

    try {
      if (isWin) {
        if (!taskkillOk) {
          taskkillOk = await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
            .then(() => true)
            .catch(() => false)
        }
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
    if (isWin) {
      if ((forced || closed) && (!forcedPipeDestroy || taskkillOk)) {
        groupReaped = true
        return 'confirmed-stopped'
      }
      return 'unknown'
    }
    if ((await waitForGroupExit(pid, 1000)) && (forced || closed)) {
      groupReaped = true
      return 'confirmed-stopped'
    }
    return 'unknown'
  }

  return {
    pid: child.pid,
    child,
    exited,
    isRunning: () => !closed,
    terminate,
  }
}
