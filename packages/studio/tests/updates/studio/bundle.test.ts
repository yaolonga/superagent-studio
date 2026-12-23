import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const runtime = vi.hoisted(() => {
  const state = {
    journalPath: '',
    journalText: null as string | null,
    journalSymlink: false,
    targetManifest: null as Record<string, unknown> | null,
    calls: [] as { command: string; args: string[]; operation?: string; transaction?: string }[],
    failCommit: 'none' as 'none' | 'keep-committing' | 'after-delete',
    checkFailures: 0,
    failPrepareBeforeJournal: false,
  }

  const readJournal = () => state.journalText === null ? null : JSON.parse(state.journalText)
  const writeJournal = (value: unknown | null) => {
    state.journalText = value === null ? null : JSON.stringify(value)
  }

  const rtIsSymlink = vi.fn((path: string) => path === state.journalPath && state.journalSymlink)
  const rtExists = vi.fn((path: string) => path === state.journalPath && state.journalText !== null)
  const rtReadText = vi.fn((path: string) => {
    if (path !== state.journalPath || state.journalText === null) throw new Error('fixture journal is absent')
    return state.journalText
  })
  const rtExecSync = vi.fn((command: string, args: string[]) => {
    const operation = ['prepare', 'activate', 'commit', 'rollback', 'check', 'idle', 'verify']
      .find(candidate => args.includes(`--${candidate}`))
    const transactionIndex = args.indexOf('--transaction')
    const transaction = transactionIndex === -1 ? undefined : args[transactionIndex + 1]
    state.calls.push({ command, args: [...args], operation, transaction })

    if (operation === 'prepare') {
      if (state.failPrepareBeforeJournal) throw new Error('请先停止运行中或已启用自动恢复的 Profile：fixture-project')
      writeJournal({
        schema: 1,
        id: transaction,
        phase: 'prepared',
        oldExists: false,
        target: state.targetManifest,
      })
    } else if (operation === 'activate') {
      const journal = readJournal()
      if (journal) {
        journal.phase = 'activated'
        writeJournal(journal)
      }
    } else if (operation === 'commit') {
      const journal = readJournal()
      if (journal) {
        journal.phase = 'committing'
        writeJournal(journal)
      }
      if (state.failCommit === 'keep-committing') throw new Error('fixture commit interrupted before cleanup')
      writeJournal(null)
      if (state.failCommit === 'after-delete') throw new Error('fixture error after journal deletion')
    } else if (operation === 'rollback') {
      writeJournal(null)
    } else if (operation === 'check' && state.checkFailures > 0) {
      state.checkFailures -= 1
      throw new Error('fixture runtime check failed')
    }
    return ''
  })

  return { state, rtIsSymlink, rtExists, rtReadText, rtExecSync }
})

// Prevent even a test run on Windows from detecting or invoking the user's WSL/runtime.
vi.mock('../../../src/server/infra/runtime.js', () => ({
  IS_WIN_HOST: false,
  WSL_INFO: { available: false, distro: null, distros: [], user: null, defaultUser: null, home: '/' },
  toRuntimePath: (path: string) => path,
  rtIsSymlink: runtime.rtIsSymlink,
  rtExists: runtime.rtExists,
  rtReadText: runtime.rtReadText,
  rtExecSync: runtime.rtExecSync,
}))

import {
  ensureStudioBundle,
  readBundleTransaction,
  recoverBundleTransaction,
  type BundleContext,
  type BundleJournal,
  type BundleTransactionPhase,
} from '../../../src/server/services/updates/studio/bundle.js'

const JOURNAL = '.dsh-superagent-bundle.transaction.json'
const fixtures: string[] = []

