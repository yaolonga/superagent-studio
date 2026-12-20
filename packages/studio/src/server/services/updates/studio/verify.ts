import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { readPackageArchive, unpackPackageArchive } from '../packages/archive.js'
import { STUDIO_PACKAGE_NAME } from './identity.js'

const exec = promisify(execFile)

function nodeCompatible(range: string, installed = process.versions.node): boolean {
  const parts = (v: string) => v.split('.').map(Number)
  const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  const actual = parts(installed)
  return range.split('||').some((alternative) => {
    const conditions = alternative.trim().split(/\s+/).filter(Boolean)
    return (
      conditions.length &&
      conditions.every((condition) => {
        const match = /^(>=|<=|>|<|\^|~|=)?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(condition)
        if (!match) return false
        const target = [Number(match[2]), Number(match[3] ?? 0), Number(match[4] ?? 0)]
        const diff = compare(actual, target)
        switch (match[1]) {
          case '>=':
            return diff >= 0
          case '>':
            return diff > 0
          case '<=':
            return diff <= 0
          case '<':
            return diff < 0
          case '^':
            return diff >= 0 && actual[0] === target[0] && (target[0] > 0 || actual[1] === target[1])
          case '~':
            return diff >= 0 && actual[0] === target[0] && actual[1] === target[1]
          default:
            return (
              actual[0] === target[0] &&
              (match[3] === undefined || actual[1] === target[1]) &&
              (match[4] === undefined || actual[2] === target[2])
            )
        }
      })
    )
  })
}

function verifyRuntimeBundle(root: string, studioVersion: string): void {
  const runtime = join(root, 'runtime')
  const manifestPath = join(runtime, 'dsh-superagent.manifest.json')
  const archivePath = join(runtime, 'dsh-superagent.tar.gz')
  for (const file of [manifestPath, archivePath]) {
    if (!existsSync(file) || !lstatSync(file).isFile() || lstatSync(file).isSymbolicLink())
      throw new Error(`Release 构建包缺少完整文件：${relative(root, file)}`)
  }
  let manifest: any
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch {
    throw new Error('Release 构建包的 SuperAgent 随包清单无效')
  }
  const bytes = readFileSync(archivePath)
  if (bytes.length === 0 || bytes.length > MAX_RUNTIME_COMPRESSED ||
      manifest?.schema !== 1 || manifest?.studioVersion !== studioVersion ||
      manifest?.pluginName !== 'dsh-superagent' || typeof manifest?.pluginVersion !== 'string' ||
      !manifest.pluginVersion.trim() ||
      !(manifest.commit === null || (typeof manifest.commit === 'string' && /^[a-f0-9]{40}$/i.test(manifest.commit))) ||
      typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt)) ||
      !Number.isSafeInteger(manifest.archiveBytes) || manifest.archiveBytes !== bytes.length ||
      !/^[a-f0-9]{64}$/i.test(String(manifest.archiveSha256 ?? '')) ||
      createHash('sha256').update(bytes).digest('hex') !== manifest.archiveSha256.toLowerCase()) {
    throw new Error('Release 构建包的 SuperAgent 随包清单、大小或 SHA-256 校验失败')
  }
  let files: ReturnType<typeof readPackageArchive>
  try { files = readPackageArchive(bytes, 'runtime') } catch (error: any) {
    throw new Error(`SuperAgent 随包归档校验失败：${error?.message ?? error}`)
  }
  const byPath = new Map(files.map(file => [file.path, file]))
  // readPackageArchive(layout='runtime') 返回的是已去掉 package/ 根的路径；
  // 运行时构建脚本也会从 bundle 根目录直接打包这些成员。
  const required = [
    'package.json', 'cordis.patch.yml', 'lib/index.js',
    'lib/client.js', 'lib/github-watch.js', 'lib/feishu-watch.js',
    'lib/dingtalk-watch.js', 'scripts/dsh-superagent',
    'agent-host/package.json', 'agent-host/lib/cli.js',
    'agent-host/lib/agent-host.js',
  ]
  for (const name of required) {
    if (!byPath.get(name)?.data.length) throw new Error(`SuperAgent 随包缺少或为空：${name}`)
  }
  let plugin: any
  try { plugin = JSON.parse(byPath.get('package.json')!.data.toString('utf8')) } catch {
    throw new Error('SuperAgent 随包 package.json 无效')
  }
  if (plugin?.name !== manifest.pluginName || plugin?.version !== manifest.pluginVersion)
    throw new Error('SuperAgent 随包包名或版本与清单不匹配')
}

