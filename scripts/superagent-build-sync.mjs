import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const syncHelper = join(repo, 'scripts', 'sync-superagent-lib.py')
const source = join(repo, 'packages', 'superagent', 'lib')

function fail(message) {
  console.error('superagent:build:sync: ' + message)
  process.exit(1)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repo, stdio: 'inherit', ...options })
  if (result.error) fail(result.error.message)
  if (result.status !== 0) process.exit(result.status ?? 1)
}

function output(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repo, encoding: 'utf8', windowsHide: true, ...options })
  if (result.error || result.status !== 0) fail(result.error?.message ?? result.stderr?.trim() ?? (command + ' failed'))
  return Buffer.isBuffer(result.stdout) ? result.stdout : result.stdout.trim()
}

function parseArgs(args) {
  const options = {}
  for (let index = 0; index < args.length; index++) {
    const key = args[index]
    if (key === '--help' || key === '-h') {
      console.log('Usage: pnpm superagent:build:sync [--root <runtime-root>] [--distro <wsl-distro>]')
      console.log('SUPERAGENT_STUDIO_HOME can set the runtime root; Windows uses the Studio WSL distro.')
      process.exit(0)
    }
    if (key !== '--root' && key !== '--distro') fail('unknown option: ' + key)
    const value = args[++index]
    if (!value) fail('missing value for ' + key)
    options[key.slice(2)] = value
  }
  return options
}

function linuxTarget(options) {
  const configured = options.root ?? process.env.SUPERAGENT_STUDIO_HOME
  const expanded = configured?.startsWith('~/') ? join(homedir(), configured.slice(2)) : configured
  const root = resolve(expanded ?? join(homedir(), '.superagent-studio'))
  return { command: 'python3', args: [syncHelper, '--root', root, '--source', source] }
}

function windowsTarget(options) {
  const listed = output('wsl.exe', ['-l', '-q'], { encoding: 'buffer' })
  const distros = listed.toString('utf16le').replaceAll('\0', '').split(/\r?\n/).map(value => value.trim()).filter(Boolean)
  const requested = options.distro ?? process.env.SUPERAGENT_MANAGER_WSL_DISTRO
  const distro = requested ? distros.find(name => name === requested) : distros[0]
  if (!distro) fail(requested ? 'WSL distro not found: ' + requested : 'No WSL distro is available')

  const home = output('wsl.exe', ['-d', distro, '--', 'sh', '-c', 'printf %s "$HOME"'])
  const configured = options.root ?? process.env.SUPERAGENT_STUDIO_HOME
  const discovered = configured ? '' : output('wsl.exe', [
    '-d', distro, '--', 'sh', '-c', 'for p in /home/*/.superagent-studio /root/.superagent-studio; do [ -d "$p" ] && { printf %s "$p"; exit 0; }; done; exit 0',
  ])
  const expanded = configured?.startsWith('~/') ? home + configured.slice(1) : configured
  const root = expanded ?? (discovered || (home + '/.superagent-studio'))
  const helperPath = output('wsl.exe', ['-d', distro, '--', 'wslpath', '-a', '-u', syncHelper])
  const sourcePath = output('wsl.exe', ['-d', distro, '--', 'wslpath', '-a', '-u', source])
  return { command: 'wsl.exe', args: ['-d', distro, '--', 'python3', helperPath, '--root', root, '--source', sourcePath] }
}

const options = parseArgs(process.argv.slice(2))
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'

console.log('[1/2] Building SuperAgent on this machine')
run(pnpm, ['--filter', 'dsh-superagent', 'build'], { shell: process.platform === 'win32' })

console.log('[2/2] Syncing lib into the stopped Studio runtime')
const target = process.platform === 'win32' ? windowsTarget(options) : linuxTarget(options)
run(target.command, target.args)
console.log('SuperAgent lib synced. Restart the Profile manually to load it.')
