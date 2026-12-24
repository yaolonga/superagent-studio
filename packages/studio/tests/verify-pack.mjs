import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

function fail(message, details = '') {
  throw new Error(details ? message + '\n' + details : message)
}

function run(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
    ...options,
  })
  if (result.error) fail('Failed to run ' + command + ': ' + result.error.message)
  if (result.status !== 0) {
    fail(
      command + ' exited with status ' + String(result.status),
      [result.stdout, result.stderr].filter(Boolean).join('\n'),
    )
  }
  return result
}

function referencedWebAssets(source) {
  return [...source.matchAll(/[\"'`](?:\.\/|\/)?assets\/([A-Za-z0-9._-]+\.(?:js|css))/g)]
    .map((match) => match[1])
}

function verifyWebAssets(installedRoot) {
  const webRoot = join(installedRoot, 'dist', 'web')
  let html
  try {
    html = readFileSync(join(webRoot, 'index.html'), 'utf8')
  } catch (error) {
    fail('Installed Studio package is missing dist/web/index.html.', String(error))
  }

  const pending = referencedWebAssets(html)
  if (pending.length === 0) fail('Installed Studio web entry does not reference any local JavaScript or CSS assets.')

  const assetsRoot = join(webRoot, 'assets')
  const seen = new Set()
  let checkedScripts = 0
  while (pending.length > 0) {
    const name = pending.pop()
    if (!name || seen.has(name)) continue
    seen.add(name)
    const path = join(assetsRoot, name)
    let source
    try {
      source = readFileSync(path, 'utf8')
    } catch (error) {
      fail('Installed Studio web asset is missing: ' + name, String(error))
    }
    if (name.endsWith('.js')) {
      checkedScripts++
      pending.push(...referencedWebAssets(source))
    }
  }
  if (checkedScripts === 0) fail('Installed Studio web entry does not reference a JavaScript bundle.')
}

function main() {
  const [tarballArgument, expectedVersion, agentHostTarballArgument] = process.argv.slice(2)
  if (!tarballArgument || !expectedVersion) {
    fail('Usage: node tests/verify-pack.mjs <superagent-studio.tgz> <expected-version> [agent-host.tgz]')
  }

  const tarball = resolve(tarballArgument)
  const work = mkdtempSync(join(tmpdir(), 'studio-manager-pack-'))
  const consumer = join(work, 'consumer')
  const home = join(work, 'home')
  mkdirSync(consumer, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(consumer, 'package.json'), '{"private":true,"type":"module"}\n')

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NPM_CONFIG_CACHE: join(work, 'npm-cache'),
    NPM_CONFIG_USERCONFIG: join(home, '.npmrc'),
    SUPERAGENT_STUDIO_HOME: join(work, 'runtime'),
  }
  delete env.NPM_TOKEN
  delete env.NODE_AUTH_TOKEN
  delete env.GH_TOKEN

  try {
    const npmArgs = [
      'install',
      '--prefix',
      consumer,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--no-package-lock',
    ]
    if (agentHostTarballArgument) npmArgs.push(resolve(agentHostTarballArgument))
    npmArgs.push(tarball)
    const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    run(npmCommand, npmArgs, { cwd: consumer, env, shell: process.platform === 'win32' })

    const packageRoot = join(consumer, 'node_modules', '@superagent-studio', 'studio')
    const installedRoot = realpathSync(packageRoot)
    const consumerRoot = realpathSync(consumer)
    const installedRelative = relative(consumerRoot, installedRoot)
    if (isAbsolute(installedRelative) || installedRelative === '..' || installedRelative.startsWith('..' + sep)) {
      fail('Installed Studio package resolved outside the isolated consumer directory.')
    }

    const packageJsonPath = join(installedRoot, 'package.json')
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
    if (pkg.name !== '@superagent-studio/studio' || pkg.version !== expectedVersion) {
      fail('Installed package identity/version mismatch: ' + pkg.name + '@' + pkg.version)
    }
    verifyWebAssets(installedRoot)
    const cliRelative = pkg.bin?.['superagent-studio']
    if (typeof cliRelative !== 'string') fail('Installed package does not declare the superagent-studio CLI.')
    const cliPath = resolve(installedRoot, cliRelative)
    const cliFromPackage = relative(installedRoot, cliPath)
    if (isAbsolute(cliFromPackage) || cliFromPackage === '..' || cliFromPackage.startsWith('..' + sep)) {
      fail('Declared CLI entry resolves outside the installed package.')
    }

    const agentHostCli = createRequire(join(installedRoot, 'package.json'))
      .resolve('@superagent-studio/agent-host/cli')
    const agentHostRoot = realpathSync(dirname(dirname(agentHostCli)))
    const agentHostRelative = relative(consumerRoot, agentHostRoot)
    if (isAbsolute(agentHostRelative) || agentHostRelative === '..' || agentHostRelative.startsWith(`..${sep}`)) {
      fail('Installed AgentHost CLI resolved outside the isolated consumer directory.')
    }
    const capabilities = run(process.execPath, [agentHostCli, 'model-test', '--capabilities'], { cwd: consumer, env })
    let agentHostReply
    try {
      agentHostReply = JSON.parse(capabilities.stdout)
    } catch {
      fail('Installed AgentHost CLI returned invalid model-test capabilities.', capabilities.stdout)
    }
    if (agentHostReply.version !== 1 || !Array.isArray(agentHostReply.providers) || agentHostReply.providers.length === 0) {
      fail('Installed AgentHost CLI returned an invalid model-test capability list.')
    }

    const manifestPath = join(installedRoot, 'runtime', 'dsh-superagent.manifest.json')
    const runtimeArchivePath = join(installedRoot, 'runtime', 'dsh-superagent.tar.gz')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (manifest.studioVersion !== pkg.version) {
      fail('Bundled runtime targets Studio ' + manifest.studioVersion + ', expected ' + pkg.version)
    }
    if (statSync(runtimeArchivePath).size === 0) fail('Bundled SuperAgent runtime archive is empty.')

    writeFileSync(
      join(consumer, 'package.json'),
      JSON.stringify(
        {
          private: true,
          type: 'module',
          scripts: {
            'pack-smoke-help': 'superagent-studio --help',
            'pack-smoke-version': 'superagent-studio --version',
          },
        },
        null,
        2,
      ) + '\n',
    )
    const npmRunOptions = { cwd: consumer, env, shell: process.platform === 'win32' }
    const help = run(npmCommand, ['--prefix', consumer, 'run', '--silent', 'pack-smoke-help'], npmRunOptions)
    if (!help.stdout.includes('superagent-studio') || !help.stdout.includes('--help')) {
      fail('Installed CLI did not print its expected help output.', help.stdout + help.stderr)
    }

    const version = run(npmCommand, ['--prefix', consumer, 'run', '--silent', 'pack-smoke-version'], npmRunOptions)
    if (version.stdout.trim() !== expectedVersion) {
      fail('Installed CLI reported an unexpected version: ' + version.stdout.trim())
    }

    console.log('Installed Studio package, CLI, and bundled runtime verified from ' + tarball)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

main()
