import { posix } from 'node:path'
import type { DownloadedPlugin, MarketItem, MarketResponse, ProviderConfig, ProvidersState } from '../../shared/types.js'
import { layout } from '../infra/config.js'
import { normalizeKey, readJson } from '../infra/dsh-client.js'
import { getProxyConfig, proxyEnv, run } from '../infra/exec.js'
import { rtExists, rtMkdir, rtReadBuffer, rtReadText, rtWriteBuffer, rtWriteText } from '../infra/runtime.js'

export const DEFAULT_MARKET_INDEX = 'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json'

const runtimeEnv = (root: string): Record<string, string> => ({
  ...proxyEnv(),
  PATH: `${posix.join(layout(root).node, 'bin')}:/usr/local/bin:/usr/bin:/bin`,
})

export const catalogPath = (root: string): string => layout(root).catalogFile
export const storePath = (root: string): string => layout(root).pluginStore

export function readCatalog(runtime: string) {
  const stored = readJson<any>(catalogPath(runtime))
  const catalog = stored ?? {
    version: 2,
    downloaded: [],
    market: { indexes: [DEFAULT_MARKET_INDEX] },
    updatedAt: null,
  }
  delete catalog.plugins
  catalog.version = 2
  catalog.downloaded ??= []
  catalog.market ??= { indexes: [DEFAULT_MARKET_INDEX] }
  if (!Array.isArray(catalog.market.indexes) || catalog.market.indexes.length === 0) {
    catalog.market.indexes = [DEFAULT_MARKET_INDEX]
  }
  return catalog
}

export function writeCatalog(runtime: string, catalog: any) {
  const path = catalogPath(runtime)
  catalog.updatedAt = new Date().toISOString()
  rtWriteText(path, `${JSON.stringify(catalog, null, 2)}\n`)
  return catalog
}

function ensureStore(runtime: string): string {
  const dir = storePath(runtime)
  rtMkdir(dir)
  const manifest = posix.join(dir, 'package.json')
  if (!rtExists(manifest)) {
    rtWriteText(manifest, `${JSON.stringify({ name: 'dsh-plugin-store', private: true, version: '0.0.0' }, null, 2)}\n`)
  }
  return dir
}

export function storePlugins(runtime: string) {
  const manifest = readJson<any>(posix.join(storePath(runtime), 'package.json'))
  const dependencies: Record<string, string> = manifest?.dependencies ?? {}
  return Object.entries(dependencies).map(([name, version]) => {
    const raw = String(version)
    if (raw.startsWith('link:')) {
      const target = raw.slice(5)
      const linkedPkg = readJson<any>(posix.join(target, 'package.json'))
      return {
        name,
        version: typeof linkedPkg?.version === 'string' ? linkedPkg.version : 'local',
        spec: `link:${target}`,
      }
    }
    return {
      name,
      version: raw,
      spec: `${name}@${raw}`,
    }
  })
}

export function specName(spec: string): string {
  const text = String(spec ?? '').trim()
  if (text.startsWith('link:')) return text.slice(5).replace(/\/+$/, '').split('/').pop() ?? ''
  if (text.startsWith('git+') || text.startsWith('github:')) return text.split('#')[0].split('/').pop() ?? ''
  const at = text.lastIndexOf('@')
  return at > 0 ? text.slice(0, at) : text
}

const NPM_NAME = /^(@[a-z0-9][a-z0-9-._~]*\/)?[a-z0-9][a-z0-9-._~]*$/
const VERSION_PART = /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/

