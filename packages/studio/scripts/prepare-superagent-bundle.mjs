import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

const manager = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(manager, '../..')
const plugin = join(repo, 'packages/superagent')
const host = join(repo, 'packages/agent-host')
const output = join(manager, 'runtime')
const lock = join(manager, '.superagent-deploy.lock')
const readPackage = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)

// Only resolve pnpm links at a package boundary. Never dereference links within a package.
function copyTree(source, dest) {
  const info = lstatSync(source)
  if (info.isFile()) {
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(source, dest)
  } else if (info.isDirectory()) {
    for (const name of readdirSync(source).sort()) {
      if (['node_modules', '.git', '.artifacts'].includes(name)) continue
      copyTree(join(source, name), join(dest, name))
    }
  } else throw new Error(`运行包不能包含链接或特殊文件：${source}`)
}

// The Studio workspace packages are inlined by tsdown. Copy only the production
// closure of the emitted server imports, not the DSH client SDKs or build tools.
function materializeDependencies(stage, names) {
  const installed = new Map()
  function include(parent, name) {
    const search = createRequire(join(parent, 'package.json')).resolve.paths(name) ?? []
    const dir = search.map(base => join(base, name)).find(path => existsSync(join(path, 'package.json')))
    if (!dir) throw new Error(`缺少运行依赖：${name}`)
    const source = realpathSync(dir)
    const pkg = readPackage(source)
    if (pkg.name !== name || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) throw new Error(`运行依赖名称不符：${name}`)
    if (installed.has(name)) {
      if (installed.get(name) !== pkg.version) throw new Error(`运行依赖需要多个版本，请先明确打包策略：${name}`)
      return
    }
    installed.set(name, pkg.version)
    copyTree(source, join(stage, 'node_modules', name))
    for (const dep of Object.keys(pkg.dependencies ?? {})) include(source, dep)
    for (const dep of Object.keys(pkg.peerDependencies ?? {})) {
      if (!pkg.peerDependenciesMeta?.[dep]?.optional) include(source, dep)
    }
  }
  for (const name of names) include(plugin, name)
  return Object.fromEntries(names.map(name => [name, installed.get(name)]))
}

function prepare(work) {
  const stage = join(work, 'package')
  const runtime = join(work, 'runtime')
  mkdirSync(runtime)
  const pkg = readPackage(plugin)
  for (const item of ['lib', 'cordis.patch.yml', 'locale', 'prompts', 'skills', 'scripts/dsh-superagent']) {
    copyTree(join(plugin, item), join(stage, item))
  }
  chmodSync(join(stage, 'scripts/dsh-superagent'), 0o755)
  copyTree(join(host, 'lib'), join(stage, 'agent-host/lib'))
  copyFileSync(join(host, 'lib/cli.js'), join(stage, 'agent-host/lib/agent-host.js'))
  const agentHost = readPackage(host)
  writeJson(join(stage, 'agent-host/package.json'), { name: agentHost.name, version: agentHost.version, type: 'module', bin: agentHost.bin })
  // Native node-pty is optional in the bundled AgentHost: its POSIX backend uses
  // Python PTY on Linux/WSL/macOS. Never copy a Windows build into a Linux bundle.
  const deps = materializeDependencies(stage, [
    'proper-lockfile', 'zod', '@deepseek-ai/cordis', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-scope', '@deepseek-ai/schemastery',
  ])
  const { scripts, devDependencies, dependencies, ...metadata } = pkg
  writeJson(join(stage, 'package.json'), { ...metadata, dependencies: deps })
  for (const file of ['index', 'client', 'github-watch', 'feishu-watch', 'dingtalk-watch']) {
    if (!lstatSync(join(stage, `lib/${file}.js`)).size) throw new Error(`SuperAgent 构建入口为空：${file}`)
  }
  const archive = join(runtime, 'dsh-superagent.tar.gz')
  execFileSync('tar', ['-czf', archive, '-C', stage, '.'], { windowsHide: true, stdio: 'inherit' })
  const bytes = readFileSync(archive)
  if (!bytes.length || bytes.length > 64 * 1024 * 1024) throw new Error('SuperAgent 归档大小不合法')
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true })
  writeJson(join(runtime, 'dsh-superagent.manifest.json'), {
    schema: 1, studioVersion: readPackage(manager).version, pluginName: pkg.name, pluginVersion: pkg.version,
    commit: git.status === 0 ? git.stdout.trim() : null,
    archiveSha256: createHash('sha256').update(bytes).digest('hex'), archiveBytes: bytes.length,
    createdAt: new Date().toISOString(),
  })
  const previous = join(manager, '.superagent-deploy.previous')
  if (existsSync(previous) && !existsSync(output)) renameSync(previous, output)
  if (existsSync(output)) {
    if (lstatSync(output).isSymbolicLink() || readdirSync(output).some(name => !['dsh-superagent.tar.gz', 'dsh-superagent.manifest.json'].includes(name))) {
      throw new Error('runtime 中有非构建文件，拒绝覆盖')
    }
    rmSync(previous, { recursive: true, force: true })
    renameSync(output, previous)
  }
  try { renameSync(runtime, output) } catch (error) {
    if (existsSync(previous)) renameSync(previous, output)
    throw error
  }
  rmSync(previous, { recursive: true, force: true })
  console.log(`已生成 ${relative(repo, output)}：SuperAgent ${pkg.version}（${bytes.length} bytes）`)
}

mkdirSync(lock)
try {
  const work = mkdtempSync(join(manager, '.superagent-deploy-'))
  try { prepare(work) } finally { rmSync(work, { recursive: true, force: true }) }
} finally { rmSync(lock, { recursive: true, force: true }) }
