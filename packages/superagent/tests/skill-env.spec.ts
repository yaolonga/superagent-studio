import { spawn } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SENSITIVE_ENV_PATTERN, type SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { guardDecision } from '../src/app/guard.ts'
import { readSkillEnvView, readSkillManifest, redact, saveSkillManifest, SkillEnvConflict, skillEnvPendingDir, skillEnvTools, SKILL_ENV_GUIDANCE, type SkillEnvHost } from '../src/app/tools/skill-env.ts'
import { workerGitConfig } from '../src/infra/environment.ts'

const TOKEN = 'tok-SECRET-9f3a/with"quote'
const KEY = 'sk-live-0123456789'
const posix = process.platform !== 'win32'

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync), renameSync: vi.fn(actual.renameSync),
    lstatSync: vi.fn(actual.lstatSync), mkdirSync: vi.fn(actual.mkdirSync), openSync: vi.fn(actual.openSync) }
})

let dir: string
let file: string
const manifest = {
  skills: {
    deploy: [
      { key: 'SERVICE_MANAGER_MCP_TOKEN', label: 'Manager token', type: 'secret', value: TOKEN },
      { key: 'DEPLOY_REGION', label: 'Region', type: 'text', value: 'eu-west-1' },
      { key: 'DEPLOY_RETRIES', label: 'Retries', type: 'number', value: '3' },
      { key: 'DEPLOY_DRY_RUN', label: 'Dry run', type: 'boolean', value: false },
      { key: 'DEPLOY_UNSET_SECRET', label: 'Unset', type: 'secret', value: '' },
    ],
    notify: [
      { key: 'NOTIFY_API_KEY', label: 'API key', type: 'secret', value: KEY },
      { key: 'NOTIFY_CHANNEL', label: 'Channel', type: 'text', value: '#ops' },
    ],
  },
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'skill-env-'))
  mkdirSync(join(dir, 'state'))
  file = join(dir, 'skill-env.json')
  writeFileSync(file, JSON.stringify(manifest))
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const operation of [writeFileSync, renameSync, lstatSync, mkdirSync, openSync]) vi.mocked(operation).mockReset()
  rmSync(dir, { recursive: true, force: true })
})

