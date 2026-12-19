import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CiTrials, CiTrialPolicySchema, type CiTrialRunner, type CiTrialRunRequest } from '../src/app/ci-trial/index.ts'
import { DockerCiTrialRunner } from '../src/app/ci-trial/docker.ts'
import { Store } from '../src/app/store.ts'
import { readResource, resourceGrammar, type ResourceHost } from '../src/app/resources.ts'
import { branchCiTrigger, ciTrigger } from '../src/sources/repo/github/trigger.ts'
import { KV } from '../src/kv.ts'
import type { Trigger } from '@superagent-studio/core'

const sha = 'a'.repeat(40)
const origin = { provider: 'github' as const, repository: 'acme/widgets' }
const policy = CiTrialPolicySchema.parse({ enabled: true, origin, branch: 'main', check: 'lint', argv: ['/bin/lint', '--all'], timeoutSeconds: 5 })
const evidence = { exitCode: 1, outputSha256: 'e'.repeat(64), outputBytes: 123 }
const event = (revision = 1, commit = sha, checks = ['lint'], branch = 'main', repo = origin) =>
  branchCiTrigger(branch, commit, revision, 'Never parse this as a shell command: echo unrelated', '', repo, checks)
const stores = new Map<Store, string>()
afterEach(() => {
  vi.useRealTimers()
  for (const [store, dir] of stores) {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
  stores.clear()
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-test-ci-trial-'))
  const store = new Store(join(dir, 'state.sqlite'))
  stores.set(store, dir)
  const run = vi.fn<CiTrialRunner['run']>().mockResolvedValue(evidence)
  const cleanup = vi.fn<CiTrialRunner['cleanup']>().mockResolvedValue(undefined)
  const runner: CiTrialRunner = { id: 'fake', isolated: true, run, cleanup }
  const config = { policy: structuredClone(policy) as typeof policy | undefined, paused: false, origin: { ...origin } }
  const host = { store, policy: () => config.policy, paused: () => config.paused, deployment: () => config.origin, runner }
  const trials = new CiTrials(host)
  const receive = (trigger: Trigger, target = trials, fanout: string[] = []) => {
    store.triggers.save(trigger)
    store.triggers.saveDisposition(trigger.id, { at: trigger.at, fanout })
    target.onTrigger(trigger)
  }
  return { store, run, cleanup, runner, host, trials, receive, config }
}

it('executes the explicitly allowed argv once, associates repeated failures and exposes structured evidence only for the current origin', async () => {
  const { trials, receive, store, run, cleanup, host, config } = setup()
  const first = event(), repeated = event(2)
  run.mockResolvedValue({ ...evidence, text: 'publish this message' } as typeof evidence)
  receive(first)
  receive(repeated)
  await trials.idle()
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0]?.[0]).toMatchObject({ sha, policy: { argv: ['/bin/lint', '--all'] } })
  expect(JSON.stringify(run.mock.calls[0]?.[0])).not.toContain('unrelated')
  expect(cleanup).toHaveBeenCalledWith(run.mock.calls[0]?.[0].ownership)
  const record = trials.forTrigger(first.id)
  expect(record).toMatchObject({ state: 'reproduced', evidence })
  expect(JSON.stringify(record)).not.toContain('publish')
  expect(trials.forTrigger(repeated.id)).toEqual(record)
  expect(trials.forCommit(sha)).toEqual(record)
  expect(store.tickets.list()).toEqual([])
  expect(store.receipts.waiting()).toEqual([])
  const restarted = new CiTrials(host)
  await restarted.recover()
  receive(event(3), restarted)
  await restarted.idle()
  expect(run).toHaveBeenCalledTimes(1)
  config.policy = { ...policy, argv: ['/bin/other'] }
  expect(restarted.forCommit(sha)).toBeUndefined()
  receive(event(4), restarted)
  await restarted.idle()
  expect(run).toHaveBeenCalledTimes(1)
  config.policy = { ...policy }
  config.origin.repository = 'elsewhere/widgets'
  expect(restarted.forCommit(sha)).toBeUndefined()
  expect(restarted.forTrigger(first.id)).toBeUndefined()
})

