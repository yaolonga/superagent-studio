/**
 * Cross-platform process-tree supervision: owns a detached process group on POSIX
 * and uses a Win32 Job Object supervisor (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) on Windows
 * so detached or no-stdio grandchild processes cannot outlive turn completion or cancellation (`R15`, `R20`).
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function quoteWinCrtArg(arg: string): string {
  if (!arg) return '""'
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  return `"${escaped}"`
}

function quoteWinCmdArg(arg: string): string {
  if (!arg) return '""'
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  return `"${escaped.replace(/%/g, '^%')}"`
}

const WIN_JOB_RUNNER_CS = `
using System;
using System.Runtime.InteropServices;
using System.Threading;

/** Win32 Job Object runner ensuring child and detached descendants terminate with parent or job handle close. */
class SuperAgentWinJobRunner {
  [StructLayout(LayoutKind.Sequential)]
  struct STARTUPINFO {
    public int cb; public IntPtr lpReserved; public IntPtr lpDesktop; public IntPtr lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
    public int dwFlags; public short wShowWindow; public short cbReserved2;
    public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit;
    public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
    public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
    public long TotalUserTime; public long TotalKernelTime;
    public long ThisPeriodTotalUserTime; public long ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount; public uint TotalProcesses;
    public uint ActiveProcesses; public uint TotalTerminatedProcesses;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int cbInfo);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, int cbInfo, out int returnLength);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, string cmdLine, IntPtr procAttr, IntPtr threadAttr, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr hThread);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProcess, out uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr hJob, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);

  static int Main() {
    string cmdLine = Environment.GetEnvironmentVariable("SUPERAGENT_AGENT_HOST_WIN_JOB_CMDLINE");
    if (string.IsNullOrEmpty(cmdLine)) return 199;
    Environment.SetEnvironmentVariable("SUPERAGENT_AGENT_HOST_WIN_JOB_CMDLINE", null);
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) return 198;
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info))) {
      CloseHandle(job);
      return 198;
    }

    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(si);
    PROCESS_INFORMATION pi;
    const uint CREATE_SUSPENDED = 0x00000004;
    if (!CreateProcessW(null, cmdLine, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED, IntPtr.Zero, null, ref si, out pi)) {
      int err = Marshal.GetLastWin32Error();
      Console.Error.WriteLine("CreateProcessW failed: " + err);
      CloseHandle(job);
      return 197;
    }
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
      TerminateJobObject(job, 1);
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      CloseHandle(job);
      return 196;
    }
    ResumeThread(pi.hThread);
    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    uint code = 1;
    GetExitCodeProcess(pi.hProcess, out code);
    TerminateJobObject(job, code);
    var acct = new JOBOBJECT_BASIC_ACCOUNTING_INFORMATION();
    int retLen;
    for (int i = 0; i < 100; i++) {
      if (!QueryInformationJobObject(job, 1, out acct, Marshal.SizeOf(acct), out retLen) || acct.ActiveProcesses == 0) break;
      Thread.Sleep(10);
    }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    CloseHandle(job);
    return (int)code;
  }
}
`

let cachedWinJobExe: string | null | undefined
function getWinJobSupervisorExe(): string | null {
  if (process.platform !== 'win32') return null
  if (process.env.SUPERAGENT_AGENT_HOST_DISABLE_WIN_JOB === '1') return null
  if (cachedWinJobExe !== undefined) return cachedWinJobExe
  const cacheDir = join(tmpdir(), 'superagent-studio-win-job')
  const targetExe = join(cacheDir, 'superagent-win-job-v1.exe')
  if (existsSync(targetExe)) {
    cachedWinJobExe = targetExe
    return targetExe
  }
  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
  if (!existsSync(csc)) {
    cachedWinJobExe = null
    return null
  }
  const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`
  const csPath = join(cacheDir, `job-${suffix}.cs`)
  const tmpExe = join(cacheDir, `job-${suffix}.exe`)
  try {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(csPath, WIN_JOB_RUNNER_CS, 'utf8')
    execFileSync(csc, ['/nologo', '/optimize+', `/out:${tmpExe}`, csPath], { windowsHide: true, timeout: 15_000 })
    if (!existsSync(targetExe)) {
      try { renameSync(tmpExe, targetExe) } catch {}
    }
    if (existsSync(targetExe)) {
      cachedWinJobExe = targetExe
      return targetExe
    }
  } catch {
    // Fall back safely: callers return `ownedWork: 'unknown'` when Windows Job tracking is unavailable.
  } finally {
    try { rmSync(csPath, { force: true }) } catch {}
    try { rmSync(tmpExe, { force: true }) } catch {}
  }
  cachedWinJobExe = null
  return null
}

