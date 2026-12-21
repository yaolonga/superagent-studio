// 开发时用 Node 22.18+ 执行 node scripts/sync-agent-icons.mjs <SuperAgent 插件仓库目录>
// 从插件和 AgentHost 共用的目录同步 @lobehub/icons-static-svg 及厂商品牌素材。
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const repo = process.argv[2]
if (!repo) throw new Error('请指定 SuperAgent 插件仓库目录')
const source = resolve(repo, 'src/execution/providers/shared/cli-presentation.ts')
const { cliIcons, cliTitle } = await import(pathToFileURL(source).href)
const prefix = 'data:image/svg+xml,'
const catalog = Object.fromEntries(Array.from(cliIcons, ([id, src]) => {
  if (!src.startsWith(prefix)) throw new Error(`${id} 缺少内嵌 SVG`)
  let svg = decodeURIComponent(src.slice(prefix.length))
  // Droid 的原图在无 viewBox 的外框内嵌了固定 508px 画布，小尺寸下只会看到左上角。
  if (id === 'droid' && svg.includes('<svg width="508" height="508"')) {
    svg = svg.replace(/^<svg[^>]*><svg width="508" height="508"/, '<svg')
      .replace('</svg><style></style></svg>', '</svg>')
      .replace(' clip-path="url(#clip0_7026_10735)"', '')
  }
  if (!/^<svg\b[^>]*\bviewBox=/.test(svg)) throw new Error(`${id} 的 SVG 缺少 viewBox`)
  return [id, { name: id === 'dsh' ? 'DSH' : cliTitle(id), svg }]
}))
if (!catalog.default || !catalog.dsh) throw new Error('插件图标目录缺少通用图标或 DSH')

const assets = new URL('../src/web/assets/', import.meta.url)
await mkdir(assets, { recursive: true })
await writeFile(new URL('agent-icons.generated.json', assets), `${JSON.stringify(catalog, null, 2)}\n`)
console.log(`已同步 ${cliIcons.size} 个图标到 Manager`)