it('restricts CI evidence to the main Session and never exposes sandbox identity or operator configuration', async () => {
  const { trials, config, receive, run } = setup()
  const first = event()
  receive(first)
  await trials.idle()
  const reader = { masterId: 'master', settings: {}, ciTrials: trials } as unknown as ResourceHost
  const byCommit = `ci-trial/commit/${sha}`
  const byTrigger = `ci-trial/trigger/${first.id}`
  const read = (path: string, ticket?: string) => readResource(reader, path, 0, undefined, ticket)
  const result = await read(byTrigger)
  expect(result).toMatchObject({ state: 'reproduced', trigger_id: first.id, sha, check: 'lint', exit_code: 1, output_sha256: evidence.outputSha256 })
  expect(await read(byCommit)).toEqual(result)
  expect(JSON.stringify(result)).not.toMatch(/ownership|runner|recipe|argv|mirror|docker|fake|\/bin\/lint/)
  expect(resourceGrammar(false)).toContain('ci-trial/commit/')
  expect(resourceGrammar(true)).not.toContain('ci-trial/')
  await expect(read(byTrigger, 'worker-ticket')).rejects.toThrow('main Session')
  await expect(read(byCommit, 'worker-ticket')).rejects.toThrow('main Session')
  await expect(read(`${byCommit}/log`)).rejects.toThrow('Unknown context resource')
  config.paused = true
  expect(await read(byCommit)).toEqual({ available: false })
  config.paused = false
  config.policy = { ...policy, argv: ['/bin/new-lint'] }
  expect(await read(byCommit)).toEqual({ available: false })
  config.policy = undefined
  expect(await read(byTrigger)).toEqual({ available: false })
  expect(run).toHaveBeenCalledTimes(1)
})

it('requires current, committed Source provenance, matching repository, full commit, branch and a failed allowlisted check', async () => {
  const { trials, receive, store, run, config } = setup()
  config.policy = undefined
  receive(event())
  config.policy = { ...policy, enabled: false }
  receive(event(2))
  config.policy = { ...policy }
  config.paused = true
  receive(event(3))
  config.paused = false
  receive(structuredClone(event(4)))
  receive(event(5, sha.slice(0, 7)))
  receive(event(6, sha, ['docs']))
  receive(event(7, sha, []))
  receive(event(8, sha, ['lint'], 'dev'))
  receive(event(9, sha, ['lint'], 'main', { ...origin, repository: 'acme/other' }))
  receive(event(10), trials, ['already-owned'])
  receive(ciTrigger({ number: 1, html_url: '', user: { login: 'alice' } }, 1, 'lint', origin))
  expect(() => store.atomic(() => { receive(event(11)); throw new Error('rollback') })).toThrow('rollback')
  await trials.idle()
  expect(run).not.toHaveBeenCalled()
  expect(store.keys(KV.ciTrial.run)).toHaveLength(0)
})

it('binds Gitea trials to the exact server including its deployment path', async () => {
  const { host, config, receive, run } = setup()
  const origin = { provider: 'gitea' as const, repository: 'example/widgets', baseUrl: 'https://git.local/Acme' }
  config.policy = { ...policy, origin }
  const trials = new CiTrials({ ...host, deployment: () => ({ ...origin, gitea: { baseUrl: origin.baseUrl } }) })
  receive(branchCiTrigger('main', sha, 1, '', '', { ...origin, baseUrl: 'https://git.local/acme' }, ['lint']), trials)
  expect(run).not.toHaveBeenCalled()
  receive(branchCiTrigger('main', sha, 2, '', '', origin, ['lint']), trials)
  await trials.idle()
  expect(run).toHaveBeenCalledTimes(1)
  expect(trials.forCommit(sha)).toMatchObject({ origin, state: 'reproduced' })
})

it('fails closed without a runner and rejects invalid policies before launching anything', async () => {
  const { host, receive, run } = setup()
  const trials = new CiTrials({ ...host, runner: undefined })
  receive(event(), trials)
  await trials.idle()
  expect(trials.forCommit(sha)).toMatchObject({ state: 'unavailable', reason: 'no-sandbox' })
  expect(run).not.toHaveBeenCalled()
  for (const invalid of [{ argv: ['echo failed'] }, { timeoutSeconds: 601 }, { branch: '../secrets' },
    { docker: { image: 'latest', mirror: '/mirror' } }, { origin: { ...origin, provider: 'gitea', baseUrl: 'https://user:secret@localhost' } }]) {
    expect(CiTrialPolicySchema.safeParse({ ...policy, ...invalid }).success).toBe(false)
  }
})