export async function validateSpec(runtime: string, rawSpec: string) {
  const spec = String(rawSpec ?? '').trim()
  if (!spec) return { ok: false, spec, error: '规格为空' }

  if (spec.startsWith('link:')) {
    const target = spec.slice(5)
    if (!target.startsWith('/')) return { ok: false, spec, error: 'link: 后面必须是以 / 开头的绝对路径' }
    if (!rtExists(posix.join(target, 'package.json'))) return { ok: false, spec, error: `${target} 下没有 package.json` }
    const pkg = readJson<any>(posix.join(target, 'package.json'))
    return {
      ok: true,
      spec,
      name: pkg?.name ?? specName(spec),
      version: pkg?.version ?? 'local',
      isDshPlugin: Boolean(pkg?.dsh),
      note: pkg?.dsh ? '' : '没有 dsh 字段，可能不是 DSH 插件',
      title: typeof pkg?.description === 'string' ? pkg.description.slice(0, 120) : '',
    }
  }

  const at = spec.lastIndexOf('@')
  const name = at > 0 ? spec.slice(0, at) : spec
  const version = at > 0 ? spec.slice(at + 1) : ''
  if (!NPM_NAME.test(name)) return { ok: false, spec, name, error: `不是合法的 npm 包名：${name}` }
  if (version && !VERSION_PART.test(version)) return { ok: false, spec, name, error: `版本号不合法：${version}` }

  const npm = posix.join(layout(runtime).node, 'bin', 'npm')
  const listed = await run(npm, ['view', spec, '--json'], 90_000, runtimeEnv(runtime), runtime, 8 * 1024 * 1024)
  if (!listed.ok) {
    const reason = (listed.stderr || listed.stdout).split('\n').filter(Boolean).slice(-1)[0] ?? ''
    return { ok: false, spec, name, error: `npm 上找不到 ${spec}${reason ? `（${reason.slice(0, 120)}）` : ''}` }
  }
  let meta: any
  try {
    meta = JSON.parse(listed.stdout.split('\n').filter(Boolean).pop() ?? '{}')
  } catch {
    meta = undefined
  }
  const isDshPlugin = Boolean(meta?.dsh) || (Array.isArray(meta?.keywords) && meta.keywords.includes('dsh-plugin'))
  return {
    ok: true,
    spec,
    name: meta?.name ?? name,
    version: meta?.version ?? (version || 'latest'),
    isDshPlugin,
    note: isDshPlugin ? '' : '这个包没有声明 dsh 字段，安装后可能不会被 DSH 加载',
    title: typeof meta?.description === 'string' ? meta.description.slice(0, 120) : '',
  }
}

function resolvePnpmEntry(runtime: string): string {
  const base = posix.join(layout(runtime).dsh, 'lib', 'node_modules', 'pnpm', 'bin')
  const cjs = posix.join(base, 'pnpm.cjs')
  if (rtExists(cjs)) return cjs
  const mjs = posix.join(base, 'pnpm.mjs')
  if (rtExists(mjs)) return mjs
  return posix.join(layout(runtime).dsh, 'bin', 'pnpm')
}

export async function downloadPlugins(runtime: string, specs: string[], source = 'manual') {
  const validated: any[] = []
  const rejected: { spec: string; error?: string }[] = []
  for (const spec of specs) {
    const result = await validateSpec(runtime, spec)
    if (result.ok) validated.push(result)
    else rejected.push({ spec, error: result.error })
  }
  if (rejected.length) return { ok: false, rejected, downloaded: [] as string[] }

  const dir = ensureStore(runtime)
  const node = posix.join(layout(runtime).node, 'bin', 'node')
  const pnpm = resolvePnpmEntry(runtime)
  const added = await run(
    node,
    [pnpm, 'add', '--dir', dir, ...validated.map(item => item.spec)],
    15 * 60_000,
    runtimeEnv(runtime),
    runtime,
    8 * 1024 * 1024,
  )
  if (!added.ok) {
    const detail = (added.stderr || added.stdout).split('\n').filter(Boolean).slice(-3).join(' ')
    return {
      ok: false,
      rejected: [{ spec: validated.map(v => v.spec).join(' '), error: detail || '安装失败（pnpm 没有输出）' }],
      downloaded: [] as string[],
    }
  }

  const catalog = readCatalog(runtime)
  for (const item of validated) {
    const existing = catalog.downloaded.find((entry: any) => entry.name === item.name)
    const record = {
      name: item.name,
      spec: item.spec,
      version: item.version,
      title: item.title ?? existing?.title ?? '',
      source,
      downloadedAt: new Date().toISOString(),
    }
    if (existing) Object.assign(existing, record)
    else catalog.downloaded.push(record)
  }
  writeCatalog(runtime, catalog)
  return {
    ok: true,
    rejected: [],
    downloaded: validated.map(item => item.spec),
    warnings: validated.filter(item => item.note).map(item => `${item.spec}：${item.note}`),
  }
}

