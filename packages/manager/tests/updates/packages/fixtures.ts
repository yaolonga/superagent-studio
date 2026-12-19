import { gzipSync } from 'node:zlib'

export interface TarFixtureEntry {
  name: string
  content?: string | Buffer
  kind?: string
  mode?: number
  prefix?: string
}

export function tarFixture(entries: TarFixtureEntry[], ending = Buffer.alloc(1024)): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content ?? '')
    const header = Buffer.alloc(512)
    header.write(entry.name, 0, 100)
    header.write(`${(entry.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 8)
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12)
    header.fill(32, 148, 156)
    header[156] = (entry.kind ?? '0').charCodeAt(0)
    header.write('ustar\0', 257, 6)
    if (entry.prefix) header.write(entry.prefix, 345, 155)
    const sum = header.reduce((total, byte) => total + byte, 0)
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8)
    blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, ending]))
}

export function paxRecord(key: string, value: string): string {
  const line = `${key}=${value}\n`
  let length = Buffer.byteLength(line) + 2
  while (length !== Buffer.byteLength(`${length} ${line}`)) length = Buffer.byteLength(`${length} ${line}`)
  return `${length} ${line}`
}