const manifestBytes = Buffer.from('fixture archive bytes')
const manifest = {
  schema: 1,
  studioVersion: '0.3.0',
  pluginName: 'dsh-superagent',
  pluginVersion: '0.2.0',
  commit: null,
  archiveSha256: createHash('sha256').update(manifestBytes).digest('hex'),
  archiveBytes: manifestBytes.length,
  createdAt: '2026-12-19T14:00:00.000Z',
}

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'manager-bundle-'))
  fixtures.push(base)
  const packageRoot = join(base, 'temporary Studio package')
  mkdirSync(join(packageRoot, 'runtime'), { recursive: true })
  mkdirSync(join(packageRoot, 'scripts'), { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@superagent-studio/studio', version: manifest.studioVersion }))
  writeFileSync(join(packageRoot, 'runtime', 'dsh-superagent.manifest.json'), JSON.stringify(manifest))
  writeFileSync(join(packageRoot, 'runtime', 'dsh-superagent.tar.gz'), manifestBytes)
  writeFileSync(join(packageRoot, 'scripts', 'install-bundled-superagent.sh'), '# fixture only; runtime adapter is mocked\n')

  const runtimeRoot = join(base, 'isolated runtime root')
  const context: BundleContext = { packageRoot, runtimeRoot }
  runtime.state.journalPath = posix.join(runtimeRoot, 'state', JOURNAL)
  runtime.state.targetManifest = manifest
  return { base, packageRoot, runtimeRoot, context }
}

function journal(id: string, phase: BundleTransactionPhase, target: unknown = manifest): BundleJournal {
  return { schema: 1, id, phase, oldExists: false, target }
}

function setJournal(value: BundleJournal) {
  runtime.state.journalText = JSON.stringify(value)
}

function operations() {
  return runtime.state.calls.map(call => call.operation)
}

beforeEach(() => {
  runtime.state.journalPath = ''
  runtime.state.journalText = null
  runtime.state.journalSymlink = false
  runtime.state.targetManifest = null
  runtime.state.calls.length = 0
  runtime.state.failCommit = 'none'
  runtime.state.checkFailures = 0
  runtime.state.failPrepareBeforeJournal = false
  vi.clearAllMocks()
})

afterEach(() => {
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('Studio bundled runtime transaction journal', () => {
  it('reads a valid committing journal without changing it', () => {
    const f = fixture()
    const pending = journal(`startup-${randomUUID()}`, 'committing')
    setJournal(pending)

    expect(readBundleTransaction(f.context)).toEqual(pending)
    expect(runtime.state.journalText).toBe(JSON.stringify(pending))
    expect(runtime.state.calls).toHaveLength(0)
  })

  it.each([
    ['invalid JSON', '{not-json'],
    ['invalid schema', JSON.stringify({ schema: 2, id: 'startup-123', phase: 'committing', oldExists: false, target: {} })],
  ])('rejects a damaged journal (%s)', (_label, contents) => {
    const f = fixture()
    runtime.state.journalText = contents

    expect(() => readBundleTransaction(f.context)).toThrow('事务记录损坏')
    expect(runtime.state.calls).toHaveLength(0)
  })

  it('rejects a symbolic-link journal before attempting to read it', () => {
    const f = fixture()
    runtime.state.journalSymlink = true

    expect(() => readBundleTransaction(f.context)).toThrow('不能是符号链接')
    expect(runtime.rtReadText).not.toHaveBeenCalled()
    expect(runtime.state.calls).toHaveLength(0)
  })

  it('allows a committing transaction to commit, but never to roll back', () => {
    const f = fixture()
    const pending = journal('update-commit-123', 'committing')
    setJournal(pending)

    expect(() => recoverBundleTransaction(f.context, f.packageRoot, pending.id, false)).toThrow('不能再回滚')
    expect(runtime.state.calls).toHaveLength(0)

    recoverBundleTransaction(f.context, f.packageRoot, pending.id, true)
    expect(operations()).toEqual(['idle', 'commit'])
    expect(runtime.state.calls[0].transaction).toBe(pending.id)
    expect(runtime.state.calls[1].transaction).toBe(pending.id)
  })

  it('does not act on a journal owned by another transaction ID', () => {
    const f = fixture()
    const pending = journal('other-update-123', 'activated')
    setJournal(pending)

    expect(() => recoverBundleTransaction(f.context, f.packageRoot, 'current-update-123', true)).toThrow('不属于当前 Studio 更新')
    expect(runtime.state.calls).toHaveLength(0)
    expect(runtime.state.journalText).toBe(JSON.stringify(pending))
  })
})

describe('startup recovery of the bundled runtime', () => {
  it.each([
    ['committing', 'commit'],
    ['preparing', 'rollback'],
    ['prepared', 'rollback'],
    ['activated', 'rollback'],
    ['restoring', 'rollback'],
  ] as const)('recovers a matching startup transaction in its original ID (%s → %s)', (phase, recovery) => {
    const f = fixture()
    const startupId = `startup-${randomUUID()}`
    setJournal(journal(startupId, phase))

    ensureStudioBundle(f.context)

    expect(operations()).toEqual(['idle', recovery, 'check'])
    expect(runtime.state.calls[0].transaction).toBe(startupId)
    expect(runtime.state.calls[1].transaction).toBe(startupId)
    expect(runtime.state.calls[2].transaction).toBeUndefined()
    expect(runtime.state.journalText).toBeNull()
  })

  it('refuses an unknown pending transaction without invoking the installer', () => {
    const f = fixture()
    setJournal(journal('update-job-123', 'activated'))

    expect(() => ensureStudioBundle(f.context)).toThrow('必须由 Studio 更新恢复')
    expect(runtime.state.calls).toHaveLength(0)
  })

  it('refuses a startup transaction whose target manifest differs from the package', () => {
    const f = fixture()
    const startupId = `startup-${randomUUID()}`
    setJournal(journal(startupId, 'committing', { ...manifest, studioVersion: '9.9.9' }))

    expect(() => ensureStudioBundle(f.context)).toThrow('必须由 Studio 更新恢复')
    expect(runtime.state.calls).toHaveLength(0)
  })

  it('does not roll back when commit reports an error after deleting the journal', () => {
    const f = fixture()
    runtime.state.failCommit = 'after-delete'
    runtime.state.checkFailures = 1

    expect(() => ensureStudioBundle(f.context)).not.toThrow()

    expect(operations()).toEqual(['check', 'prepare', 'activate', 'check', 'commit', 'check'])
    expect(runtime.state.calls.some(call => call.operation === 'rollback')).toBe(false)
    expect(runtime.state.journalText).toBeNull()
  })

  it('reports the Profile guard instead of rechecking the old bundle before a transaction exists', () => {
    const f = fixture()
    runtime.state.checkFailures = 1
    runtime.state.failPrepareBeforeJournal = true

    expect(() => ensureStudioBundle(f.context)).toThrow(
      '请先停止运行中或已启用自动恢复的 Profile：fixture-project',
    )

    expect(operations()).toEqual(['check', 'prepare'])
    expect(runtime.state.journalText).toBeNull()
  })

  it('preserves a committing startup transaction after an interrupted commit', () => {
    const f = fixture()
    runtime.state.failCommit = 'keep-committing'
    runtime.state.checkFailures = 1

    expect(() => ensureStudioBundle(f.context)).toThrow('事务已进入提交阶段')

    const pending = JSON.parse(runtime.state.journalText!) as BundleJournal
    expect(pending.id).toMatch(/^startup-[0-9a-f-]{36}$/)
    expect(pending.phase).toBe('committing')
    expect(operations()).toEqual(['check', 'prepare', 'activate', 'check', 'commit'])
    expect(runtime.state.calls.some(call => call.operation === 'rollback')).toBe(false)
    expect(runtime.state.calls.slice(1).every(call => call.transaction === pending.id)).toBe(true)
  })
})