export async function checkPluginUpdate(runtime: string, name: string) {
  const clean = String(name ?? '').trim()
  if (!NPM_NAME.test(clean)) throw new Error(`非法的插件名：${clean}`)
  const entry = listDownloaded(runtime).find(item => item.name === clean)
  if (!entry) throw new Error(`已下载列表里找不到 ${clean}`)
  if (entry.core || entry.spec.startsWith('link:')) {
    return { name: clean, current: entry.version, latest: entry.version, hasUpdate: false, error: null }
  }
  const npm = posix.join(layout(runtime).node, 'bin', 'npm')
  const res = await run(npm, ['view', clean, 'version'], 45_000, runtimeEnv(runtime), runtime)
  if (!res.ok || !res.stdout) {
    const reason = (res.stderr || res.stdout).split('\n').filter(Boolean).slice(-1)[0] ?? '查询最新版本失败'
    return { name: clean, current: entry.version, latest: null, hasUpdate: false, error: reason.slice(0, 160) }
  }
  const latest = res.stdout.trim().split(/\s+/).pop() || ''
  return {
    name: clean,
    current: entry.version,
    latest: latest || null,
    hasUpdate: Boolean(latest && latest !== entry.version),
    error: null,
  }
}

export async function removeDownloaded(runtime: string, name: string) {
  if (!name) throw new Error('缺少插件名')
  const entry = readCatalog(runtime).downloaded.find((item: any) => item.name === name)
  if (entry?.core) throw new Error(`${name} 是核心插件，不能移除`)
  const dir = ensureStore(runtime)
  const node = posix.join(layout(runtime).node, 'bin', 'node')
  const pnpm = resolvePnpmEntry(runtime)
  const rmRes = await run(node, [pnpm, 'remove', '--dir', dir, name], 180_000, runtimeEnv(runtime), runtime, 8 * 1024 * 1024)
  if (!rmRes.ok) {
    throw new Error((rmRes.stderr || rmRes.stdout || `卸载插件 ${name} 失败`).slice(0, 400))
  }
  const catalog = readCatalog(runtime)
  catalog.downloaded = catalog.downloaded.filter((item: any) => item.name !== name)
  writeCatalog(runtime, catalog)
  return { removed: name }
}

export function listDownloaded(runtime: string): DownloadedPlugin[] {
  const catalog = readCatalog(runtime)
  const physical = new Map(storePlugins(runtime).map(item => [item.name, item]))
  const out: DownloadedPlugin[] = []
  for (const meta of catalog.downloaded) {
    const item = physical.get(meta.name)
    const linkPresent =
      typeof meta.spec === 'string' &&
      meta.spec.startsWith('link:') &&
      rtExists(posix.join(meta.spec.slice(5), 'package.json'))
    out.push({
      name: meta.name,
      version: item?.version ?? meta.version ?? '',
      spec: meta.spec,
      title: meta.title ?? '',
      source: meta.source ?? 'store',
      note: meta.note ?? '',
      core: Boolean(meta.core),
      present: Boolean(item) || Boolean(meta.core) || linkPresent,
    })
    physical.delete(meta.name)
  }
  for (const item of physical.values()) {
    out.push({
      name: item.name,
      version: item.version,
      spec: item.spec,
      title: '',
      source: 'store',
      note: '',
      core: false,
      present: true,
    })
  }
  const bundleDir = posix.join(runtime, 'bundles', 'dsh-superagent')
  const bundleManifest = posix.join(bundleDir, 'package.json')
  if (!out.some(item => item.name === 'dsh-superagent') && rtExists(bundleManifest)) {
    const pkg = readJson<any>(bundleManifest)
    out.unshift({
      name: 'dsh-superagent',
      version: typeof pkg?.version === 'string' ? pkg.version : 'local',
      spec: `link:${bundleDir}`,
      title: '',
      source: 'local',
      note: '核心',
      core: true,
      present: true,
    })
  }
  return out
}

