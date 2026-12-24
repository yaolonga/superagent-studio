import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { StudioUpdateJob } from '../../../../shared/updates/studio.js'

export interface InternalStudioJob extends StudioUpdateJob {
  repo: string
  source?: 'release' | 'npm'
  registry?: string
  tag?: string
  candidateRoot?: string
  rollbackRoot?: string
  ownerPid: number
  restoreOwnerPid?: number
}

export interface ActiveStudioRelease {
  packageRoot: string
  version: string
  launcherVersion: string
  previousRoot?: string
  previousVersion?: string
}

export function isStudioProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code !== 'ESRCH'
  }
}

export function createStudioStore(directory: string) {
  if (!isAbsolute(directory)) throw new Error('Studio更新目录必须是宿主机绝对路径')
  const root = resolve(directory)
  const jobFile = join(root, 'job.json')
  const activeFile = join(root, 'active.json')
  const lockFile = join(root, 'install.lock')
  const assertRoot = () => {
    if (existsSync(root) && lstatSync(root).isSymbolicLink()) throw new Error('更新目录不能是符号链接')
  }
  const ensureRoot = () => {
    assertRoot()
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  const read = <T>(path: string): T | null => {
    assertRoot()
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error('Studio更新记录不能是符号链接')
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as T
    } catch (error: any) {
      if (error?.code === 'ENOENT') return null
      throw new Error(`Studio更新记录损坏：${path.endsWith('active.json') ? 'active.json' : 'job.json'}`)
    }
  }
  const atomicWrite = (path: string, value: unknown) => {
    ensureRoot()
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
      renameSync(temporary, path)
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary)
    }
  }
  const assertCandidate = (candidate: string) => {
    const releases = join(root, 'releases')
    for (const base of [root, releases]) {
      if (existsSync(base) && lstatSync(base).isSymbolicLink())
        throw new Error('Studio版本目录不能经过符号链接')
    }
    const rel = relative(releases, resolve(candidate))
    if (!isAbsolute(candidate) || !rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error('Studio版本目录超出隔离更新目录')
    }
    let component = releases
    for (const part of rel.split(sep)) {
      component = join(component, part)
      if (existsSync(component) && lstatSync(component).isSymbolicLink())
        throw new Error('Studio版本目录不能经过符号链接')
    }
  }
  const readJob = (): InternalStudioJob | null => {
    const job = read<InternalStudioJob>(jobFile)
    if (job?.candidateRoot) assertCandidate(job.candidateRoot)
    return job
  }
  const writeJob = (job: InternalStudioJob) => {
    if (job.candidateRoot) assertCandidate(job.candidateRoot)
    atomicWrite(jobFile, job)
  }
  const readActive = (): ActiveStudioRelease | null => {
    const active = read<ActiveStudioRelease>(activeFile)
    if (active) assertCandidate(active.packageRoot)
    return active
  }
  const writeActive = (active: ActiveStudioRelease) => {
    if (!active.launcherVersion?.trim()) throw new Error('Studio更新记录缺少启动入口版本')
    assertCandidate(active.packageRoot)
    atomicWrite(activeFile, active)
  }
  const acquireLock = (jobId: string): (() => void) => {
    ensureRoot()
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(jobId)) throw new Error('更新任务标识不合法')
    const oldLock = read<{ pid: number; jobId: string }>(lockFile)
    if (oldLock && !isStudioProcessAlive(oldLock.pid)) {
      // 仅回收已经退出的进程。ready 等待显式应用，不因下载进程退出而失效。
      const oldJob = readJob()
      if (
        oldJob &&
        oldJob.id === oldLock.jobId &&
        ['downloading', 'verifying'].includes(oldJob.phase)
      ) {
        writeJob({
          ...oldJob,
          phase: 'failed',
          endedAt: new Date().toISOString(),
          error: '上次更新进程已退出，可重新更新',
        })
      }
      const current = read<{ pid: number; jobId: string }>(lockFile)
      if (current?.pid === oldLock.pid && current.jobId === oldLock.jobId) unlinkSync(lockFile)
    }
    let descriptor: number | undefined
    const lock = { pid: process.pid, jobId }
    try {
      descriptor = openSync(lockFile, 'wx', 0o600)
      writeFileSync(descriptor, JSON.stringify(lock))
      closeSync(descriptor)
      descriptor = undefined
      return () => {
        const current = read<{ pid: number; jobId: string }>(lockFile)
        if (current?.pid === lock.pid && current.jobId === lock.jobId) unlinkSync(lockFile)
      }
    } catch (error: any) {
      // The exclusive create belongs to this call. Close and remove only that
      // newly-created file so a failed write never strands the install lock.
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor)
        } catch {
          // Preserve the original write/open error.
        }
      }
      if (descriptor !== undefined) {
        try {
          unlinkSync(lockFile)
        } catch {
          // Preserve the original error; never replace a lock we did not create.
        }
      }
      if (error?.code === 'EEXIST') throw new Error('Studio正在下载或验证更新，请稍候')
      throw error
    }
  }
  const clearActive = () => {
    assertRoot()
    if (existsSync(activeFile)) unlinkSync(activeFile)
  }
  return { root, readJob, writeJob, readActive, writeActive, clearActive, acquireLock, assertCandidate }
}
