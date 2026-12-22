import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'

const [tarball, expectedVersion] = process.argv.slice(2)
assert(tarball && expectedVersion, 'Usage: pnpm --filter @superagent-studio/agent-host verify-pack <tarball> <expected-version>')
const pnpm = process.env.npm_execpath
assert(pnpm, 'Run verify-pack through the repository-pinned pnpm')
assert.equal(execFileSync(process.execPath, [pnpm, '--version'], { encoding: 'utf8' }).trim(), '10.33.2')
const source = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const archive = resolve(tarball)
const work = mkdtempSync(join(tmpdir(), 'agent-host-pack-'))

try {
  // Keep the consumer outside the pnpm workspace, and pass tar only relative paths.
  // GNU tar may treat a Windows drive-letter path as a remote host.
  const archiveFile = basename(archive)
  copyFileSync(archive, join(work, archiveFile))
  const tarOptions = { cwd: work, encoding: 'utf8' }
  // Check our build artifact before extracting, including wildcard exports below.
  const entries = execFileSync('tar', ['-tzf', archiveFile], tarOptions).trim().split(/\r?\n/)
  for (const entry of entries) {
    assert(entry.startsWith('package/') && !entry.includes('\\'), 'Invalid archive path: ' + entry)
    assert(!entry.split('/').some(part => ['..', '.', 'node_modules'].includes(part)), 'Invalid archive path: ' + entry)
  }
  const listing = execFileSync('tar', ['-tvzf', archiveFile], tarOptions).trim().split(/\r?\n/)
  assert(listing.every(line => /^[-d]/.test(line)), 'Tarball must contain only regular files and directories')
  execFileSync('tar', ['-xzf', archiveFile], { cwd: work })
  const root = join(work, 'package')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, source.name, 'Tarball identity must match the package manifest')
  assert.equal(pkg.version, expectedVersion)
  assert.deepEqual(pkg.bin, source.bin, 'CLI names must match the package manifest')
  assert.deepEqual(Object.values(pkg.bin), ['./lib/cli.js'])
  assert.equal(pkg.main, './dist/index.js')
  assert.equal(pkg.types, './dist/index.d.ts')
  assert.equal(pkg.engines?.node, '^22.19.0 || >=24.0.0')
  assert.deepEqual(pkg.exports, source.exports, 'Packaged exports must match the source manifest')

  const requireFile = path => {
    const target = resolve(root, path)
    assert(target.startsWith(root + sep), 'Path escapes package: ' + path)
    const stat = lstatSync(target)
    assert(stat.isFile() && stat.size > 0, 'Missing or empty packaged file: ' + path)
  }
  for (const path of ['README.md', pkg.main, pkg.types, ...Object.values(pkg.bin)]) requireFile(path)
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, spec] of Object.entries(pkg[section] ?? {})) {
      assert(!/^(?:workspace:|file:|link:)/i.test(spec), 'Local ' + section + ' dependency: ' + name + '@' + spec)
      assert(!name.startsWith('@superagent-studio/'), 'Private workspace dependency: ' + name)
    }
  }

  const files = readdirSync(root, { recursive: true }).map(file => String(file).replaceAll('\\', '/'))
  // Each wildcard file must have a corresponding declaration AND executable module.
  const specifiers = []
  for (const [key, target] of Object.entries(pkg.exports)) {
    assert(typeof target.types === 'string' && typeof target.default === 'string', 'Incomplete export: ' + key)
    if (!key.includes('*')) {
      requireFile(target.types)
      requireFile(target.default)
      specifiers.push(key === '.' ? pkg.name : pkg.name + key.slice(1))
      continue
    }
    const matches = pattern => {
      const [prefix, suffix] = pattern.slice(2).split('*')
      return files.filter(file => file.startsWith(prefix) && file.endsWith(suffix))
        .map(file => file.slice(prefix.length, file.length - suffix.length)).sort()
    }
    const names = matches(target.default)
    assert(names.length > 0, 'Empty wildcard export: ' + key)
    assert.deepEqual(names, matches(target.types), 'Unpaired types/JS exports: ' + key)
    for (const name of names) {
      requireFile(target.default.replace('*', name))
      requireFile(target.types.replace('*', name))
      specifiers.push(pkg.name + key.slice(1).replace('*', name))
    }
  }
  for (const file of files.filter(file => /\.(?:js|[cm]js|d\.ts)$/.test(file))) {
    const content = readFileSync(join(root, file), 'utf8')
    assert(!/(?:from\s*|import\s*\(?|require\s*\()\s*['"]@superagent-studio\//.test(content),
      'Unbundled workspace import in ' + file)
  }

  // Install outside the workspace: no workspace links, user's config or native build hooks.
  const consumer = join(work, 'consumer')
  const isolatedHome = join(work, 'home')
  mkdirSync(consumer)
  mkdirSync(isolatedHome)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:npm_|pnpm_|node_options$|node_path$|superagent_|dsh_)/i.test(key)))
  Object.assign(env, {
    HOME: isolatedHome, USERPROFILE: isolatedHome,
    XDG_CONFIG_HOME: isolatedHome, XDG_DATA_HOME: isolatedHome, XDG_STATE_HOME: isolatedHome,
    APPDATA: isolatedHome, LOCALAPPDATA: isolatedHome,
    CI: 'true', npm_config_userconfig: join(isolatedHome, '.npmrc'),
  })
  const run = (args, options = {}) => execFileSync(process.execPath, args, {
    cwd: consumer, env, stdio: 'inherit', timeout: 180_000, ...options,
  })
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({
    name: 'agent-host-pack-consumer', private: true, type: 'module',
    packageManager: 'pnpm@10.33.2',
    dependencies: { [pkg.name]: 'file:' + archive.replaceAll('\\', '/') },
    devDependencies: { typescript: source.devDependencies.typescript, '@types/node': source.devDependencies['@types/node'] },
  }, null, 2))
  run([pnpm, 'install', '--ignore-scripts', '--no-optional', '--no-frozen-lockfile', '--registry=https://registry.npmjs.org'])
  writeFileSync(join(consumer, 'smoke.mjs'), [
    "import assert from 'node:assert/strict'",
    ...specifiers.map(specifier => 'await import(' + JSON.stringify(specifier) + ')'),
    "const root = await import('" + pkg.name + "')",
    "const ledger = await import('" + pkg.name + "/ledger')",
    "assert.equal(typeof root.ExecutionLedgerStore, 'function')",
    'assert.equal(root.ExecutionLedgerStore, ledger.ExecutionLedgerStore)',
    "const { cliTitle } = await import('" + pkg.name + "/providers/shared/cli-presentation')",
    "assert.equal(cliTitle('codex'), 'Codex')",
  ].join('\n'))
  run(['smoke.mjs'], { timeout: 30_000 })
  const cli = join(consumer, 'node_modules', pkg.name, 'lib/cli.js')
  const help = run([cli, '--help'], { stdio: 'pipe', encoding: 'utf8', timeout: 30_000 })
  assert.match(help, /agent-host/)
  assert.match(help, /start/)
  assert.deepEqual(readdirSync(isolatedHome).filter(name => name === '.superagent-studio' || name.startsWith('.dsh')), [],
    'Import/help must not initialize runtime state')

  writeFileSync(join(consumer, 'consumer.mts'), [
    ...specifiers.map((specifier, index) =>
      'import * as api' + index + ' from ' + JSON.stringify(specifier) + '; export type Api' + index + ' = typeof api' + index + ';'),
    "import { ExecutionLedgerStore } from '" + pkg.name + "/ledger'",
    "import { createBuiltinLocalProviderCatalog } from '" + pkg.name + "/providers/registry'",
    'export function readAttempt(store: ExecutionLedgerStore) { return store.getAttempt("smoke") }',
    // Compile only; never probe or start a CLI.
    'export function capabilities() { return createBuiltinLocalProviderCatalog().get("codex")?.createAdapter({',
    '  stateDir: "/unused", toolsForTicket: () => [], environmentForTicket: () => ({}),',
    '}).describe().capabilities }',
  ].join('\n'))
  writeFileSync(join(consumer, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2024', module: 'NodeNext', moduleResolution: 'NodeNext',
      strict: true, skipLibCheck: false, declaration: true, emitDeclarationOnly: true,
      outDir: 'declarations', types: ['node'] },
    files: ['consumer.mts'],
  }))
  run([join(consumer, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'])
  console.log('Verified ' + pkg.name + '@' + expectedVersion + ': ' + specifiers.length
    + ' API imports, declarations, CLI help (' + process.version + ', ' + process.platform + ')')
} finally {
  // work is an absolute mkdtemp path created by this process, never a user/runtime directory.
  rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