/* ---------- market ---------- */

const marketCache = new Map<string, { at: number; plugins: any[] }>()
const MARKET_TTL_MS = 10 * 60_000

async function fetchIndex(url: string): Promise<any[]> {
  const cached = marketCache.get(url)
  if (cached && Date.now() - cached.at < MARKET_TTL_MS) return cached.plugins
  const proxy = getProxyConfig().effective
  let text: string
  if (proxy) {
    const res = await run('curl', ['-fsSL', '--max-time', '40', '-x', proxy, url], 45_000, {}, undefined, 128 * 1024 * 1024)
    if (!res.ok) throw new Error(res.stderr || 'curl proxy fetch failed')
    text = res.stdout
  } else {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    try {
      const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      text = await response.text()
    } finally {
      clearTimeout(timer)
    }
  }
  const document = JSON.parse(text)
  const plugins = Array.isArray(document?.plugins) ? document.plugins : []
  marketCache.set(url, { at: Date.now(), plugins })
  return plugins
}

const latestOf = (plugin: any): string | undefined =>
  (plugin.versions ?? [])
    .map((version: any) => version.version)
    .filter(Boolean)
    .sort((left: string, right: string) => String(right).localeCompare(String(left), undefined, { numeric: true }))[0]

export async function searchMarket(runtime: string, query = '', limit = 40): Promise<MarketResponse> {
  const catalog = readCatalog(runtime)
  const indexes: string[] = catalog.market.indexes
  const library = new Map(listDownloaded(runtime).map(item => [item.name, item]))
  const needle = String(query ?? '').trim().toLowerCase()
  const results: MarketItem[] = []
  const errors: string[] = []
  for (const url of indexes) {
    try {
      const plugins = await fetchIndex(url)
      for (const plugin of plugins) {
        const title =
          typeof plugin.title === 'string' ? plugin.title : (plugin.title?.zh ?? plugin.title?.en ?? plugin.name)
        const description =
          typeof plugin.description === 'string'
            ? plugin.description
            : (plugin.description?.zh ?? plugin.description?.en ?? '')
        const haystack = `${plugin.name} ${title} ${description}`.toLowerCase()
        if (needle && !haystack.includes(needle)) continue
        const latest = latestOf(plugin)
        const known = library.get(plugin.name)
        results.push({
          name: plugin.name,
          title,
          description: String(description).slice(0, 180),
          latest: latest ?? null,
          spec: latest ? `${plugin.name}@${latest}` : plugin.name,
          author: plugin.author ?? null,
          homepage: plugin.homepage ?? null,
          index: url,
          downloaded: Boolean(known),
          library: known ? (known.core ? 'core' : known.source === 'preset' ? 'preset' : 'store') : null,
        })
      }
    } catch (error: any) {
      errors.push(`${url}: ${String(error?.message ?? error).slice(0, 160)}`)
    }
  }
  results.sort(
    (left, right) => (right.downloaded ? 1 : 0) - (left.downloaded ? 1 : 0) || left.name.localeCompare(right.name),
  )
  return { indexes, total: results.length, results: results.slice(0, limit), errors }
}

export function setMarketIndexes(runtime: string, indexes: string[]) {
  const catalog = readCatalog(runtime)
  const clean = [...new Set((indexes ?? []).map(String).map(text => text.trim()).filter(Boolean))]
  catalog.market.indexes = clean.length ? clean : [DEFAULT_MARKET_INDEX]
  catalog.market.updatedAt = new Date().toISOString()
  return writeCatalog(runtime, catalog).market
}

/* ---------- providers ---------- */

