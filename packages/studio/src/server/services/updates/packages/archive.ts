import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'

const MAX_EXPANDED = 256 * 1024 * 1024
const MAX_ENTRIES = 10_000
const text = (buffer: Buffer, start: number, size: number) =>
  buffer.subarray(start, start + size).toString('utf8').split('\0')[0]

export interface PackageArchiveFile {
  /** 已去掉 package/ 的、经过跨平台路径校验的普通文件名。 */
  path: string
  data: Buffer
  mode: number
}

function octal(buffer: Buffer, start: number, size: number): number {
  const value = text(buffer, start, size).trim()
  if (!/^[0-7]*$/.test(value)) throw new Error('Release 压缩包包含非法 tar 数值')
  const result = value ? Number.parseInt(value, 8) : 0
  if (!Number.isSafeInteger(result)) throw new Error('Release 压缩包的文件大小不合法')
  return result
}

function safePath(name: string, directory: boolean): string {
  const normalized = directory ? name.replace(/\/$/, '') : name
  const parts = normalized.split('/')
  if (parts.shift() !== 'package' || (!directory && !parts.length) ||
    parts.some(part => !part || part === '.' || part === '..' || /[\x00-\x1f\x7f\\:*?"<>|]/.test(part) ||
      /[. ]$/.test(part) || part.toLowerCase() === '.git' ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))
    throw new Error('Release 压缩包包含越界或非法路径')
  return parts.join('/')
}

function paxPath(data: Buffer): string | undefined {
  let cursor = 0
  let path: string | undefined
  while (cursor < data.length) {
    const space = data.indexOf(32, cursor)
    const rawLength = data.subarray(cursor, space).toString()
    const length = Number(rawLength)
    if (space <= cursor || !/^\d+$/.test(rawLength) || !Number.isSafeInteger(length) ||
      length <= space - cursor + 1 || cursor + length > data.length || data[cursor + length - 1] !== 10)
      throw new Error('Release 压缩包 PAX 头损坏')
    const line = data.subarray(space + 1, cursor + length - 1).toString('utf8')
    if (line.startsWith('path=')) {
      if (path !== undefined) throw new Error('Release 压缩包 PAX 路径重复')
      path = line.slice(5)
    }
    if (/^(?:linkpath|size)=/.test(line)) throw new Error('Release 压缩包 PAX 字段不受支持')
    cursor += length
  }
  return path
}

/** 先完整校验再返回文件；调用者不必把未经校验的 tar 交给外部解压器。 */
export function readPackageArchive(bytes: Buffer, layout: 'npm' | 'runtime' = 'npm'): PackageArchiveFile[] {
  const tar = gunzipSync(bytes, { maxOutputLength: MAX_EXPANDED })
  const files: PackageArchiveFile[] = []
  const kinds = new Map<string, 'file' | 'directory'>()
  const explicit = new Set<string>()
  let cursor = 0
  let pendingPath: string | undefined
  let count = 0
  let ended = false
  while (cursor + 512 <= tar.length) {
    const header = tar.subarray(cursor, cursor + 512)
    if (header.every(byte => byte === 0)) {
      if (pendingPath !== undefined || tar.subarray(cursor).some(byte => byte !== 0))
        throw new Error('Release 压缩包结束记录不合法')
      ended = true
      break
    }
    if (++count > MAX_ENTRIES) throw new Error('Release 压缩包文件数量超过上限')
    let checksum = 0
    for (let i = 0; i < header.length; i++) checksum += i >= 148 && i < 156 ? 32 : header[i]
    if (checksum !== octal(header, 148, 8)) throw new Error('Release 压缩包 tar 头校验失败')
    const size = octal(header, 124, 12)
    const start = cursor + 512
    const next = start + Math.ceil(size / 512) * 512
    if (next > tar.length) throw new Error('Release 压缩包已截断')
    const prefix = text(header, 345, 155)
    const name = prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100)
    const kind = String.fromCharCode(header[156] || 48)
    const data = tar.subarray(start, start + size)
    if (kind === 'x' || kind === 'L') {
      const path = kind === 'x' ? paxPath(data) : text(data, 0, data.length).replace(/\n$/, '')
      if (path !== undefined) {
        if (pendingPath !== undefined) throw new Error('Release 压缩包包含重复扩展路径')
        pendingPath = path
      }
    } else if (kind === 'g') {
      if (paxPath(data) !== undefined) throw new Error('Release 压缩包不允许全局 PAX 路径')
    } else if (kind === '5' || kind === '0') {
      const directory = kind === '5'
      const raw = pendingPath ?? name
      const path = layout === 'npm'
        ? safePath(raw, directory)
        : safePath(directory && (raw === '.' || raw === './') ? 'package' : `package/${raw.replace(/^\.\//, '')}`, directory)
      if (layout === 'runtime' && /^(?:\.artifacts|\.studio-bundle\.json)(?:\/|$)/i.test(path))
        throw new Error('SuperAgent 随包包含运行状态保留路径')
      pendingPath = undefined
      const key = path.toLowerCase()
      if (explicit.has(key)) throw new Error('Release 压缩包含重复文件或目录')
      explicit.add(key)
      if (kinds.has(key) && (!directory || kinds.get(key) !== 'directory'))
        throw new Error('Release 压缩包文件与目录冲突')
      const parts = key.split('/').filter(Boolean)
      parts.pop()
      while (parts.length) {
        const parent = parts.join('/')
        if (kinds.get(parent) === 'file') throw new Error('Release 压缩包文件与目录冲突')
        kinds.set(parent, 'directory')
        parts.pop()
      }
      kinds.set(key, directory ? 'directory' : 'file')
      if (!directory) files.push({ path, data, mode: 0o600 | (octal(header, 100, 8) & 0o111) })
      else if (size !== 0) throw new Error('Release 压缩包目录包含文件内容')
    } else throw new Error('Release 压缩包不允许链接或特殊文件')
    cursor = next
  }
  if (!ended) throw new Error('Release 压缩包已截断或缺少结束记录')
  if (!files.length) throw new Error('Release 压缩包没有文件')
  return files
}

/** destination 必须是本轮新建的空目录；不会覆盖或跟随已有链接。 */
export function unpackPackageArchive(bytes: Buffer, destination: string): void {
  const files = readPackageArchive(bytes)
  if (existsSync(destination)) {
    if (!lstatSync(destination).isDirectory() || lstatSync(destination).isSymbolicLink() || readdirSync(destination).length)
      throw new Error('更新任务的隔离目录已经存在或不为空，拒绝覆盖')
  } else mkdirSync(destination, { recursive: true, mode: 0o700 })
  for (const file of files) {
    const target = join(destination, 'package', ...file.path.split('/'))
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileSync(target, file.data, { flag: 'wx', mode: file.mode })
  }
}
