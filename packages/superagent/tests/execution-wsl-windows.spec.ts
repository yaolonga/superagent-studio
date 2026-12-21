/** Opt-in end-to-end verification from a WSL controller to a Windows AgentHost. */
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { ticketStage } from '@superagent-studio/core'
import { RemoteExecutionGateway } from '@superagent-studio/agent-host/remote/gateway'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import { feishu, startRuntime } from './fixtures/host.ts'

const windowsNode = process.env.DSH_TEST_WINDOWS_NODE
const wslAddress = process.env.DSH_TEST_WSL_ADDRESS
const realCodex = process.env.DSH_TEST_WINDOWS_CODEX
const reasoningEffort = process.env.DSH_TEST_WINDOWS_CODEX_REASONING_EFFORT
const endpointNodeId = 'windows-isolated-smoke'
const wslPath = (value: string) => execFileSync('wslpath', ['-u', value], { encoding: 'utf8' }).trim()
const windowsPath = (value: string) => execFileSync('wslpath', ['-w', value], { encoding: 'utf8' }).trim()

async function ephemeralPort(): Promise<number> {
  const socket = createServer().listen(0, '0.0.0.0')
  await once(socket, 'listening')
  const address = socket.address()
  if (!address || typeof address === 'string') throw new Error('Missing TCP listener address')
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()))
  return address.port
}

