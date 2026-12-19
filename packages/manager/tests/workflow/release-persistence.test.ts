import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeReleaseProject } from '../../src/server/services/release/persistence.js'

const disk = vi.hoisted(() => ({ root: '', failWrite: false }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, renameSync: vi.fn(actual.renameSync) }
})
vi.mock('../../src/server/infra/exec.js', () => ({ PROJECTS: '/TEST/projects' }))
vi.mock('../../src/server/infra/runtime.js', () => {
  const local = (file: string) => {
    if (!file.startsWith('/TEST/projects/')) throw new Error('仅允许隔离测试路径')
    return join(disk.root, ...file.slice('/TEST/projects/'.length).split('/'))
  }
  return {
    toHostPath: local,
    rtExists: (file: string) => existsSync(local(file)),
    rtRemoveFileSync: (file: string) => rmSync(local(file)),
    rtWriteText: (file: string, text: string, mode?: number) => {
      if (disk.failWrite) {
        writeFileSync(local(file), 'partial')
        throw new Error('模拟磁盘写入失败')
      }
      writeFileSync(local(file), text, { mode })
    },
  }
})

beforeEach(() => {
  disk.root = mkdtempSync(join(tmpdir(), 'release-project-write-'))
  disk.failWrite = false
  mkdirSync(join(disk.root, 'demo'))
  writeFileSync(join(disk.root, 'demo', 'project.json'), '{"name":"demo","alias":"旧配置"}\n')
})
afterEach(() => {
  vi.mocked(renameSync).mockReset()
  rmSync(disk.root, { recursive: true, force: true })
})

describe('发布元数据原子保存', () => {
  it('同目录临时文件完整写入后原子替换，成功不留临时文件', () => {
    const target = join(disk.root, 'demo', 'project.json')
    const actualRename = vi.mocked(renameSync).getMockImplementation()!
    vi.mocked(renameSync).mockImplementationOnce((from, to) => {
      expect(dirname(String(from))).toBe(dirname(target))
      expect(String(from)).toMatch(/project\.json\.release-[\da-f-]+\.tmp$/)
      expect(to).toBe(target)
      expect(JSON.parse(readFileSync(from, 'utf8'))).toMatchObject({ alias: '新配置' })
      expect(JSON.parse(readFileSync(to, 'utf8'))).toMatchObject({ alias: '旧配置' })
      actualRename(from, to)
    })
    writeReleaseProject('demo', { alias: '新配置' })
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ alias: '新配置' })
    expect(readdirSync(dirname(target))).toEqual(['project.json'])
  })

  it('临时文件部分写入失败不截断旧 project，且只清理自己的临时文件', () => {
    const directory = join(disk.root, 'demo')
    const target = join(directory, 'project.json')
    const before = readFileSync(target, 'utf8')
    writeFileSync(join(directory, 'project.json.release-other.tmp'), '保留其它操作')
    disk.failWrite = true
    expect(() => writeReleaseProject('demo', { alias: '新配置' })).toThrow('模拟磁盘写入失败')
    expect(readFileSync(target, 'utf8')).toBe(before)
    expect(readdirSync(directory).sort()).toEqual(['project.json', 'project.json.release-other.tmp'])
  })

  it.each(['EACCES', 'EXDEV'])('原子替换失败 %s 保全旧 project 且不退化为直接覆盖', (code) => {
    const directory = join(disk.root, 'demo')
    const target = join(directory, 'project.json')
    const before = readFileSync(target, 'utf8')
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error(code), { code })
    })
    expect(() => writeReleaseProject('demo', { alias: '新配置' })).toThrow(code)
    expect(readFileSync(target, 'utf8')).toBe(before)
    expect(readdirSync(directory)).toEqual(['project.json'])
  })
})
