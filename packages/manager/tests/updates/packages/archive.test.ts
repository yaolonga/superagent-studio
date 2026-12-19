import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { readPackageArchive, unpackPackageArchive } from '../../../src/server/services/updates/packages/archive.js'
import { paxRecord, tarFixture } from './fixtures.js'

const roots: string[] = []
const temp = () => {
  const root = mkdtempSync(join(tmpdir(), 'release-archive-test-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('预构建 npm 归档的统一解析', () => {
  it('读取普通文件、USTAR prefix与脚本执行位，清除setuid和组写权限', () => {
    const archive = tarFixture([
      { name: 'package/', kind: '5' },
      { name: 'package/package.json', content: '{}' },
      { name: 'dsh-superagent', prefix: 'package/scripts', content: '#!/bin/sh\n', mode: 0o6777 },
    ])
    const files = readPackageArchive(archive)
    expect(files.map(file => file.path)).toEqual(['package.json', 'scripts/dsh-superagent'])
    expect(files[1].mode).toBe(0o711)
    const root = temp()
    unpackPackageArchive(archive, root)
    expect(readFileSync(join(root, 'package/scripts/dsh-superagent'), 'utf8')).toBe('#!/bin/sh\n')
    if (process.platform !== 'win32') expect(statSync(join(root, 'package/scripts/dsh-superagent')).mode & 0o7777).toBe(0o711)
  })

  it('PAX和GNU长文件名只作用于下一条普通文件', () => {
    const archive = tarFixture([
      { name: 'PaxHeader', kind: 'x', content: paxRecord('path', 'package/skills/很长的文件名/SKILL.md') },
      { name: 'placeholder', content: '技能' },
      { name: '././@LongLink', kind: 'L', content: 'package/lib/long-name.js\0' },
      { name: 'placeholder', content: 'export {}' },
      { name: 'package/package.json', content: '{}' },
    ])
    expect(readPackageArchive(archive).map(file => file.path)).toEqual([
      'skills/很长的文件名/SKILL.md', 'lib/long-name.js', 'package.json',
    ])
  })

  it.each([
    '/etc/passwd', 'package/../../outside', 'package/a/../outside', 'package//file',
    'package/./file', 'package/a\\b', 'package/C:drive', 'package/.git/config',
    'package/sub/.GIT/config', 'package/CON', 'package/aux.txt', 'package/LPT1.log',
    'package/a.', 'package/a ', 'package/a\nb', 'other/package.json',
  ])('跨平台危险路径在任何写入之前拒绝：%s', name => {
    const root = temp()
    expect(() => unpackPackageArchive(tarFixture([
      { name: 'package/package.json', content: '{}' }, { name, content: 'danger' },
    ]), root)).toThrow('非法路径')
    expect(existsSync(join(root, 'package'))).toBe(false)
  })

  it.each(['1', '2', '3', '4', '6', 'K'])('拒绝链接和特殊类型%s', kind => {
    expect(() => readPackageArchive(tarFixture([{ name: 'package/lib/index.js', kind }]))).toThrow('不允许链接或特殊文件')
  })

  it.each([
    [{ name: 'package/a', content: 'one' }, { name: 'package/a', content: 'two' }],
    [{ name: 'package/a', content: 'one' }, { name: 'package/A', content: 'two' }],
    [{ name: 'package/a', content: 'one' }, { name: 'package/a/b', content: 'two' }],
    [{ name: 'package/a/b', content: 'one' }, { name: 'package/a', content: 'two' }],
    [{ name: 'package/a/', kind: '5' }, { name: 'package/a', content: 'two' }],
  ])('拒绝重复和文件目录冲突', (...entries) => {
    expect(() => readPackageArchive(tarFixture(entries))).toThrow(/重复|冲突/)
  })

  it('PAX也不能绕过路径校验或重解释大小和链接', () => {
    expect(() => readPackageArchive(tarFixture([
      { name: 'PaxHeader', kind: 'x', content: paxRecord('path', 'package/../outside') },
      { name: 'package/safe', content: 'x' },
    ]))).toThrow('非法路径')
    for (const key of ['linkpath', 'size']) {
      expect(() => readPackageArchive(tarFixture([
        { name: 'PaxHeader', kind: 'x', content: paxRecord(key, '123') },
        { name: 'package/safe', content: 'x' },
      ]))).toThrow('PAX 字段')
    }
  })

  it('损坏头、截断内容、结束标记后的隐藏记录和孤立扩展头均被拒绝', () => {
    const valid = gunzipSync(tarFixture([{ name: 'package/a', content: 'hello' }]))
    const corrupt = Buffer.from(valid)
    corrupt[100] ^= 1
    expect(() => readPackageArchive(gzipSync(corrupt))).toThrow('头校验')
    expect(() => readPackageArchive(gzipSync(valid.subarray(0, 600)))).toThrow('截断')
    expect(() => readPackageArchive(gzipSync(valid.subarray(0, 1024)))).toThrow('结束记录')
    expect(() => readPackageArchive(tarFixture([{ name: 'package/a', content: 'x' }],
      Buffer.concat([Buffer.alloc(512), Buffer.from('hidden')])))).toThrow('结束记录')
    expect(() => readPackageArchive(tarFixture([
      { name: 'PaxHeader', kind: 'x', content: paxRecord('path', 'package/a') },
    ]))).toThrow('结束记录')
  })

  it('超过条目上限的归档不返回可写入内容', () => {
    expect(() => readPackageArchive(tarFixture(Array.from({ length: 10_001 }, (_, index) => ({
      name: `package/file-${index}`, content: '',
    }))))).toThrow('数量超过上限')
  })

  it('拒绝覆盖已有文件以及跟随目标目录的链接', () => {
    const root = temp()
    const outside = temp()
    const archive = tarFixture([{ name: 'package/a', content: 'x' }])
    writeFileSync(join(root, 'keep'), 'unchanged')
    expect(() => unpackPackageArchive(archive, root)).toThrow('拒绝覆盖')
    const link = join(temp(), 'link')
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => unpackPackageArchive(archive, link)).toThrow('拒绝覆盖')
    expect(existsSync(join(outside, 'package'))).toBe(false)
    expect(readFileSync(join(root, 'keep'), 'utf8')).toBe('unchanged')
  })
})