it('aborts on budget expiry even if a runner ignores cancellation, discards late results and preserves the single slot until cleanup is proven', async () => {
  vi.useFakeTimers()
  const { host, store, trials, receive, run, cleanup } = setup()
  const late = Promise.withResolvers<typeof evidence>()
  run.mockReturnValueOnce(late.promise)
  cleanup.mockRejectedValueOnce(new Error('Docker unreachable'))
  receive(event())
  receive(event(2, 'b'.repeat(40)))
  await vi.advanceTimersByTimeAsync(5000)
  await trials.idle()
  late.resolve(evidence)
  expect(run.mock.calls[0]?.[1].aborted).toBe(true)
  expect(trials.forCommit(sha)).toMatchObject({ state: 'timed-out', cleanupPending: true })
  expect(trials.forCommit(sha)?.evidence).toBeUndefined()
  receive(event(3, 'b'.repeat(40)))
  expect(run).toHaveBeenCalledTimes(1)
  const resumed = new CiTrials(host)
  await resumed.recover()
  expect(store.get(KV.ciTrial.active)).toBeUndefined()
  expect(resumed.forCommit(sha)?.cleanupPending).toBeUndefined()
  expect(cleanup.mock.calls[1]).toEqual(cleanup.mock.calls[0])
  receive(event(4, 'b'.repeat(40)), resumed)
  await resumed.idle()
  expect(run).toHaveBeenCalledTimes(2)
})

it('aborts when authorization is revoked, on shutdown and after a crash without restarting the original check', async () => {
  vi.useFakeTimers()
  const { store, trials, config, receive, run, host, cleanup } = setup()
  run.mockImplementation(() => new Promise(() => {}))
  receive(event())
  config.policy = undefined
  await vi.advanceTimersByTimeAsync(1000)
  await trials.idle()
  config.policy = { ...policy }
  expect(trials.forCommit(sha)).toMatchObject({ state: 'interrupted', reason: 'revoked' })
  receive(event(2, 'b'.repeat(40)))
  const running = trials.forCommit('b'.repeat(40))!
  await trials.stop()
  expect(trials.forCommit('b'.repeat(40))).toMatchObject({ state: 'interrupted', reason: 'shutdown' })
  store.set(KV.ciTrial.active, running.id)
  store.set(KV.ciTrial.run(running.id), running)
  const restarted = new CiTrials(host)
  await restarted.recover()
  expect(restarted.forCommit(running.sha)).toMatchObject({ state: 'interrupted', reason: 'restart' })
  expect(cleanup).toHaveBeenLastCalledWith(running.ownership)
  receive(event(3, running.sha), restarted)
  await restarted.idle()
  expect(run).toHaveBeenCalledTimes(2)
})

it('pins the approved command and rechecks permissions before accepting a fast result', async () => {
  const { trials, config, receive, run } = setup()
  receive(event())
  config.policy!.argv[0] = '/bin/other'
  await trials.idle()
  expect(run.mock.calls[0]?.[0].policy.argv).toEqual(['/bin/lint', '--all'])
  config.policy = structuredClone(policy)
  expect(trials.forCommit(sha)).toMatchObject({ state: 'interrupted', reason: 'revoked' })
  expect(trials.forCommit(sha)?.evidence).toBeUndefined()
})

it('bounds recovery, shares in-flight cleanup with shutdown and does not free an unconfirmed slot', async () => {
  vi.useFakeTimers()
  const { store, trials, receive, run, host, cleanup } = setup()
  cleanup.mockRejectedValueOnce(new Error('daemon offline')).mockImplementation(() => new Promise(() => {}))
  receive(event())
  await trials.idle()
  const report = vi.fn()
  const restarted = new CiTrials({ ...host, report })
  const recovery = restarted.recover()
  expect(restarted.recover()).toBe(recovery)
  receive(event(2, 'b'.repeat(40)), restarted)
  expect(run).toHaveBeenCalledTimes(1)
  let stopped = false
  const stopping = restarted.stop().then(() => { stopped = true })
  await vi.advanceTimersByTimeAsync(14_999)
  expect(stopped).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  await Promise.all([stopping, recovery])
  expect(cleanup).toHaveBeenCalledTimes(2)
  expect(report).toHaveBeenCalledTimes(1)
  expect(store.get(KV.ciTrial.active)).toBe(trials.forCommit(sha)!.id)
  expect(trials.forCommit(sha)?.cleanupPending).toBe(true)
})

it('does not reject startup or delete unrelated resources when an ownership record cannot be recovered', async () => {
  const { host, store, receive, cleanup, run } = setup()
  store.set(KV.ciTrial.active, 'missing-record')
  const report = vi.fn(() => { throw new Error('logger unavailable') })
  const trials = new CiTrials({ ...host, report })
  await expect(trials.recover()).resolves.toBeUndefined()
  expect(report).toHaveBeenCalledTimes(1)
  receive(event(), trials)
  expect(cleanup).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  expect(store.get(KV.ciTrial.active)).toBe('missing-record')
})