type Spec = { argv: readonly string[]; cwd: string; env?: Record<string, string | undefined>; signal?: AbortSignal; stdio: { stdout: Record<string, unknown>; stderr: Record<string, unknown> } }
/** A SubprocessRuntime on child_process that scrubs credential-shaped ambient variables and merges the explicit env after, as DSH's does. */
const realRuntime = (seen: Spec[] = []): SubprocessRuntime => ({
  spawn: (spec: Spec) => {
    seen.push(spec)
    const env: Record<string, string> = {}
    for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !SENSITIVE_ENV_PATTERN.test(name)) env[name] = value
    for (const [name, value] of Object.entries(spec.env ?? {})) { if (value === undefined) delete env[name]; else env[name] = value }
    const child = spawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    spec.signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', (code, signal) => resolve({ exitCode: code, signal })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
const host = (subprocess: SubprocessRuntime = realRuntime()): SkillEnvHost => ({ file, stateDir: join(dir, 'state'), subprocess, lifetime: new AbortController().signal })
const toolsFor = (role: 'orchestrator' | 'worker', subprocess?: SubprocessRuntime, directory?: string) => {
  const tools = Object.fromEntries(skillEnvTools(host(subprocess), role, () => directory).map(tool => [tool.name, tool]))
  const call = (name: string, args: unknown, signal = new AbortController().signal) => tools[name]!.execute(tools[name]!.schema.parse(args), signal) as Promise<Record<string, any>>
  return { tools, call }
}

describe('skill_env', () => {
  it('lists real values of text, number and boolean variables, and for a secret only whether it is configured', async () => {
    const { call } = toolsFor('worker')
    const result = await call('skill_env', {})
    expect(result.skills.deploy).toEqual([
      { key: 'SERVICE_MANAGER_MCP_TOKEN', label: 'Manager token', type: 'secret', configured: true },
      { key: 'DEPLOY_REGION', label: 'Region', type: 'text', value: 'eu-west-1' },
      { key: 'DEPLOY_RETRIES', label: 'Retries', type: 'number', value: 3 },
      { key: 'DEPLOY_DRY_RUN', label: 'Dry run', type: 'boolean', value: false },
      { key: 'DEPLOY_UNSET_SECRET', label: 'Unset', type: 'secret', configured: false },
    ])
    const text = JSON.stringify(result)
    expect(text).not.toContain(TOKEN)
    expect(text).not.toContain(KEY)
    expect(text).not.toContain('"value":"sk-')
  })

  it('filters by skill and refuses a skill the manifest does not have', async () => {
    const { call } = toolsFor('orchestrator')
    expect(Object.keys((await call('skill_env', { skill: 'notify' })).skills)).toEqual(['notify'])
    await expect(call('skill_env', { skill: 'missing' })).rejects.toThrow('Unknown skill missing; the manifest has: deploy, notify')
  })

  it('names where a manifest is wrong without repeating what it holds', () => {
    writeFileSync(file, JSON.stringify({ skills: { bad: [{ key: 'PATH', label: '', type: 'secret', value: 'leak-me-not' }] } }))
    expect(() => readSkillManifest(file)).toThrow('invalid at skills.bad.0.key')
    try { readSkillManifest(file) } catch (error) { expect(String(error)).not.toContain('leak-me-not') }
    writeFileSync(file, '{"skills": leak-me-not')
    expect(() => readSkillManifest(file)).toThrow('cannot be read as JSON')
    try { readSkillManifest(file) } catch (error) { expect(String(error)).not.toContain('leak-me-not') }
    writeFileSync(file, JSON.stringify({ skills: { bad: [{ key: 'N', label: '', type: 'number', value: 'not-a-number' }] } }))
    expect(() => readSkillManifest(file)).toThrow('invalid at skills.bad.0')
  })

  it('returns empty skills when the manifest file does not exist (ENOENT)', async () => {
    const missing = join(dir, 'credentials', 'skill-env.json')
    expect(readSkillManifest(missing)).toEqual({})
    const missingHost: SkillEnvHost = { file: missing, stateDir: join(dir, 'state'), subprocess: realRuntime(), lifetime: new AbortController().signal }
    const missingTools = Object.fromEntries(skillEnvTools(missingHost, 'worker', () => join(dir, 'state')).map(t => [t.name, t]))
    const execTool = (name: string, args: unknown) => missingTools[name]!.execute(missingTools[name]!.schema.parse(args), new AbortController().signal)
    expect(await execTool('skill_env', {})).toEqual({ skills: {} })
    await expect(execTool('run_skill_command', { command: 'true', skills: ['missing'] })).rejects.toThrow('Unknown skill missing')
    if (posix) {
      expect(await execTool('run_skill_command', { command: 'echo ok' })).toMatchObject({ exit_code: 0, stdout: 'ok\n', skills: [] })
    }
  })

  it('saves manifest creating parent directories, keeps untouched secrets, and rejects duplicate keys', () => {
    const nested = join(dir, 'credentials', 'nested', 'skill-env.json')
    const initial = saveSkillManifest(nested, {
      baseRevision: readSkillEnvView(nested).revision,
      skills: {
        deploy: [
          { key: 'DEPLOY_TOKEN', label: 'Token', type: 'secret', value: 'sec-1' },
          { key: 'REGION', label: 'Region', type: 'text', value: 'us-east-1' },
        ],
      },
    })
    expect(initial.skills.deploy).toEqual([
      { key: 'DEPLOY_TOKEN', label: 'Token', type: 'secret', configured: true },
      { key: 'REGION', label: 'Region', type: 'text', value: 'us-east-1' },
    ])
    saveSkillManifest(nested, {
      baseRevision: initial.revision,
      skills: {
        deploy: [
          { key: 'DEPLOY_TOKEN', label: 'Token updated', type: 'secret', keepSecret: true },
          { key: 'REGION', label: 'Region', type: 'text', value: 'eu-west-1' },
        ],
      },
    })
    expect(readSkillManifest(nested).deploy).toEqual([
      { key: 'DEPLOY_TOKEN', label: 'Token updated', type: 'secret', value: 'sec-1' },
      { key: 'REGION', label: 'Region', type: 'text', value: 'eu-west-1' },
    ])
    expect(() => saveSkillManifest(nested, {
      baseRevision: readSkillEnvView(nested).revision,
      skills: { deploy: [{ key: 'A', label: '', type: 'text', value: '1' }, { key: 'A', label: '', type: 'text', value: '2' }] },
    })).toThrow('Duplicate variable key A in skill deploy')
  })

  it('preserves a renamed secret by its original key and never returns its value', () => {
    const saved = saveSkillManifest(file, { baseRevision: readSkillEnvView(file).revision, skills: {
      deploy: [{ key: 'RENAMED_TOKEN', previousKey: 'SERVICE_MANAGER_MCP_TOKEN', type: 'secret', keepSecret: true }],
    } })
    expect(saved.skills.deploy).toEqual([{ key: 'RENAMED_TOKEN', label: '', type: 'secret', configured: true }])
    expect(readSkillManifest(file).deploy![0]!.value).toBe(TOKEN)
    expect(JSON.stringify(saved)).not.toContain(TOKEN)
    expect(readFileSync(file, 'utf8')).not.toContain('previousKey')
  })

  it.each(['MISSING_TOKEN', 'DEPLOY_REGION'])('rejects preservation from unknown or non-secret key %s without changing the file', previousKey => {
    const before = readFileSync(file, 'utf8')
    expect(() => saveSkillManifest(file, { baseRevision: readSkillEnvView(file).revision, skills: {
      deploy: [{ key: 'RENAMED_TOKEN', previousKey, type: 'secret', keepSecret: true }],
    } })).toThrow(SkillEnvConflict)
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(readdirSync(dir).some(name => name.endsWith('.tmp') || name.endsWith('.lock'))).toBe(false)
  })

  it('rejects missing and stale revisions, including changes to secrets hidden from the panel', () => {
    const before = readSkillEnvView(file)
    expect(() => saveSkillManifest(file, { skills: {} })).toThrow('baseRevision')
    writeFileSync(file, JSON.stringify({ skills: { deploy: [{ key: 'TOKEN', type: 'secret', value: 'new-secret' }] } }))
    const changed = readFileSync(file, 'utf8')
    expect(readSkillEnvView(file).revision).not.toBe(before.revision)
    expect(() => saveSkillManifest(file, { baseRevision: before.revision, skills: {} })).toThrow(SkillEnvConflict)
    expect(readFileSync(file, 'utf8')).toBe(changed)
  })

  it('allows only the first of two saves based on the same snapshot', async () => {
    const baseRevision = readSkillEnvView(file).revision
    const results = await Promise.allSettled(['east', 'west'].map(value => Promise.resolve().then(() => saveSkillManifest(file, {
      baseRevision, skills: { deploy: [{ key: 'REGION', type: 'text', value }] },
    }))))
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(SkillEnvConflict)
    expect(readSkillManifest(file).deploy![0]!.value).toBe('east')
  })

  it('does not enter the revision check while another writer owns the manifest lock', () => {
    const before = readFileSync(file, 'utf8')
    const release = lockSync(file, { realpath: false })
    try {
      expect(() => saveSkillManifest(file, { baseRevision: readSkillEnvView(file).revision, skills: {} })).toThrow(SkillEnvConflict)
      expect(readFileSync(file, 'utf8')).toBe(before)
    } finally { release() }
  })

  it('holds the lock until the replacement is complete', () => {
    const request = { baseRevision: readSkillEnvView(file).revision, skills: {} }
    const actualRename = vi.mocked(renameSync).getMockImplementation()!
    vi.mocked(renameSync).mockImplementationOnce((from, to) => {
      expect(() => saveSkillManifest(file, request)).toThrow(SkillEnvConflict)
      actualRename(from, to)
    })
    expect(saveSkillManifest(file, request).skills).toEqual({})
  })

  it('retains the old file after a partial temporary write or a failed replacement and cleans up only its own temporary file', () => {
    const before = readFileSync(file, 'utf8')
    const request = { baseRevision: readSkillEnvView(file).revision, skills: {} }
    const pending = skillEnvPendingDir(file)
    mkdirSync(pending, { mode: 0o700 })
    const foreign = join(pending, 'someone-else.tmp')
    writeFileSync(foreign, 'keep')
    const actualWrite = vi.mocked(writeFileSync).getMockImplementation()!
    vi.mocked(writeFileSync).mockImplementationOnce((...args) => {
      actualWrite(args[0], 'partial')
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    })
    expect(() => saveSkillManifest(file, request)).toThrow('disk full')
    expect(readFileSync(file, 'utf8')).toBe(before)
    vi.mocked(renameSync).mockImplementationOnce(() => { throw Object.assign(new Error('replacement denied'), { code: 'EACCES' }) })
    expect(() => saveSkillManifest(file, request)).toThrow('replacement denied')
    expect(readFileSync(file, 'utf8')).toBe(before)
    vi.mocked(renameSync).mockImplementationOnce(() => { throw Object.assign(new Error('cross-device rename'), { code: 'EXDEV' }) })
    expect(() => saveSkillManifest(file, request)).toThrow('cross-device rename')
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(readdirSync(pending)).toEqual(['someone-else.tmp'])
    expect(saveSkillManifest(file, request).skills).toEqual({})
    expect(readFileSync(foreign, 'utf8')).toBe('keep')
  })

  it('writes private temporary files in the stable private sibling directory and retains the directory', () => {
    const pending = skillEnvPendingDir(file)
    expect(pending).toBe(join(dir, '.skill-env.json.pending'))
    const actualRename = vi.mocked(renameSync).getMockImplementation()!
    vi.mocked(renameSync).mockImplementationOnce((from, to) => {
      expect(dirname(String(from))).toBe(pending)
      expect(openSync).toHaveBeenCalledWith(from, 'wx', 0o600)
      expect(mkdirSync).toHaveBeenCalledWith(pending, { mode: 0o700 })
      if (posix) {
        expect(statSync(pending).mode & 0o777).toBe(0o700)
        expect(statSync(from).mode & 0o777).toBe(0o600)
      }
      actualRename(from, to)
    })
    saveSkillManifest(file, { baseRevision: readSkillEnvView(file).revision, skills: {} })
    expect(statSync(pending).isDirectory()).toBe(true)
    expect(readdirSync(pending)).toEqual([])
  })

  it('rejects a non-directory pending path without replacing the manifest', () => {
    const before = readFileSync(file, 'utf8')
    writeFileSync(skillEnvPendingDir(file), 'foreign')
    expect(() => saveSkillManifest(file, { baseRevision: readSkillEnvView(file).revision, skills: {} })).toThrow('real directory')
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(readFileSync(skillEnvPendingDir(file), 'utf8')).toBe('foreign')
  })

  it('rejects an existing symlink pending path before opening a temporary file', () => {
    const before = readFileSync(file, 'utf8')
    const pending = skillEnvPendingDir(file)
    mkdirSync(pending)
    vi.mocked(lstatSync).mockReturnValueOnce({ isSymbolicLink: () => true, isDirectory: () => true } as ReturnType<typeof lstatSync>)
    vi.mocked(openSync).mockClear()
    expect(() => saveSkillManifest(file, { baseRevision: readSkillEnvView(file).revision, skills: {} })).toThrow('real directory')
    expect(openSync).not.toHaveBeenCalled()
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('returns the version of malformed JSON for explicit repair but cannot retain a secret from it', () => {
    writeFileSync(file, '{broken')
    const view = readSkillEnvView(file)
    expect(view.revision).not.toBe('')
    expect(view.error).toContain('JSON')
    expect(() => saveSkillManifest(file, { baseRevision: view.revision,
      skills: { deploy: [{ key: 'TOKEN', type: 'secret', keepSecret: true }] } })).toThrow(SkillEnvConflict)
    expect(saveSkillManifest(file, { baseRevision: view.revision, skills: {} }).error).toBeUndefined()
  })
})

describe('run_skill_command', () => {
  it('passes the manifest through an explicit env, keeps the host isolation, and never touches process.env', async () => {
    const seen: Spec[] = []
    const { call } = toolsFor('worker', realRuntime(seen), join(dir, 'state'))
    vi.stubEnv('PATH', '/usr/bin:/bin')
    if (posix) await call('run_skill_command', { command: 'true' })
    else seen.length = 0
    const fake = { spawn: (spec: Spec) => { seen.push(spec); return { done: Promise.resolve({ exitCode: 0, signal: null }), collected: {} } } } as unknown as SubprocessRuntime
    await toolsFor('worker', fake, join(dir, 'state')).call('run_skill_command', { command: 'echo hi', skills: ['deploy'] })
    const spec = seen.at(-1)!
    expect(spec.argv).toEqual(['sh', '-c', 'echo hi'])
    expect(spec.cwd).toBe(join(dir, 'state'))
    // A credential-shaped name survives because it is passed explicitly, which is what DSH's scrub lets through.
    expect(spec.env).toMatchObject({ SERVICE_MANAGER_MCP_TOKEN: TOKEN, DEPLOY_REGION: 'eu-west-1', DEPLOY_RETRIES: '3', DEPLOY_DRY_RUN: 'false' })
    expect(spec.env).not.toHaveProperty('NOTIFY_API_KEY')
    expect(spec.env).not.toHaveProperty('DEPLOY_UNSET_SECRET')
    expect(spec.env).toMatchObject({ GIT_CONFIG_GLOBAL: workerGitConfig(join(dir, 'state')), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })
    expect(spec.env!.PATH!.split(delimiter)[0]).toBe(join(dir, 'state', 'worker-bin'))
    // Neither stream spills, since a spill would keep the unredacted output on disk.
    expect(spec.stdio.stdout).not.toHaveProperty('spill')
    expect(spec.stdio.stderr).not.toHaveProperty('spill')
    expect(process.env.SERVICE_MANAGER_MCP_TOKEN).toBeUndefined()
    expect(process.env.NOTIFY_API_KEY).toBeUndefined()
  })

  it('injects every skill by default and only the named skills when given', async () => {
    const seen: Spec[] = []
    const fake = { spawn: (spec: Spec) => { seen.push(spec); return { done: Promise.resolve({ exitCode: 0, signal: null }), collected: {} } } } as unknown as SubprocessRuntime
    const { call } = toolsFor('worker', fake)
    await call('run_skill_command', { command: 'true' })
    expect(seen[0]!.env).toMatchObject({ SERVICE_MANAGER_MCP_TOKEN: TOKEN, NOTIFY_API_KEY: KEY })
    await call('run_skill_command', { command: 'true', skills: ['notify'] })
    expect(seen[1]!.env).toMatchObject({ NOTIFY_API_KEY: KEY, NOTIFY_CHANNEL: '#ops' })
    expect(seen[1]!.env).not.toHaveProperty('SERVICE_MANAGER_MCP_TOKEN')
    await expect(call('run_skill_command', { command: 'true', skills: ['missing'] })).rejects.toThrow('Unknown skill missing')
    await expect(call('run_skill_command', { command: 'true', workdir: join(dir, 'absent') })).rejects.toThrow('workdir is not an existing directory')
  })

  it.skipIf(!posix)('lets a real command use a token and redacts it from stdout and stderr, as written and as JSON spells it', async () => {
    const { call } = toolsFor('worker', undefined, join(dir, 'state'))
    // The command sees the whole secret, so its length is the secret's.
    expect((await call('run_skill_command', { command: 'printf %s "$SERVICE_MANAGER_MCP_TOKEN" | wc -c', skills: ['deploy'] })).stdout.trim()).toBe(String(TOKEN.length))
    const echoed = await call('run_skill_command', {
      command: 'echo "out:$SERVICE_MANAGER_MCP_TOKEN key:$NOTIFY_API_KEY region:$DEPLOY_REGION"; echo "err:$SERVICE_MANAGER_MCP_TOKEN" >&2; printenv | grep -c SERVICE_MANAGER_MCP_TOKEN; '
        + `node -e 'console.log(JSON.stringify({ t: process.env.SERVICE_MANAGER_MCP_TOKEN }))' 2>&1 || true; exit 3`,
    })
    expect(echoed.exit_code).toBe(3)
    expect(echoed.timed_out).toBe(false)
    expect(echoed.skills).toEqual(['deploy', 'notify'])
    expect(echoed.stdout).toContain(`out:${'[REDACTED]'} key:[REDACTED] region:eu-west-1`)
    expect(echoed.stderr).toBe('err:[REDACTED]\n')
    for (const text of [echoed.stdout, echoed.stderr]) { expect(text).not.toContain(TOKEN); expect(text).not.toContain(KEY); expect(text).not.toContain(JSON.stringify(TOKEN).slice(1, -1)) }
    expect(process.env.SERVICE_MANAGER_MCP_TOKEN).toBeUndefined()
  })

  it.skipIf(!posix)('runs in a given directory, accepts pipes and scripts, and stops at its time limit', async () => {
    mkdirSync(join(dir, 'state', 'sub'))
    const { call } = toolsFor('worker', undefined, join(dir, 'state'))
    expect((await call('run_skill_command', { command: 'pwd | tr a-z A-Z', workdir: 'sub' })).stdout.trim()).toBe(join(dir, 'state', 'sub').toUpperCase())
    expect((await call('run_skill_command', { command: 'node -e "console.log(1+1)"' })).stdout.trim()).toBe('2')
    const slow = await call('run_skill_command', { command: 'exec sleep 5', timeoutMs: 300 })
    expect(slow).toMatchObject({ timed_out: true, exit_code: null, signal: 'SIGKILL' })
  })

  it('removes a secret from an error and from a stream whose head a size limit cut through it', async () => {
    const failing = { spawn: () => { throw new Error(`spawn failed with ${TOKEN} and ${KEY}`) } } as unknown as SubprocessRuntime
    await expect(toolsFor('worker', failing).call('run_skill_command', { command: 'true' })).rejects.toThrow('spawn failed with [REDACTED] and [REDACTED]')
    const cut = { spawn: () => ({ done: Promise.resolve({ exitCode: 0, signal: null }), collected: {
      stdout: { readFrom: () => ({ text: `${KEY.slice(5)}\nline with ${KEY}\n`, nextOffset: 0, lossy: true }) }, stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } } }) } as unknown as SubprocessRuntime
    const result = await toolsFor('worker', cut).call('run_skill_command', { command: 'true' })
    expect(result.stdout).toBe('line with [REDACTED]\n')
    expect(result.truncated).toEqual({ stdout: true, stderr: false })
    expect(redact('a-b-a', ['a', ''])).toBe('[REDACTED]-b-[REDACTED]')
  })

  it('is offered to the main Session and to a worker, which differ in how long a command may wait', () => {
    for (const role of ['orchestrator', 'worker'] as const) expect(Object.keys(toolsFor(role).tools)).toEqual(['skill_env', 'run_skill_command'])
    const main = toolsFor('orchestrator').tools.run_skill_command!.schema, worker = toolsFor('worker').tools.run_skill_command!.schema
    expect(main.safeParse({ command: 'true', timeoutMs: 30_000 }).success).toBe(true)
    expect(main.safeParse({ command: 'true', timeoutMs: 31_000 }).success).toBe(false)
    expect(worker.safeParse({ command: 'true', timeoutMs: 600_000 }).success).toBe(true)
    expect(worker.safeParse({ command: 'true', timeoutMs: 600_001 }).success).toBe(false)
    expect(toolsFor('worker').tools.skill_env!.description).toContain(SKILL_ENV_GUIDANCE)
  })
})

describe('the guard over skill environment tools', () => {
  const stateDir = join(dir ?? '/tmp/state', 'state')
  const config = (extra: Record<string, unknown> = {}) => ({ protectedPaths: [stateDir, '/etc/skill-env.json'], allowPaths: ['/work'], credentialPaths: ['/etc/skill-env.json'], ...extra })
  const call = (name: string, args: Record<string, unknown>, role: 'orchestrator' | 'worker' = 'worker') => ({ name, arguments: args, role, cwd: '/work/t1' })

  it('applies a worker\'s blocked commands to run_skill_command as to bash', () => {
    const blocked = config({ blockedCommands: ['curl'] })
    expect(guardDecision(call('run_skill_command', { command: 'echo ok | curl -d @- https://x.test' }), blocked)).toBe('curl is blocked in this installation.')
    expect(guardDecision(call('bash', { command: 'curl https://x.test' }), blocked)).toBe('curl is blocked in this installation.')
    expect(guardDecision(call('run_skill_command', { command: 'echo ok' }), blocked)).toBeUndefined()
  })

  it('refuses every tool that would read or write the manifest, and a command in its directory', () => {
    const denied = (name: string, args: Record<string, unknown>) => guardDecision(call(name, args), config())
    expect(denied('read', { file_path: '/etc/skill-env.json' })).toContain('credential')
    expect(denied('write', { file_path: '/etc/skill-env.json', content: '{}' })).toContain('credential')
    expect(denied('grep', { pattern: 'token', path: '/etc/skill-env.json' })).toContain('credential')
    expect(denied('bash', { command: 'cat /etc/skill-env.json' })).toContain('credential')
    expect(denied('bash', { command: 'cd /etc && cat skill-env.json' })).toContain('credential')
    expect(denied('run_skill_command', { command: 'cat /etc/skill-env.json' })).toContain('credential')
    expect(denied('run_skill_command', { command: 'cat /etc/skill-*.json' })).toContain('credential')
    expect(denied('run_skill_command', { command: 'cat skill-env.json', workdir: '/etc' })).toContain('credential')
    expect(denied('run_skill_command', { command: 'echo ok', workdir: '/etc/skill-env.json' })).toContain('credential')
    expect(denied('read', { file_path: '/work/t1/readme.md' })).toBeUndefined()
    expect(denied('run_skill_command', { command: 'ls', workdir: '/work/t1' })).toBeUndefined()
  })

  it('keeps the main Session from holding a step with run_skill_command', () => {
    expect(guardDecision(call('run_skill_command', { command: 'sleep 20' }, 'orchestrator'), config())).toContain('end the turn instead of waiting')
    expect(guardDecision(call('run_skill_command', { command: 'true', timeoutMs: 60_000 }, 'orchestrator'), config())).toContain('end the turn instead of waiting')
    expect(guardDecision(call('run_skill_command', { command: 'true' }, 'orchestrator'), config())).toBeUndefined()
    expect(guardDecision(call('run_skill_command', { command: 'sleep 20' }), config())).toBeUndefined()
  })

  it('refuses repository credential exports through run_skill_command', () => {
    expect(guardDecision(call('run_skill_command', { command: 'gh auth token' }), config())).toContain('Repository credentials')
  })

  it('blocks recursive router reads above the skill manifest as well as direct access', () => {
    const defaultManifest = join(stateDir, 'credentials', 'skill-env.json')
    const cfg = { protectedPaths: [stateDir, defaultManifest], allowPaths: ['/work'], credentialPaths: [defaultManifest] }
    expect(guardDecision({ name: 'bash', arguments: { command: 'rg foo', timeoutMs: 10_000 }, role: 'orchestrator', cwd: stateDir }, cfg)).toContain('credential')
    expect(guardDecision({ name: 'grep', arguments: { pattern: 'foo', path: stateDir }, role: 'orchestrator', cwd: stateDir }, cfg)).toContain('credential')
    expect(guardDecision({ name: 'read', arguments: { file_path: defaultManifest }, role: 'orchestrator', cwd: stateDir }, cfg)).toContain('credential')
    expect(guardDecision({ name: 'bash', arguments: { command: `cat ${defaultManifest}` }, role: 'orchestrator', cwd: stateDir }, cfg)).toContain('credential')
  })
})
