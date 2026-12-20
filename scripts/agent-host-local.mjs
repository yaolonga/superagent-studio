import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const entry = join(repo, 'packages', 'agent-host', 'lib', 'cli.js')
const action = process.argv[2]
const userArgs = process.argv.slice(3)
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repo, stdio: 'inherit', ...options })
  if (result.error) {
    console.error(result.error.message)
    process.exit(1)
  }
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (action !== 'start' && action !== 'build-start') {
  console.error('Usage: agent-host:build:start | agent-host:start [-- --config <file>]')
  process.exit(2)
}

if (action === 'build-start') {
  console.log('[1/2] Building Contracts and AgentHost for this machine')
  run(pnpm, ['agent-host:build'], { shell: process.platform === 'win32' })
}

const command = action === 'build-start' ? 'restart' : 'start'
const args = [entry, command, ...userArgs]
if (!userArgs.includes('-d') && !userArgs.includes('--detach')) args.push('--detach')
console.log(action === 'build-start' ? '[2/2] Starting AgentHost in the background' : '[1/1] Starting AgentHost in the background')
run(process.execPath, args)