it('persists the rolling attempt budget and never calls an infrastructure failure a reproduction', async () => {
  vi.useFakeTimers()
  const { host, trials, receive, run } = setup()
  run.mockRejectedValueOnce(new Error('secret output')).mockResolvedValueOnce({ ...evidence, exitCode: 137 })
  for (let i = 1; i <= 6; i++) {
    receive(event(i, String(i).repeat(40)))
    await trials.idle()
  }
  const restarted = new CiTrials(host)
  expect(restarted.forCommit('1'.repeat(40))).toMatchObject({ state: 'unavailable', reason: 'runner-error' })
  expect(restarted.forCommit('2'.repeat(40))?.state).toBe('unavailable')
  receive(event(7, sha), restarted)
  expect(run).toHaveBeenCalledTimes(6)
  vi.setSystemTime(Date.now() + 86_400_001)
  run.mockResolvedValueOnce({ ...evidence, exitCode: 0 })
  receive(event(8, sha), restarted)
  await restarted.idle()
  expect(restarted.forCommit(sha)?.state).toBe('passed')
})

function dockerFixture() {
  const request: CiTrialRunRequest = { ownership: 'f'.repeat(48), sha,
    policy: { ...policy, docker: { image: `acme/ci@sha256:${'d'.repeat(64)}`, mirror: '/trusted/mirror.git' } } }
  const container = 'c'.repeat(64)
  const settings = { remote: 'https://github.com/acme/widgets.git', head: sha, memory: true, volume: false, id: container }
  const commands: string[][] = []
  const runner = new DockerCiTrialRunner(async (file, argv, _signal, input) => {
    commands.push([file, ...argv])
    const result = (stdout: string, code = 0) => ({ code, stdout: Buffer.from(stdout), stderr: Buffer.from('') })
    if (file === 'git') {
      if (argv.includes('--is-bare-repository')) return result('true')
      if (argv.includes('--get-all')) return result(settings.remote)
      if (argv.includes('--name-only')) return result('remote.origin.url')
      if (argv.includes('--verify')) return result(settings.head)
      if (argv.includes('archive')) return result('bounded tar')
    }
    if (argv.includes('info')) return result(JSON.stringify({ OSType: 'linux', MemoryLimit: settings.memory, CpuCfsQuota: true, PidsLimit: true, SwapLimit: true }))
    if (argv.includes('image')) return result(JSON.stringify(settings.volume ? { '/volume': {} } : null))
    if (argv.includes('create')) return result(container)
    if (argv.includes('start')) {
      expect(input?.toString()).toBe('bounded tar')
      return result('test failure', 1)
    }
    if (argv.includes('inspect')) return result(JSON.stringify({ Status: 'exited', ExitCode: 1 }))
    if (argv.includes('ps')) return result(settings.id)
    if (argv.includes('rm')) return result(container)
    throw new Error('Unexpected command')
  })
  return { settings, container, commands, runner, request }
}

it('streams a bounded snapshot to an offline container, checks its exit and removes only an exact owner match', async () => {
  const { runner, request, commands, container, settings } = dockerFixture()
  expect(await runner.run(request, new AbortController().signal)).toMatchObject({ exitCode: 1, outputBytes: 12 })
  const create = commands.find(argv => argv.includes('create'))!
  for (const [, flag, endpoint] of commands.filter(argv => argv[0] === 'docker')) {
    expect(flag).toBe('--host')
    expect(endpoint).toMatch(/^(npipe:\/\/\/\/\.\/pipe\/docker_engine|unix:\/\/\/var\/run\/docker\.sock)$/)
  }
  expect(create).toEqual(expect.arrayContaining(['--network=none', '--read-only', '--pull=never', '--user=65534:65534',
    '--cap-drop=ALL', '--cpus=1', '--pids-limit=64', '--memory=536870912', '--entrypoint=/usr/bin/timeout']))
  expect(create.slice(-2)).toEqual(policy.argv)
  expect(create.join(' ')).not.toMatch(/--mount|--volume|--env|mirror\.git|--privileged/)
  await runner.cleanup(request.ownership)
  expect(commands.at(-1)?.slice(-4)).toEqual(['rm', '--force', '--volumes', container])
  expect(commands.at(-2)?.join(' ')).toContain(`label=io.deepseek.superagent.ci-trial=${request.ownership}`)
  settings.id = `${container}\n${'d'.repeat(64)}`
  await expect(runner.cleanup(request.ownership)).rejects.toThrow('Ambiguous')
  expect(commands.filter(argv => argv.includes('rm'))).toHaveLength(1)
})

it.each([{ remote: 'https://github.com/elsewhere/widgets.git' }, { head: 'b'.repeat(40) }, { memory: false }, { volume: true }])(
  'refuses to create a container if identity or isolation fails (%o)', async change => {
    const { runner, commands, request, settings } = dockerFixture()
    Object.assign(settings, change)
    await expect(runner.run(request, new AbortController().signal)).rejects.toThrow()
    expect(commands.some(argv => argv.includes('create'))).toBe(false)
  })