const MAX_RUNTIME_COMPRESSED = 64 * 1024 * 1024
export async function verifyStudioArchive(
  bytes: Buffer,
  destination: string,
  version: string,
): Promise<string> {
  if (existsSync(destination)) throw new Error('更新任务的隔离目录已经存在，拒绝覆盖')
  mkdirSync(destination, { recursive: true, mode: 0o700 })
  unpackPackageArchive(bytes, destination)
  const root = join(destination, 'package')
  const manifestPath = join(root, 'package.json')
  if (!existsSync(manifestPath)) throw new Error('Release 构建包缺少 package.json')
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (pkg.name !== STUDIO_PACKAGE_NAME || pkg.version !== version)
    throw new Error('Release 构建包名称或版本与所选版本不符')
  if (pkg.studioUpdateProtocol !== 2)
    throw new Error('该 Release 不支持 Studio 与 SuperAgent 整包更新，请选择支持整包更新的较新版本')
  if (typeof pkg.engines?.node !== 'string' || !nodeCompatible(pkg.engines.node))
    throw new Error(`当前 Node.js ${process.versions.node} 不符合该版本要求`)
  const required = [
    'dist/server/cli.mjs',
    'dist/server/index.mjs',
    'dist/web/index.html',
    'scripts/init.sh',
    'scripts/gen-shims.sh',
    'scripts/install-bundled-superagent.sh',
    'scripts/install-bundled-superagent.py',
    'templates/bin/dsh',
    'templates/bin/prepare-profile-workspace',
    'templates/bin/new-project',
    'templates/bin/configure-project.py',
    'runtime/dsh-superagent.tar.gz',
    'runtime/dsh-superagent.manifest.json',
  ]
  const requireFile = (file: string) => {
    if (!existsSync(file) || !lstatSync(file).isFile() || lstatSync(file).size === 0)
      throw new Error(`Release 构建包缺少完整文件：${relative(root, file)}`)
  }
  for (const file of required) requireFile(join(root, file))
  verifyRuntimeBundle(root, pkg.version)
  const web = join(root, 'dist', 'web')
  const html = readFileSync(join(web, 'index.html'), 'utf8')
  const assets = [...html.matchAll(/(?:src|href)=["']([^"']+\.(?:m?js|css)(?:\?[^"']*)?)["']/g)].map(
    (match) => match[1],
  )
  if (!assets.some((asset) => /\.m?js(?:\?|$)/.test(asset))) throw new Error('Release 构建包缺少前端入口')
  for (const asset of assets) {
    if (/^(?:[a-z]+:|\/\/)/i.test(asset)) throw new Error('Release 前端入口必须引用包内资源')
    const target = resolve(web, asset.replace(/^\//, '').split('?')[0])
    const rel = relative(web, target)
    if (rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Release 前端资源路径越界')
    requireFile(target)
  }
  for (const entry of readdirSync(join(root, 'dist', 'server'))) {
    if (!entry.endsWith('.mjs')) continue
    const file = join(root, 'dist', 'server', entry)
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/(?:from\s*|import\s*(?:\(\s*)?)["'](\.[^"']+)["']/g)) {
      const target = resolve(dirname(file), match[1])
      const rel = relative(root, target)
      if (rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Release 服务端模块路径越界')
      requireFile(target)
    }
  }
  try {
    await exec(process.execPath, ['--check', join(root, 'dist/server/index.mjs')], {
      timeout: 15_000,
      windowsHide: true,
    })
    await exec(process.execPath, [join(root, 'dist/server/cli.mjs'), '--help'], {
      timeout: 20_000,
      windowsHide: true,
    })
  } catch {
    throw new Error('Release 构建包的命令入口或服务端预检查失败，保留当前Studio版本')
  }
  return root
}
