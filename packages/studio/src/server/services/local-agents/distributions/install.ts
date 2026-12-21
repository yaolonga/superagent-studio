import { randomBytes } from 'node:crypto'
import { posix } from 'node:path'
import { createNpmCliRuntime } from '../shared/npm-cli-runtime.js'
import type { LocalAgentRuntimeDeps } from '../types.js'
import { installBinary } from './binary.js'
import { checkCliProgram, type CliDefinition } from './cli.js'
import { assertSafeManagedPath, verifyProgram } from './discovery.js'

async function stageNpm(deps: LocalAgentRuntimeDeps, definition: CliDefinition, staging: string) {
  const { id, name, npm, command, companion } = definition
  if (!npm) throw new Error('当前智能体没有登记 npm 包')
  const cli = createNpmCliRuntime(deps, {
    id,
    displayName: name,
    npmPackage: npm,
    binName: command,
    managedRoot: staging,
  })
  if (definition.minNode) {
    const [requiredMajor, requiredMinor] = definition.minNode
    const result = await deps.run(posix.join(deps.paths.node, 'bin/node'), ['--version'], 5000)
    const [major, minor] = result.stdout.trim().replace(/^v/, '').split('.').map(Number)
    if (!result.ok || !(major > requiredMajor || (major === requiredMajor && minor >= requiredMinor))) {
      throw new Error(`${name} 需要 Node.js ${requiredMajor}.${requiredMinor} 或更高版本，请先在「环境与更新」升级内置运行时`)
    }
  }
  await cli.installInto(staging, companion ? [`${companion.npm}@latest`] : [])
  const info = deps.readJson<{ name: string; version: string }>(
    posix.join(staging, 'lib/node_modules', npm, 'package.json'),
  )
  if (
    info?.name !== npm ||
    typeof info.version !== 'string' ||
    !/^\d+\.\d+\.\d+[\w.+-]*$/.test(info.version)
  ) {
    throw new Error(`无法验证 ${name} 的安装包名称和版本`)
  }
  let bin = `bin/${command}`
  if (companion) {
    await verifyProgram(deps, staging, `bin/${companion.command}`)
    await verifyProgram(deps, staging, bin)
    bin = `launch/${command}`
    deps.mkdir(posix.join(staging, 'launch'))
    deps.writeText(
      posix.join(staging, bin),
      [
        '#!/bin/sh',
        'tools="$(dirname "$0")/../bin"',
        'export PATH="$tools:$PATH"',
        `exec "$tools/${command}" "$@"`,
        '',
      ].join('\n'),
      0o755,
    )
  }
  return { bin, version: info.version }
}

export async function stageAndReplace(
  deps: LocalAgentRuntimeDeps,
  definition: CliDefinition,
  root: string,
  replace: boolean,
) {
  const parent = posix.dirname(root)
  const nonce = randomBytes(8).toString('hex')
  const staging = posix.join(parent, `.install-${nonce}`)
  const backup = posix.join(parent, `.previous-${nonce}`)
  await assertSafeManagedPath(deps, root)
  deps.mkdir(parent)
  deps.mkdir(staging)
  try {
    const installed = definition.binary
      ? await installBinary(deps, definition.binary, staging)
      : await stageNpm(deps, definition, staging)
    await verifyProgram(deps, staging, installed.bin)
    const check = await checkCliProgram(deps, definition, posix.join(staging, installed.bin), 'staging')
    if (check.error) throw new Error(check.error)
    const marker = posix.join(staging, '.manager-cli.json')
    if (deps.exists(marker)) throw new Error('安装包使用了 SuperAgent Studio 保留的文件名')
    deps.writeText(marker, JSON.stringify({ id: definition.id, ...installed }), 0o600)
    if (deps.exists(root) !== replace) throw new Error('安装目录已变化，请重新检测后再试')
    if (replace) await deps.moveDir(root, backup)
    try {
      await deps.moveDir(staging, root)
    } catch (error) {
      if (replace) await deps.moveDir(backup, root)
      throw error
    }
    if (replace) await deps.removeTree(backup)
  } finally {
    if (deps.exists(staging)) await deps.removeTree(staging)
  }
}