/** Refuses to launch a hosted worker on Windows without process-tree supervision. */
export function requireWorkerProcessTree(): void {
  if (process.platform !== 'win32' || getWinJobSupervisorExe()) return
  const message = 'Windows Job Object supervisor is unavailable. Restore the supervisor before starting hosted workers.'
  throw Object.assign(new Error(message), {
    executionError: { code: 'WORKER_PROCESS_SUPERVISION_UNAVAILABLE', message, phase: 'configuration', retryable: false },
  })
}

/** Resolves native binaries and Windows `.cmd`/`.bat` shims with lossless argument forwarding. */
export function resolveCliSpawn(command: string, args: readonly string[]): {
  command: string
  args: string[]
  windowsVerbatimArguments?: boolean
} {
  const trimmed = command.trim()
  if (process.platform === 'win32' && (/\.(cmd|bat)$/i.test(trimmed) || !/\.[a-z0-9]+$/i.test(trimmed))) {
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
  readonly exited: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; spawnError?: string }>
  isRunning(): boolean
  terminate(graceMs?: number): Promise<'confirmed-stopped' | 'unknown'>
}

export interface SpawnTreeOptions {
  command: string
  args: readonly string[]
  cwd: string
  env: Record<string, string | undefined>
  stdinText?: string
  /** Keep stdin open for bidirectional protocols such as ACP. Defaults to false for legacy JSONL CLIs. */
  keepStdinOpen?: boolean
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
  const winJobExe = isWin ? getWinJobSupervisorExe() : null
  const jobSupervised = Boolean(winJobExe)
  const spawnCmd = winJobExe ?? resolved.command
  const spawnArgs = winJobExe ? [] : resolved.args
  const spawnEnv = winJobExe
    ? {
        ...cleanEnv,
        SUPERAGENT_AGENT_HOST_WIN_JOB_CMDLINE: resolved.windowsVerbatimArguments
          ? `${quoteWinCrtArg(resolved.command)} /d /s /c ${resolved.args[3]}`
          : [resolved.command, ...resolved.args].map(quoteWinCrtArg).join(' '),
      }
    : cleanEnv
  const child = spawn(spawnCmd, spawnArgs, {
    cwd: options.cwd,
    env: spawnEnv,
    detached: !isWin,
    windowsHide: true,
    ...(!winJobExe && resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let closed = false
  let settled = false
  let groupReaped = false
  let forcedPipeDestroy = false
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  child.stdout?.on('data', chunk => { options.onStdoutChunk?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
  child.stderr?.on('data', chunk => { options.onStderrChunk?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })

  const exited = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; spawnError?: string }>(resolve => {
    const finish = (code: number | null, signal: NodeJS.Signals | null, forcedClose = false, spawnError?: string) => {
      if (closeTimer) {
        clearTimeout(closeTimer)
        closeTimer = undefined
      }
      closed = true
      if (forcedClose) forcedPipeDestroy = true
      if (!forcedClose && ((!isWin && child.pid && !isGroupAlive(child.pid)) || (isWin && jobSupervised && code !== null))) {
        groupReaped = true
      }
      if (settled) return
      settled = true
      resolve({ exitCode: code, signal, ...(spawnError ? { spawnError } : {}) })
    }
    child.once('error', err => finish(null, null, false, err instanceof Error ? err.message : String(err)))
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

  if (!options.keepStdinOpen) child.stdin?.end(options.stdinText)
  else if (options.stdinText !== undefined) child.stdin?.write(options.stdinText)

  const terminate = async (graceMs = 1500): Promise<'confirmed-stopped' | 'unknown'> => {
    const pid = child.pid
    if (!pid || pid <= 1 || pid === process.pid) return closed && !forcedPipeDestroy ? 'confirmed-stopped' : 'unknown'
    if (groupReaped) return 'confirmed-stopped'

    if (closed) {
      if (isWin) {
        // Without an active Win32 Job Object supervisor, parent exit (`close`) does NOT prove detached
        // descendants stopped — return `'unknown'` unless forced `taskkill` actually reaped a live tree.
        if (jobSupervised && !forcedPipeDestroy) {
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
    if ((graceDone || closed) && (!isWin || (jobSupervised && !forcedPipeDestroy)) && (isWin || !isGroupAlive(pid))) {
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
      if ((forced || closed) && jobSupervised && !forcedPipeDestroy) {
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
