import { describe, expect, it } from 'vitest'
import { groupChangelogEntries, parseReleaseNotes } from '@web/pages/env-updates/changelog-parser'

describe('更新日志解析与分组', () => {
  it('解析中文 [类型][模块] 格式及 Changesets 英文格式并剥离哈希', () => {
    const parsed = parseReleaseNotes(
      [
        '### Minor Changes',
        '- e3ee839: [新功能][执行器] 支持只读 AgentHost 节点管理页。',
        '- d8b2c86: 新增端口转发设置。',
        '### Patch Changes',
        '- 3c4043b: 修正 AgentHost 关闭原因。',
        '- 272ec0b: 减少工作区轮询频率。',
        '- Updated dependencies [1234567]:',
      ].join('\n'),
      'v0.4.0',
    )
    expect(parsed.hasOnlyCompareLink).toBe(false)
    expect(parsed.entries.every((e) => !/e3ee839|d8b2c86|3c4043b/.test(e.text))).toBe(true)
    const groups = groupChangelogEntries(parsed.entries)
    expect(groups.map((g) => g.label)).toEqual(['新功能', '性能改进', '错误修复'])
    expect(groups[0]!.modules.some((m) => m.module === '执行器')).toBe(true)
  })

  it('识别仅有 Full Changelog 链接的旧版本说明', () => {
    const parsed = parseReleaseNotes('**Full Changelog**: https://github.com/org/repo/compare/v0.3.0...v0.4.0')
    expect(parsed.entries).toHaveLength(0)
    expect(parsed.hasOnlyCompareLink).toBe(true)
    expect(parsed.compareUrl).toBe('https://github.com/org/repo/compare/v0.3.0...v0.4.0')
  })
})