it.skipIf(!windowsNode || !wslAddress)('runs a routed Ticket on a real Windows AgentHost', async () => {
  const windowsTmp = execFileSync(windowsNode!, ['-p', 'require("node:os").tmpdir()'], { encoding: 'utf8' }).trim()
  const directory = mkdtempSync(join(wslPath(windowsTmp), 'dsh-wsl-windows-'))
  const win = windowsPath(directory)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, stdio: 'ignore' })
  const port = await ephemeralPort()
  const token = randomUUID()
  const gitDir = join(directory, 'origin.git')
  const seed = join(directory, 'seed')
  const marker = join(directory, 'worked.json')
  const heartbeat = join(directory, 'descendant-heartbeat')
  let host: Awaited<ReturnType<typeof startRuntime>> | undefined
  let child: ReturnType<typeof spawn> | undefined
  let logs = ''

  try {
    git('init', '--bare', '-b', 'main', gitDir)
    git('clone', gitDir, seed)
    const expectedText = `DSH acceptance marker ${randomUUID()}`
    writeFileSync(join(seed, 'README.md'), `${expectedText}\n`)
    git('-C', seed, 'add', 'README.md')
    git('-C', seed, '-c', 'user.name=DSH test', '-c', 'user.email=dsh-test@example.invalid', 'commit', '-m', 'seed')
    git('-C', seed, 'push', 'origin', 'main')

    host = await startRuntime(store => {
      const settings = store.settings()
      store.saveSettings(SettingsSchema.parse({ ...settings,
        sources: { ...settings.sources, github: { ...settings.sources.github, config: { ...settings.sources.github?.config, baseBranch: 'main' } } },
        executor: { ...settings.executor, routing: hostedRouting('codex', endpointNodeId), prepare: 'local-prepare-must-not-run',
          ...(realCodex ? { codex: { sandbox: 'read-only', reasoningEffort }, turnTimeoutMinutes: 1 } : {}),
          remoteServer: { enabled: true, mode: 'server', host: '0.0.0.0', port, nodeCredentials: [{ nodeId: endpointNodeId, token }] } },
      }))
    }, { profileId: 'wsl-acceptance' })

    const cli = fileURLToPath(new URL('@superagent-studio/agent-host/remote/cli', import.meta.url))
    writeFileSync(join(directory, 'host.mjs'), `
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
const [entry, config, codex, origin] = process.argv.slice(2)
process.env.DSH_SUPERAGENT_CODEX_BIN = codex
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = 'NUL'
process.env.GIT_CONFIG_COUNT = '1'
process.env.GIT_CONFIG_KEY_0 = 'url.' + origin.replaceAll('\\\\', '/') + '.insteadOf'
process.env.GIT_CONFIG_VALUE_0 = 'https://github.com/acme/widgets.git'
const { win32 } = await import('node:path')
const isolated = JSON.parse(readFileSync(config, 'utf8'))
process.env.DSH_SUPERAGENT_CODEX_HOME = win32.join(isolated.stateDir, 'codex-home')
process.env.DSH_SUPERAGENT_CLAUDE_HOME = win32.join(isolated.stateDir, 'claude-home')
process.env.DSH_SUPERAGENT_CLAUDE_BIN = win32.join(isolated.stateDir, 'claude-probe-disabled.cmd')
const { startRemoteAgentHost } = await import(pathToFileURL(entry))
const daemon = await startRemoteAgentHost(isolated)
process.stdin.resume()
process.stdin.on('end', async () => { await daemon.stop(); process.exit(0) })
`)
    writeFileSync(join(directory, 'config.json'), JSON.stringify({ nodeId: endpointNodeId, stateDir: win32.join(win, 'state'),
      servers: [{ url: `ws://${wslAddress}:${port}/ws/nodes`, token }], reconnectDelaysMs: [100, 250] }))
    const nodeExe = execFileSync(windowsNode!, ['-p', 'process.execPath'], { encoding: 'utf8' }).trim()
    writeFileSync(join(directory, 'dsh-test-codex.cmd'), `@echo off\r\n"${nodeExe}" "${win32.join(win, 'fake-codex.mjs')}" %*\r\n`)
    writeFileSync(join(directory, 'fake-codex.mjs'), `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
if (process.argv.includes('--version')) { console.log('codex-cli 0.0.0-test'); process.exit(0) }
const prompt = readFileSync(0, 'utf8')
const heartbeat = ${JSON.stringify(win32.join(win, 'descendant-heartbeat'))}
if (process.argv[2] === 'sentinel') { setInterval(() => appendFileSync(heartbeat, '.'), 100); }
else {
  const child = spawn(process.execPath, [process.argv[1], 'sentinel'], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  writeFileSync(${JSON.stringify(win32.join(win, 'worked.json'))}, JSON.stringify({ cwd: process.cwd(), prompt, pid: child.pid, repoFile: readFileSync('README.md', 'utf8') }))
  for (const event of [{ type: 'thread.started', thread_id: '11111111-2222-4333-8444-555555555555' }, { type: 'turn.started' }]) console.log(JSON.stringify(event))
  setInterval(() => {}, 1000)
}
`)
    child = spawn(windowsNode!, ['--experimental-transform-types', windowsPath(join(directory, 'host.mjs')), windowsPath(cli),
      windowsPath(join(directory, 'config.json')), realCodex ?? windowsPath(join(directory, 'dsh-test-codex.cmd')), windowsPath(gitDir)], { stdio: 'pipe' })
    child.stderr?.on('data', data => { logs += data.toString() })
    await vi.waitFor(() => expect(host!.runtime.remoteRegistry.getNode(endpointNodeId)).toMatchObject({ status: 'online', platform: 'win32' }), { timeout: 15_000 })
    const { ticket } = await host.acceptedTicket(feishu('920', '请使用本机只读 Shell 读取 README.md，只输出它的第一行。无需写入文件、发消息或调用 MCP 工具。'))
    const gateway = new RemoteExecutionGateway(host.runtime.remoteRegistry, endpointNodeId)
    const getAttempt = () => host!.runtime.store.execution.listAttemptsForTicket(ticket.id)[0]
    await vi.waitFor(() => expect(getAttempt()?.scope).toMatchObject({ profileId: 'wsl-acceptance', nodeId: endpointNodeId }), { timeout: 10_000 })
    const attempt = getAttempt()!
    expect(attempt.startSpec?.tools.toolNames).toContain('orchestrator_report')
    expect(attempt.startSpec?.tools.toolNames).not.toContain('run_skill_command')
    expect(attempt.startSpec?.tools.toolNames).not.toContain('skill_env')
    expect(host.subprocess.spawn).not.toHaveBeenCalledWith(expect.objectContaining({ argv: expect.arrayContaining(['local-prepare-must-not-run']) }))
    if (realCodex) {
      await vi.waitFor(async () => {
        const page = await gateway.readEvents(attempt, 0, 100)
        const terminal = page.events.find(e => e.payload.kind === 'attempt.terminal' || e.payload.kind === 'turn.ended')
        expect(terminal?.payload).toMatchObject({ kind: 'turn.ended', status: 'completed' })
        expect(page.events).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ kind: 'progress', text: expect.stringContaining(expectedText) }) }))
      }, { timeout: 75_000, interval: 1000 })
      await vi.waitFor(() => expect(host!.runtime.store.tickets.get(ticket.id)?.assignments.at(-1)?.report).toMatchObject({ state: 'waiting' }), { timeout: 15_000 })
      return
    }
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 25_000 })
    const executed = JSON.parse(readFileSync(marker, 'utf8')) as { cwd: string; prompt: string; pid: number; repoFile: string }
    expect(executed.cwd.toLowerCase()).toContain(win32.join(win, 'state', 'work-by-owner').toLowerCase())
    expect(executed.repoFile).toBe(`${expectedText}\n`)
    expect(executed.prompt).toContain('Use your native shell and tools inside the current execution-node worktree')
    expect(executed.prompt).not.toContain(ticket.execution?.directory ?? 'no-control-directory')
    await vi.waitFor(() => expect(existsSync(heartbeat)).toBe(true), { timeout: 7000 })
    const expectWorkspace = async () => {
      const view = await host!.api('GET', 'workspaces')
      expect(view.status).toBe(200)
      expect(view.body.items).toContainEqual(expect.objectContaining({ ticketId: ticket.id, nodeId: endpointNodeId, directory: executed.cwd }))
    }
    await vi.waitFor(expectWorkspace, { timeout: 5000 })

    expect((await host.api('POST', `tickets/${ticket.id}/stop`)).status).toBe(200)
    await vi.waitFor(() => expect(host!.runtime.store.execution.getAttempt(attempt.attemptId)?.observation)
      .toMatchObject({ state: 'terminal', ownedWork: 'confirmed-stopped' }), { timeout: 18_000 })
    await expect(gateway.inspect(attempt)).resolves.toMatchObject({ state: 'terminal', ownedWork: 'confirmed-stopped' })
    await expectWorkspace()
    const stopped = host.runtime.store.tickets.get(ticket.id)!
    expect(ticketStage(stopped)).toEqual({ stage: 'ended' })
    expect(stopped.ended?.outcome).toBe('stopped')
    const finalHeartbeat = readFileSync(heartbeat, 'utf8')
    await new Promise(resolve => setTimeout(resolve, 450))
    expect(readFileSync(heartbeat, 'utf8')).toBe(finalHeartbeat)
  } catch (error) {
    const runs = host?.relays(host.runtime.masterId).filter(row => row.kind !== 'candidate')
    throw new Error(`${String(error)}\nWindows AgentHost stderr:\n${logs}\nController notifications:\n${JSON.stringify(runs)}`, { cause: error })
  } finally {
    if (child && child.exitCode === null) {
      const closed = once(child, 'close')
      child.stdin?.end()
      const deadline = setTimeout(() => child?.kill(), 6000)
      await closed.finally(() => clearTimeout(deadline))
    }
    await host?.stop()
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}, 115_000)
