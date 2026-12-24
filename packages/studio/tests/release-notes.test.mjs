import assert from 'node:assert/strict'
import test from 'node:test'
import { extractReleaseNotes, formatReleaseNotes } from '../scripts/release-notes.mjs'

test('extracts only the requested Changesets version section', () => {
  const text = '# Changelog\n\n## 2.1.0\n\n### Minor Changes\n\n- New work.\n\n## 2.0.0\n\n- Old work.\n'
  assert.equal(extractReleaseNotes(text, '2.1.0'), '### Minor Changes\n\n- New work.')
})

test('formats Changesets sections into Chinese grouped release notes without commit hashes', () => {
  const body = [
    '### Minor Changes',
    '- e3ee839: [新功能][执行器] 支持只读查看节点管理页。',
    '- d8b2c86: 新增端口转发设置。',
    '### Patch Changes',
    '- 3c4043b: 修正关闭会话原因。',
    '- 91dc3bd: 减少工作区库存轮询频率。',
    '- Updated dependencies [abcdef1]:',
  ].join('\n')
  const formatted = formatReleaseNotes(body)
  assert.match(formatted, /### 新功能/)
  assert.match(formatted, /#### 执行器/)
  assert.match(formatted, /- 支持只读查看节点管理页。/)
  assert.match(formatted, /- 新增端口转发设置。/)
  assert.match(formatted, /### 性能改进/)
  assert.match(formatted, /### 错误修复/)
  assert.doesNotMatch(formatted, /e3ee839/)
  assert.doesNotMatch(formatted, /Updated dependencies/)
})

test('rejects missing and empty version notes', () => {
  assert.throws(() => extractReleaseNotes('## 2.0.0\n\n- Old.', '2.1.0'), /找不到版本/)
  assert.throws(() => extractReleaseNotes('## 2.1.0\n\n## 2.0.0\n- Old.', '2.1.0'), /更新说明为空/)
})
