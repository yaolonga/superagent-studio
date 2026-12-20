/**
 * Pure-Node archive extraction for uploaded plugins (.zip / .tar.gz / .tgz).
 * Checks every entry against path traversal, caps entry count and total bytes.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { gunzipSync, inflateRawSync } from 'node:zlib'

const MAX_ENTRIES = 20_000
const MAX_TOTAL_BYTES = 512 * 1024 * 1024

interface ExtractStats {
  files: number
  total: number
}

function safeJoin(dest: string, name: string): string | undefined {
  const cleaned = String(name).replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleaned || cleaned.endsWith('/')) return undefined
  const base = resolve(dest)
  const target = resolve(base, cleaned)
  if (!target.startsWith(base + sep)) throw new Error(`压缩包里有越界路径：${name}`)
  return target
}

function writeEntry(dest: string, name: string, data: Buffer, stats: ExtractStats, maxTotalBytes = MAX_TOTAL_BYTES): void {
  const target = safeJoin(dest, name)
  if (!target) return
  stats.total += data.length
  if (stats.total > maxTotalBytes) throw new Error('解压后体积超过上限')
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, data)
  stats.files++
}

const readString = (buffer: Buffer, offset: number, length: number): string => {
  const slice = buffer.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
}

const readOctal = (buffer: Buffer, offset: number, length: number): number => {
  const text = readString(buffer, offset, length).trim()
  return text ? Number.parseInt(text, 8) : 0
}

function extractTar(buffer: Buffer, dest: string, stats: ExtractStats): void {
  let offset = 0
  let pendingName: string | undefined
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const type = String.fromCharCode(header[156] || 48)
    const size = readOctal(header, 124, 12)
    const prefix = readString(header, 345, 155)
    const name = prefix ? `${prefix}/${readString(header, 0, 100)}` : readString(header, 0, 100)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    const data = buffer.subarray(dataStart, dataEnd)

    if (type === 'L') pendingName = readString(data, 0, data.length)
    else if (type === 'x' || type === 'g') {
      /* pax / global header: skip */
    } else if (type === '0' || type === '\0' || type === '7') {
      writeEntry(dest, pendingName ?? name, Buffer.from(data), stats)
      pendingName = undefined
      if (stats.files > MAX_ENTRIES) throw new Error('压缩包内文件数超过上限')
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
}

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50

function findEndOfCentralDirectory(buffer: Buffer): number {
  const min = Math.max(0, buffer.length - 65_557)
  for (let index = buffer.length - 22; index >= min; index--) {
    if (buffer.readUInt32LE(index) === EOCD) return index
  }
  return -1
}

function extractZip(
  buffer: Buffer,
  dest: string,
  stats: ExtractStats,
  limits: { maxEntries: number; maxTotalBytes: number } = { maxEntries: MAX_ENTRIES, maxTotalBytes: MAX_TOTAL_BYTES },
): void {
  const eocd = findEndOfCentralDirectory(buffer)
  if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到中央目录）')
  const total = buffer.readUInt16LE(eocd + 10)
  const directoryOffset = buffer.readUInt32LE(eocd + 16)
  if (total > limits.maxEntries) throw new Error(`压缩包内文件数超过上限（${limits.maxEntries}）`)

  let cursor = directoryOffset
  for (let index = 0; index < total; index++) {
    if (buffer.readUInt32LE(cursor) !== CENTRAL) break
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const externalAttr = buffer.readUInt32LE(cursor + 38)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength

    const posixMode = (externalAttr >>> 16) & 0o170000
    if (posixMode === 0o120000) throw new Error(`压缩包内不允许包含软链接：${name}`)
    if (name.endsWith('/')) continue
    if (buffer.readUInt32LE(localOffset) !== LOCAL) throw new Error(`zip 条目头损坏：${name}`)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)

    let content: Buffer
    if (method === 0) content = Buffer.from(raw)
    else if (method === 8) {
      const remaining = limits.maxTotalBytes - stats.total
      if (remaining <= 0) throw new Error('解压后体积超过上限')
      content = inflateRawSync(raw, { maxOutputLength: remaining })
    } else throw new Error(`不支持的 zip 压缩方式 ${method}：${name}`)

    if (uncompressedSize && content.length !== uncompressedSize) {
      throw new Error(`zip 条目解压后大小不符：${name}`)
    }
    if (stats.total + content.length > limits.maxTotalBytes) {
      throw new Error('解压后体积超过上限')
    }
    writeEntry(dest, name, content, stats, limits.maxTotalBytes)
  }
}

export function extractArchive(
  buffer: Buffer,
  filename: string,
  dest: string,
  limits?: { maxEntries?: number; maxTotalBytes?: number },
) {
  if (!buffer?.length) throw new Error('没有收到文件内容')
  mkdirSync(dest, { recursive: true })
  const stats: ExtractStats = { files: 0, total: 0 }
  const resolvedLimits = {
    maxEntries: limits?.maxEntries ?? MAX_ENTRIES,
    maxTotalBytes: limits?.maxTotalBytes ?? MAX_TOTAL_BYTES,
  }

  const isGzip = buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b
  const isZip = buffer.length > 4 && buffer.readUInt32LE(0) === 0x04034b50

  if (isZip) extractZip(buffer, dest, stats, resolvedLimits)
  else if (isGzip) {
    if (limits?.maxEntries || limits?.maxTotalBytes) {
      throw new Error('当前操作仅支持 .zip / .skill 压缩包')
    }
    extractTar(gunzipSync(buffer, { maxOutputLength: resolvedLimits.maxTotalBytes }), dest, stats)
  } else throw new Error('只支持 .zip / .skill 与 .tar.gz/.tgz（其他格式请先打包）')

  if (!stats.files) throw new Error('压缩包里没有文件')
  const manifest = existsSync(join(dest, 'package.json'))
  return {
    format: isZip ? 'zip' : 'tar.gz',
    files: stats.files,
    bytes: stats.total,
    rootManifest: manifest,
    name: filename,
  }
}