const providerBlockOf = (text: string): string => /- id:\s*llm-pi-ai\b[\s\S]*?(?=\n- id: |\n# |$)/.exec(text)?.[0] ?? ''

function providerSection(lines: string[]) {
  const start = lines.findIndex(line => /^\s*providers:\s*$/.test(line))
  if (start < 0) return null
  const indent = (/^\s*/.exec(lines[start])?.[0] ?? '').length
  let end = lines.length
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]
    if (!line.trim()) continue
    const lineIndent = (/^\s*/.exec(line)?.[0] ?? '').length
    if (lineIndent <= indent) {
      end = index
      break
    }
  }
  return { start, end, indent }
}

function providerRange(lines: string[], section: { start: number; end: number; indent: number }, name: string) {
  const keyIndent = section.indent + 2
  const pattern = new RegExp(`^\\s{${keyIndent}}${name}:\\s*$`)
  const start = lines.findIndex((line, index) => index > section.start && index < section.end && pattern.test(line))
  if (start < 0) return null
  let end = section.end
  for (let index = start + 1; index < section.end; index++) {
    const line = lines[index]
    if (!line.trim()) continue
    if ((/^\s*/.exec(line)?.[0] ?? '').length <= keyIndent) {
      end = index
      break
    }
  }
  return { start, end }
}

function backupBeforeWrite(path: string) {
  try {
    if (rtExists(path)) rtWriteBuffer(`${path}.bak`, rtReadBuffer(path))
  } catch {
    /* best effort */
  }
}

