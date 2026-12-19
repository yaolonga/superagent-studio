import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { unpackPackageArchive } from '../packages/archive.js'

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

export async function verifyManagerArchive(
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
  if (pkg.name !== 'dsh-superagent-manager' || pkg.version !== version)
    throw new Error('Release 构建包名称或版本与所选版本不符')
  if (pkg.managerUpdateProtocol !== 1)
    throw new Error('该 Release 不支持管理台自更新，请选择支持自更新的较新版本')
  if (typeof pkg.engines?.node !== 'string' || !nodeCompatible(pkg.engines.node))
    throw new Error(`当前 Node.js ${process.versions.node} 不符合该版本要求`)
  const required = [
    'dist/server/cli.mjs',
    'dist/server/index.mjs',
    'dist/web/index.html',
    'scripts/init.sh',
    'scripts/gen-shims.sh',
    'templates/bin/dsh',
    'templates/bin/prepare-profile-workspace',
    'templates/bin/new-project',
    'templates/bin/configure-project.py',
  ]
  const requireFile = (file: string) => {
    if (!existsSync(file) || !lstatSync(file).isFile() || lstatSync(file).size === 0)
      throw new Error(`Release 构建包缺少完整文件：${relative(root, file)}`)
  }
  for (const file of required) requireFile(join(root, file))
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
    throw new Error('Release 构建包的命令入口或服务端预检查失败，保留当前管理台版本')
  }
  return root
}
