/** Local Linux containers only. The host exports a bounded archive and never checks out repository files. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { normalizeForgeBaseUrl } from '../../sources/repo/provider.ts'
import type { CiTrialRunner, CiTrialRunRequest, CiTrialEvidence } from './contracts.ts'
import type { CiTrialPolicy } from './policy.ts'

const localEngine = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock'
const ownerLabel = 'io.deepseek.superagent.ci-trial'
const LIMIT = 1 << 20
const memory = 512 * 1024 * 1024
const dockerArgs = ['--host', localEngine]
const sandbox = (ownership: string) => {
  if (!/^[a-f0-9]{48}$/.test(ownership)) throw new Error('Unknown sandbox owner')
  return `dsh-trial-${ownership}`
}

interface CommandResult { code: number; stdout: Buffer; stderr: Buffer }
type Command = (file: 'git' | 'docker', args: string[], signal: AbortSignal, input?: Buffer, max?: number) => Promise<CommandResult>

/** Fixed executables, argv and a small host environment. Nothing is forwarded to the sandbox as environment. */
const command: Command = (file, args, signal, input, max = LIMIT) => new Promise((resolve, reject) => {
  signal.throwIfAborted()
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_ATTR_NOSYSTEM: '1' }
  const child = execFile(file, args, { signal, env, windowsHide: true, shell: false, encoding: 'buffer', maxBuffer: max,
    killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
    if (error && typeof error.code !== 'number') return reject(new Error('Sandbox command unavailable'))
    resolve({ code: error ? Number(error.code) : 0, stdout, stderr })
  })
  child.stdin?.on('error', () => reject(new Error('Sandbox input interrupted')))
  child.stdin?.end(input)
})

function success(result: CommandResult): Buffer {
  if (result.code !== 0) throw new Error('Sandbox prerequisite failed')
  return result.stdout
}

/** A pre-synced, deployment-owned bare mirror. No fetch, filters, working tree, Git credentials or repository hooks. */
async function snapshot(exec: Command, policy: CiTrialPolicy, sha: string, signal: AbortSignal): Promise<Buffer> {
  const { mirror } = policy.docker!
  if (!isAbsolute(mirror) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error('Unpinned CI snapshot')
  const git = async (args: string[], max?: number) => success(await exec('git', [`--git-dir=${mirror}`, ...args], signal, undefined, max))
  const read = async (...args: string[]) => (await git(args)).toString('utf8').trim()
  if (await read('rev-parse', '--is-bare-repository') !== 'true') throw new Error('Expected a bare mirror')
  const base = policy.origin.provider === 'github' ? 'https://github.com' : normalizeForgeBaseUrl(policy.origin.baseUrl ?? '')
  const remote = await read('config', '--local', '--no-includes', '--get-all', 'remote.origin.url')
  if (remote !== `${base}/${policy.origin.repository}.git`) throw new Error('Origin mismatch')
  const config = await read('config', '--local', '--no-includes', '--name-only', '--list')
  if (/^(?:include(?:if)?\.|filter\.|tar\.|core\.(?:fsmonitor|hookspath)|extensions\.partialclone)/im.test(config)) throw new Error('Unsafe mirror config')
  const head = await read('rev-parse', '--verify', `refs/heads/${policy.branch}^{commit}`)
  if (head !== sha) throw new Error('CI commit is no longer at the head of the allowed branch')
  return git(['archive', '--format=tar', sha], 32 * LIMIT)
}

/** Inside PID 1 the deadline remains active even if the controller or Docker CLI dies. Arguments are never interpolated. */
const script = 'cd /workspace && /bin/tar --no-same-owner --no-same-permissions -xf - || exit 125\nexec "$@"'

/** Replays the approved CI command in a disposable container using a verified branch snapshot. */
export class DockerCiTrialRunner implements CiTrialRunner {
  readonly id = 'docker-v1'
  readonly isolated = true
  private preparing?: string
  private creating?: Promise<CommandResult>
  constructor(private readonly exec: Command = command) {}

  async run(request: CiTrialRunRequest, signal: AbortSignal): Promise<CiTrialEvidence> {
    const { policy, sha, ownership } = request
    if (!policy.docker) throw new Error('Missing sandbox settings')
    const name = sandbox(ownership)
    this.preparing = ownership
    const archive = await snapshot(this.exec, policy, sha, signal)
    const docker = (args: string[], input?: Buffer) => this.exec('docker', [...dockerArgs, ...args], signal, input)
    const info = JSON.parse(success(await docker(['info', '--format', '{{json .}}'])).toString())
    if (info.OSType !== 'linux' || !info.MemoryLimit || !info.CpuCfsQuota || !info.PidsLimit || !info.SwapLimit) {
      throw new Error('Cannot enforce container limits')
    }
    const volumes = JSON.parse(success(await docker(['image', 'inspect', '--format', '{{json .Config.Volumes}}', policy.docker.image])).toString())
    if (volumes && Object.keys(volumes).length) throw new Error('Image must not declare writable volumes')
    signal.throwIfAborted()
    // Teardown awaits this operation, including when the controller aborts during creation.
    this.preparing = undefined
    this.creating = this.exec('docker', [...dockerArgs, 'create', '--pull=never', '--name', name,
      '--label', `${ownerLabel}=${ownership}`, '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user=65534:65534', '--log-driver=none', '--pids-limit=64', '--cpus=1', `--memory=${memory}`, `--memory-swap=${memory}`,
      '--tmpfs', '/workspace:rw,nosuid,nodev,size=256m,uid=65534,gid=65534,mode=0700',
      '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m', '--interactive', '--entrypoint=/usr/bin/timeout',
      policy.docker.image, '--kill-after=2', String(policy.timeoutSeconds), '/bin/sh', '-c', script, 'ci-check', ...policy.argv], AbortSignal.timeout(8000))
    const container = success(await this.creating).toString().trim()
    if (!/^[a-f0-9]{64}$/.test(container)) throw new Error('Invalid sandbox identity')
    signal.throwIfAborted()
    const { code, stdout, stderr } = await docker(['start', '--attach', '--interactive', container], archive)
    signal.throwIfAborted()
    const status = JSON.parse(success(await docker(['inspect', '--format', '{{json .State}}', container])).toString())
    if (status.Status !== 'exited' || status.Error || status.OOMKilled || status.ExitCode !== code || code >= 124) {
      throw new Error('No confirmed check exit')
    }
    const outputBytes = stdout.length + stderr.length
    if (outputBytes > LIMIT) throw new Error('Check output exceeded budget')
    const outputSha256 = createHash('sha256').update(String(stdout.length)).update('\0').update(stdout).update(stderr).digest('hex')
    return { exitCode: code, outputBytes, outputSha256 }
  }

  async cleanup(ownership: string): Promise<void> {
    const name = sandbox(ownership)
    // No create request left this process. Recovery after a crash cannot make this assumption.
    if (this.preparing === ownership) { this.preparing = undefined; return }
    await this.creating?.catch(() => {})
    this.creating = undefined
    const signal = AbortSignal.timeout(6000)
    const docker = async (...args: string[]) => success(await this.exec('docker', [...dockerArgs, ...args], signal)).toString().trim()
    const id = await docker('ps', '--all', '--quiet', '--no-trunc', '--filter', `name=^/${name}$`, '--filter', `label=${ownerLabel}=${ownership}`)
    if (!id) return
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Ambiguous sandbox identity')
    // Remove the matched immutable ID, never a name which could have been reassigned between calls.
    await docker('rm', '--force', '--volumes', id)
  }
}