export function readProviders(runtime: string): ProvidersState {
  const path = layout(runtime).modelsFile
  if (!rtExists(path)) return { default: null, providers: [] }
  const text = rtReadText(path)
  const defaultProvider = /agent-default-model[\s\S]*?provider:\s*(\S+)/.exec(text)?.[1]
  const defaultModel = /agent-default-model[\s\S]*?model:\s*(\S+)/.exec(text)?.[1]
  const block = providerBlockOf(text)
  const starts = [...block.matchAll(/^ {6}([a-z0-9-]+):\s*$/gm)].map(match => ({
    name: match[1],
    at: match.index ?? 0,
  }))
  const providers: ProviderConfig[] = starts.map((start, index) => {
    const slice = block.slice(start.at, starts[index + 1]?.at ?? block.length)
    return {
      name: start.name,
      displayName: /displayName:\s*(.+)$/m.exec(slice)?.[1]?.trim() ?? start.name,
      baseURL: /baseURL:\s*(\S+)/.exec(slice)?.[1] ?? null,
      apiKeyEnv: /apiKeyEnv:\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(slice)?.[1] ?? null,
      api: /^\s+api:\s*(\S+)/m.exec(slice)?.[1] ?? 'openai-completions',
      models: [...slice.matchAll(/^\s+- id:\s*(\S+)\s*$/gm)].map(match => match[1].replace(/^["']|["']$/g, '')),
    }
  })
  return { default: defaultProvider ? { provider: defaultProvider, model: defaultModel ?? null } : null, providers }
}

function renderProvider(provider: Partial<ProviderConfig>): string {
  const models = (provider.models ?? []).filter(Boolean)
  const lines = [`      ${provider.name}:`, `        displayName: ${provider.displayName ?? provider.name}`]
  if (provider.apiKeyEnv) lines.push(`        apiKeyEnv: ${provider.apiKeyEnv}`)
  lines.push(`        api: ${provider.api ?? 'openai-completions'}`)
  lines.push(`        baseURL: ${provider.baseURL}`)
  if (models.length) {
    lines.push('        models:')
    for (const model of models) {
      lines.push(`          - id: ${model}`)
      lines.push(`            name: ${model}`)
      lines.push('            input:')
      lines.push('              - text')
      lines.push('              - image')
    }
  }
  return lines.join('\n')
}

export function defaultApiKeyEnv(name: string): string {
  const cleaned = String(name ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (!cleaned) return 'PROVIDER_API_KEY'
  const base = /^[0-9]/.test(cleaned) ? `PROVIDER_${cleaned}` : cleaned
  return base.endsWith('_API_KEY') ? base : `${base}_API_KEY`
}

function initialModelsYaml(firstProvider: string, firstModel?: string): string {
  const modelLine = firstModel ? `\n    model: ${firstModel}` : ''
  return [
    '# Shared model layer for every dsh-superagent profile on this machine.',
    "# Applied after each profile layer by bin/dsh, so it wins over the profile's own copy.",
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    `    provider: ${firstProvider}${modelLine}`,
    '',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '',
  ].join('\n')
}

export function saveProvider(runtime: string, provider: Partial<ProviderConfig>): ProvidersState {
  if (!/^[a-z0-9-]+$/.test(provider.name ?? '')) throw new Error('provider 名只能是小写字母、数字和横线')
  if (!provider.baseURL) throw new Error('baseURL 必填')

  const path = layout(runtime).modelsFile
  const firstModel = (provider.models ?? []).map(m => m.trim()).find(Boolean)
  const text = rtExists(path) ? rtReadText(path) : initialModelsYaml(provider.name!, firstModel)
  if (!/^\s*providers:\s*$/m.test(text)) throw new Error('models.patch.yml 里没有 providers: 段')

  const lines = text.split('\n')
  const section = providerSection(lines)
  if (!section) throw new Error('找不到 providers: 段')
  const existing = readProviders(runtime).providers.find(item => item.name === provider.name)
  const apiKeyEnv = provider.apiKeyEnv?.trim() || existing?.apiKeyEnv || defaultApiKeyEnv(provider.name!)
  const rendered = renderProvider({ ...existing, ...provider, apiKeyEnv }).split('\n')

  const range = providerRange(lines, section, provider.name!)
  if (range) {
    let end = range.end
    if (lines[end] !== undefined && !lines[end].trim()) end++
    lines.splice(range.start, end - range.start, ...rendered, '')
  } else {
    let at = section.end
    while (at > section.start + 1 && !lines[at - 1].trim()) at--
    lines.splice(at, 0, ...rendered, '')
  }

  backupBeforeWrite(path)
  rtWriteText(path, lines.join('\n'))
  const after = readProviders(runtime)
  if (!after.providers.some(item => item.name === provider.name)) {
    try {
      rtWriteBuffer(path, rtReadBuffer(`${path}.bak`))
    } catch {
      /* ignore */
    }
    throw new Error('写入后校验失败，已回滚 models.patch.yml')
  }
  return after
}

export function removeProvider(runtime: string, name: string): ProvidersState {
  if (!/^[a-z0-9-]+$/.test(name ?? '')) throw new Error('provider 名只能是小写字母、数字和横线')
  const path = layout(runtime).modelsFile
  const current = readProviders(runtime)
  if (current.default?.provider === name) throw new Error(`${name} 是当前默认 provider，先把默认模型切走`)

  const lines = rtReadText(path).split('\n')
  const section = providerSection(lines)
  if (!section) throw new Error('找不到 providers: 段')
  const range = providerRange(lines, section, name)
  if (!range) throw new Error(`找不到 provider ${name}`)

  let end = range.end
  if (lines[end] !== undefined && !lines[end].trim()) end++
  lines.splice(range.start, end - range.start)

  backupBeforeWrite(path)
  rtWriteText(path, lines.join('\n'))
  return readProviders(runtime)
}

export function readProviderKey(runtime: string, envName?: string | null): string | null {
  if (!envName || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) return null
  const path = layout(runtime).envFile
  if (!rtExists(path)) return null
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${envName}=(.+)\\s*$`, 'm')
  const hit = pattern.exec(rtReadText(path))
  if (!hit) return null
  let raw = hit[1].trim()
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    if (raw.startsWith('"')) {
      try {
        raw = JSON.parse(raw)
      } catch {
        raw = raw.slice(1, -1)
      }
    } else {
      raw = raw.slice(1, -1)
    }
  }
  const clean = normalizeKey(raw)
  return clean || null
}

export function envHasKey(runtime: string, envName?: string | null): boolean {
  return Boolean(readProviderKey(runtime, envName))
}

export function setProviderKey(runtime: string, envName: string, value: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) throw new Error('密钥变量名不合法')
  const clean = normalizeKey(value)
  if (!clean) throw new Error('密钥为空')
  const path = layout(runtime).envFile
  const existing = rtExists(path) ? rtReadText(path) : ''
  const line = `export ${envName}=${JSON.stringify(clean)}`
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${envName}=.*$`, 'm')
  const next = pattern.test(existing)
    ? existing.replace(pattern, line)
    : existing.trim()
      ? `${existing.replace(/\s*$/, '')}\n${line}\n`
      : `${line}\n`
  rtWriteText(path, next, 0o600)
  return { envName }
}

export function writeProfileModel(runtime: string, profile: string, provider: string, model: string) {
  const path = posix.join(layout(runtime).projects, profile, 'machine.patch.yml')
  if (!rtExists(path)) throw new Error(`machine overlay missing for ${profile}`)
  let text = rtReadText(path)
  const row = `- id: agent-default-model\n  config:\n    provider: ${provider}\n    model: ${model}`
  if (/- id:\s*agent-default-model/.test(text)) {
    text = text.replace(/- id:\s*agent-default-model[\s\S]*?(?=\n- id: |\n# |$)/, row)
  } else {
    text = `${text.trimEnd()}\n${row}\n`
  }
  rtWriteText(path, text)
  return { provider, model }
}

export function clearProfileModel(runtime: string, profile: string) {
  const path = posix.join(layout(runtime).projects, profile, 'machine.patch.yml')
  if (!rtExists(path)) throw new Error(`machine overlay missing for ${profile}`)
  let text = rtReadText(path)
  if (/- id:\s*agent-default-model/.test(text)) {
    text = text.replace(/\n?- id:\s*agent-default-model[\s\S]*?(?=\n- id: |\n# |$)/, '')
    rtWriteText(path, `${text.trimEnd()}\n`)
  }
  return null
}

const PROFILE_PROVIDERS_ROW = /\n?- id:\s*llm-pi-ai\b[\s\S]*?(?=\n- id: |\n# |$)/

/**
 * Limits one profile to a subset of the shared providers.
 *
 * bin/dsh applies the shared models.patch.yml first and the profile's machine.patch.yml
 * after it, and a patch replaces the whole `config` of its entry. So an `llm-pi-ai` row in
 * the machine overlay, holding copies of the selected shared provider blocks, wins over the
 * shared list. `selected = null` removes that row and the profile inherits every provider.
 * `required` (the provider the profile actually uses) is always kept, so the default model
 * cannot lose its route.
 */
export function writeProfileProviders(
  runtime: string,
  profile: string,
  selected: string[] | null,
  required?: string | null,
): string[] | null {
  const path = posix.join(layout(runtime).projects, profile, 'machine.patch.yml')
  if (!rtExists(path)) throw new Error(`machine overlay missing for ${profile}`)
  let text = rtReadText(path)
  if (PROFILE_PROVIDERS_ROW.test(text)) text = text.replace(PROFILE_PROVIDERS_ROW, '')
  if (selected === null) {
    rtWriteText(path, `${text.trimEnd()}\n`)
    return null
  }
  const sharedPath = layout(runtime).modelsFile
  const shared = rtExists(sharedPath) ? rtReadText(sharedPath).split('\n') : []
  const section = providerSection(shared)
  const available = readProviders(runtime).providers.map(item => item.name)
  const wanted = new Set(selected)
  if (required && available.includes(required)) wanted.add(required)
  const names = available.filter(name => wanted.has(name))
  const blocks: string[] = []
  for (const name of names) {
    const range = section ? providerRange(shared, section, name) : null
    if (!range) continue
    const lines = shared.slice(range.start, range.end)
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
    blocks.push(...lines)
  }
  const row = [
    '- id: llm-pi-ai',
    '  config:',
    blocks.length ? '    providers:' : '    providers: {}',
    ...blocks,
  ].join('\n')
  rtWriteText(path, `${text.trimEnd()}\n${row}\n`)
  return names
}
