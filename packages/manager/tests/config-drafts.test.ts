import { describe, expect, it, vi } from 'vitest'
import { DraftResource } from '../src/web/components/profile-config/draft-resource'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('配置分区草稿与读取保护', () => {
  it('首次读取失败不会把默认空值变成可保存配置；重试成功后才允许保存', async () => {
    const read = vi.fn<() => Promise<string[]>>()
      .mockRejectedValueOnce(new Error('读取暂时失败'))
      .mockResolvedValueOnce([])
    const resource = new DraftResource<string[]>([], read)
    expect(resource.canSave).toBe(false)
    expect(await resource.reload()).toBe(false)
    expect(resource.getSnapshot()).toMatchObject({ loaded: false, value: [], error: '读取暂时失败' })
    expect(resource.canSave).toBe(false)
    expect(await resource.reload()).toBe(true)
    expect(resource.getSnapshot()).toMatchObject({ loaded: true, value: [], error: '' })
    expect(resource.canSave).toBe(true)
  })

  it('重载失败保留已读取内容及未保存输入，并禁止把旧状态当作最新配置保存', async () => {
    const read = vi.fn<() => Promise<string[]>>().mockResolvedValueOnce(['saved']).mockRejectedValueOnce(new Error('离线'))
    const resource = new DraftResource<string[]>([], read)
    await resource.reload()
    resource.edit(['draft'])
    await resource.reload()
    expect(resource.getSnapshot()).toMatchObject({ value: ['draft'], saved: ['saved'], dirty: true, error: '离线' })
    expect(resource.canSave).toBe(false)
  })

  it('服务端未改变时重载保留草稿；服务端发生变化时保留草稿并要求显式重新读取', async () => {
    const read = vi.fn<() => Promise<string[]>>()
      .mockResolvedValueOnce(['saved']).mockResolvedValueOnce(['saved'])
      .mockResolvedValueOnce(['other-editor']).mockResolvedValueOnce(['other-editor'])
      .mockResolvedValueOnce(['other-editor'])
    const resource = new DraftResource<string[]>([], read)
    await resource.reload()
    resource.edit(['draft'])
    await resource.reload()
    expect(resource.getSnapshot()).toMatchObject({ value: ['draft'], changedOnServer: false })
    expect(resource.canSave).toBe(true)
    await resource.reload()
    expect(resource.getSnapshot()).toMatchObject({ value: ['draft'], saved: ['other-editor'], changedOnServer: true })
    expect(resource.canSave).toBe(false)
    await resource.reload()
    expect(resource.canSave).toBe(false)
    await resource.reload(true)
    expect(resource.getSnapshot()).toMatchObject({ value: ['other-editor'], dirty: false, changedOnServer: false })
  })

  it('保存技能分区后，MCP 分区的草稿和读取基准保持不变', async () => {
    const skills = new DraftResource<string[]>([], async () => ['skill-a'])
    const mcps = new DraftResource<string[]>([], async () => ['mcp-a'])
    await Promise.all([skills.reload(), mcps.reload()])
    mcps.edit(['mcp-draft'])
    const mcpBefore = mcps.getSnapshot()
    skills.markSaved(['skill-a'])
    await skills.reload()
    expect(mcps.getSnapshot()).toBe(mcpBefore)
    expect(mcps.getSnapshot()).toMatchObject({ value: ['mcp-draft'], saved: ['mcp-a'], dirty: true })
  })

  it('后发读取先完成时，先发读取的迟到结果不能覆盖新数据', async () => {
    const first = deferred<string[]>(), second = deferred<string[]>()
    const read = vi.fn<() => Promise<string[]>>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const resource = new DraftResource<string[]>([], read)
    const old = resource.reload(), current = resource.reload()
    second.resolve(['new'])
    expect(await current).toBe(true)
    first.resolve(['old'])
    expect(await old).toBe(false)
    expect(resource.getSnapshot().value).toEqual(['new'])
  })

  it('离开项目后丢弃迟到成功与失败，不通知已卸载订阅', async () => {
    const pending = deferred<string[]>(), listener = vi.fn()
    const resource = new DraftResource<string[]>([], () => pending.promise)
    resource.subscribe(listener)
    const loading = resource.reload()
    listener.mockClear()
    resource.dispose()
    pending.resolve(['wrong-project'])
    expect(await loading).toBe(false)
    expect(listener).not.toHaveBeenCalled()
    expect(resource.getSnapshot().loaded).toBe(false)
  })

  it('保存提交成功会使更早的读取失效，并保留提交后新增的输入', async () => {
    const stale = deferred<string[]>()
    const read = vi.fn<() => Promise<string[]>>().mockResolvedValueOnce(['old']).mockReturnValueOnce(stale.promise)
    const resource = new DraftResource<string[]>([], read)
    await resource.reload()
    resource.edit(['submitted'])
    const earlier = resource.reload()
    resource.edit(['next-draft'])
    resource.markSaved(['submitted'])
    stale.resolve(['old'])
    expect(await earlier).toBe(false)
    expect(resource.getSnapshot()).toMatchObject({ value: ['next-draft'], saved: ['submitted'], dirty: true })
  })

  it('仅更新目录等元数据不会制造草稿冲突，重载时保留可编辑字段', async () => {
    const read = vi.fn<() => Promise<{ ids: string[]; catalog: string[] }>>()
      .mockResolvedValueOnce({ ids: ['a'], catalog: ['a'] })
      .mockResolvedValueOnce({ ids: ['a'], catalog: ['a', 'b'] })
    const resource = new DraftResource({ ids: [] as string[], catalog: [] as string[] }, read, {
      compare: value => value.ids,
      preserve: (server, draft) => ({ ...server, ids: draft.ids }),
    })
    await resource.reload()
    resource.edit(value => ({ ...value, ids: ['b'] }))
    await resource.reload()
    expect(resource.getSnapshot()).toMatchObject({ value: { ids: ['b'], catalog: ['a', 'b'] }, changedOnServer: false })
  })
})
