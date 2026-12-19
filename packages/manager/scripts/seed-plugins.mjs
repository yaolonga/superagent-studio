#!/usr/bin/env node
/**
 * Seeds the plugin library with the set a fresh deployment expects.
 *
 * These used to be installed silently by every new profile, which made them invisible
 * in「已下载」and impossible to deselect. Now they are library entries: cached in the
 * store when possible, otherwise registered as "needs a profile to install" — some
 * plugins declare peer ranges that no published version satisfies, so they can only
 * be resolved inside a profile's dependency tree.
 *
 *   node bin/seed-plugins.mjs [--root DIR] [--check]
 */
import { join } from 'node:path'
import { layout, resolveRoot } from '../config.mjs'
import { downloadPlugins, listDownloaded, readCatalog, rememberDownloaded } from '../catalog.mjs'

const PRESETS = [
  'dshmarket@1.84.2',
  '@liustack/modlens@3.27.6',
  'dsh-connect-workbuddy@5.32.2',
  'dsh-connect-doubao@0.8.3',
  'link:data/plugins/dsh-network-proxy',
]

/**
 * The bundle itself. It is not optional — every profile gets it — but hiding it from
 * the library made the picture incomplete, so it is listed as a core entry and cannot
 * be removed or deselected.
 */
const CORE = [
  { name: 'dsh-superagent', version: 'local', source: 'core', core: true, note: '核心 bundle，每个 profile 必装' },
]

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const rootArg = args.find((arg, index) => args[index - 1] === '--root')
const root = resolveRoot(rootArg)
const paths = layout(root)

/** `@scope/pkg@1.2.3` / `link:/path` → { name, version, spec } */
function describe(spec) {
  if (spec.startsWith('link:')) {
    const target = spec.slice(5)
    return { name: target.replace(/\/+$/, '').split('/').pop(), version: 'local', spec }
  }
  const at = spec.lastIndexOf('@')
  return { name: at > 0 ? spec.slice(0, at) : spec, version: at > 0 ? spec.slice(at + 1) : 'latest', spec }
}

const specs = PRESETS.map(spec =>
  spec.startsWith('link:data/') ? `link:${join(root, spec.slice(5))}` : spec)
const have = new Set(listDownloaded(root).map(item => item.name))

// Core entries are recorded, never fetched: they are linked straight from bundles/.
for (const entry of CORE) {
  if (!have.has(entry.name)) {
    rememberDownloaded(root, [{ ...entry, spec: `link:${join(root, 'bundles', entry.name)}` }])
    console.log(`  ✓ ${entry.name}（核心，已登记）`)
  }
}

const missing = specs.filter(spec => !have.has(describe(spec).name))

// Reconcile: a package can be physically cached yet missing its catalog metadata
// (any pnpm run outside this app rewrites the store manifest and nothing else).
const catalogNames = new Set(readCatalog(root).downloaded.map(item => item.name))
for (const spec of specs) {
  const { name, version } = describe(spec)
  if (catalogNames.has(name) || !have.has(name)) continue
  rememberDownloaded(root, [{ name, spec, version, source: 'preset', note: '' }])
  console.log(`  ~ ${spec}（补齐元数据）`)
}

console.log(`插件库预置：已有 ${have.size} 个，待处理 ${missing.length} 个`)
if (!missing.length || checkOnly) {
  for (const spec of specs) console.log(`  ${missing.includes(spec) ? '+' : '·'} ${spec}`)
  if (checkOnly && missing.length) console.log('（--check：只报告，未安装）')
  process.exit(0)
}

let cached = 0
let deferred = 0
for (const spec of missing) {
  const { name, version } = describe(spec)
  const result = await downloadPlugins(root, [spec], 'preset')
  if (result.ok) {
    cached++
    console.log(`  ✓ ${spec}（已缓存）`)
    continue
  }
  // Record it anyway: it is a real library entry, it just needs a profile to install.
  const reason = (result.rejected?.[0]?.error ?? '').split('\n')[0].slice(0, 120)
  rememberDownloaded(root, [{
    name, spec, version, source: 'preset',
    note: `需在 profile 内安装${reason ? `（${reason}）` : ''}`,
  }])
  deferred++
  console.log(`  ~ ${spec}（已登记，需在 profile 内安装）`)
}

console.log(`\n完成：缓存 ${cached} 个，登记 ${deferred} 个 → ${paths.pluginStore}`)
