import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_RELEASE_WORKFLOW,
  applyManagedReleaseSection,
  extractManagedReleaseSection,
  normalizeReleaseWorkflow,
  renderReleaseWorkflow,
} from '../../src/shared/release-workflow.js'

// 模板服务只接入隔离 TEMP 文件系统，不加载实际 runtime/profile 或凭据。
const sandbox = vi.hoisted(() => ({ directory: '' }))
vi.mock('../../src/server/infra/exec.js', () => ({
  PATHS: {
    get templatesDir() {
      return sandbox.directory
    },
  },
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  rtMkdir: (directory: string) => mkdirSync(directory, { recursive: true }),
  rtListDir: (directory: string) => readdirSync(directory, { withFileTypes: true }),
  rtReadJson: (file: string) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null),
  rtWriteText: (file: string, text: string) => writeFileSync(file, text),
  rtExists: (file: string) => existsSync(file),
  rtRemoveFileSync: (file: string) => rmSync(file),
}))
import {
  BUILTIN_TEMPLATES,
  applyManagedDeliverySection,
  getTemplate,
  listTemplates,
  saveTemplate,
} from '../../src/server/services/templates.js'

sandbox.directory = mkdtempSync(join(tmpdir(), 'release-workflow-'))
afterAll(() => rmSync(sandbox.directory, { recursive: true, force: true }))

describe('发布流程配置契约', () => {
  it('旧记录默认禁用，开发分支按模板继承，返回值不共用可变命令数组', () => {
    expect(normalizeReleaseWorkflow(undefined)).toEqual(DEFAULT_RELEASE_WORKFLOW)
    expect(normalizeReleaseWorkflow(undefined, 'integration')).toMatchObject({
      enabled: false,
      developmentBranch: 'integration',
      releaseBranch: 'master',
    })
    expect(normalizeReleaseWorkflow(undefined, 'master').enabled).toBe(false)
    expect(normalizeReleaseWorkflow(undefined, 'HEAD')).toMatchObject({
      enabled: false,
      developmentBranch: 'dev',
    })
    const first = normalizeReleaseWorkflow(undefined)
    first.checkCommands.push('npm test')
    expect(normalizeReleaseWorkflow(undefined).checkCommands).toEqual([])
    expect(DEFAULT_RELEASE_WORKFLOW.checkCommands).toEqual([])
  })

  it('支持部分配置、修剪引用和命令并保留显式 false', () => {
    expect(
      normalizeReleaseWorkflow({
        enabled: true,
        developmentBranch: ' dev ',
        checkCommands: [' npm test '],
        requireConfirmation: false,
        createRelease: false,
        createHistoryBranch: false,
      }),
    ).toEqual({
      ...DEFAULT_RELEASE_WORKFLOW,
      enabled: true,
      checkCommands: ['npm test'],
      requireConfirmation: false,
      createRelease: false,
      createHistoryBranch: false,
    })
  })

  it.each([
    null,
    [],
    'true',
    { enabled: 'true' },
    { requireConfirmation: 1 },
    { createRelease: null },
    { createHistoryBranch: 'false' },
    { versionStrategy: 'minor' },
    { mergeMode: 'force' },
    { checkCommands: 'npm test' },
    { checkCommands: [''] },
    { checkCommands: [123] },
    { checkCommands: ['echo a\necho b'] },
    { checkCommands: ['a'.repeat(2001)] },
    { checkCommands: Array(21).fill('npm test') },
    { unexpected: true },
    { developmentBranch: '' },
    { developmentBranch: '-dev' },
    { developmentBranch: '../dev' },
    { developmentBranch: 'HEAD' },
    { releaseBranch: 'HEAD' },
    { developmentBranch: 'feature//test' },
    { developmentBranch: 'dev.lock' },
    { releaseBranch: 'refs/heads/main' },
    { releaseBranch: 'main.' },
    { releaseBranch: 'main@{1}' },
    { releaseBranch: 'x'.repeat(201) },
    { enabled: true, developmentBranch: 'master' },
    { tagPattern: 'v1.0' },
    { tagPattern: '{version}-{version}' },
    { tagPattern: '{other}-{version}' },
    { tagPattern: 'v{version}\n' + 'suffix' },
    { historyBranchPattern: '.hidden/{version}' },
    { historyBranchPattern: 'release/{version}.lock' },
  ])('拒绝非法类型、Git 引用、长度和占位符：%j', (raw) => {
    expect(() => normalizeReleaseWorkflow(raw)).toThrow('发布流程')
  })
})

describe('发布提示词', () => {
  it('禁用为空，启用规则包含原始请求、固定SHA、失败停止、绑定确认、远端恢复且区分部署', () => {
    expect(renderReleaseWorkflow(normalizeReleaseWorkflow(undefined))).toBe('')
    const prompt = renderReleaseWorkflow(
      normalizeReleaseWorkflow({ enabled: true, checkCommands: ['npm test', 'npm run build'] }),
    )
    for (const fragment of [
      '原始 IM/来源消息',
      '完整提交 SHA',
      '任一检查失败',
      '确认必须绑定该版本与这些 SHA',
      '总管负责协调，工单主 Worker 负责核验与最终发布步骤',
      '不能假定继承此规则，不得凭转述扩大授权',
      '独立发布 PR',
      '不绕过 shim',
      '缺失且仍获授权',
      '绝不覆盖',
      '创建 tag 本身不等于创建 Release',
      'history/{version}',
      'tag 与平台 Release 均不等于部署',
      '    npm test',
      '    npm run build',
    ]) {
      expect(prompt).toContain(fragment)
    }
  })

  it('准确呈现 patch、手工合并和关闭可选步骤，并保留授权边界', () => {
    const prompt = renderReleaseWorkflow(
      normalizeReleaseWorkflow({
        enabled: true,
        versionStrategy: 'patch',
        mergeMode: 'manual',
        requireConfirmation: false,
        createRelease: false,
        createHistoryBranch: false,
      }),
    )
    expect(prompt).toContain('最新正式远端版本提出补丁号递增候选')
    expect(prompt).toContain('等待人类执行合并；不自行合并')
    expect(prompt).toContain('配置本身不授权合并或推送')
    expect(prompt).toContain('本流程不创建平台 Release')
    expect(prompt).toContain('本流程不创建历史版本分支')
    expect(prompt).not.toContain('按 history/{version} 创建')
  })
})

describe('独立发布 managed 段', () => {
  const start = '<!-- dsh-sam:release-workflow:start -->'
  const end = '<!-- dsh-sam:release-workflow:end -->'

  it('添加、替换与禁用均逐字保留手工和 template-delivery 段', () => {
    const manual = '手工行保留尾空格  \n\n\n开发段\n'
    const development = applyManagedDeliverySection(manual, '日常开发约束')
    const withRelease = applyManagedReleaseSection(development, '发布第一版')
    expect(withRelease.startsWith(development)).toBe(true)
    expect(extractManagedReleaseSection(withRelease)).toBe('发布第一版')
    const replaced = applyManagedReleaseSection(withRelease, '发布第二版')
    expect(replaced).toBe(withRelease.replace('发布第一版', '发布第二版'))
    expect(applyManagedReleaseSection(replaced, '发布第二版')).toBe(replaced)
    expect(applyManagedReleaseSection(replaced, '')).toBe(
      withRelease.replace(`${start}\n发布第一版\n${end}`, ''),
    )
    expect(applyManagedReleaseSection(development, '')).toBe(development)
    expect(extractManagedReleaseSection(development)).toBeNull()
  })

  it.each([`${start}\nmissing`, `${end}`, `${end}\n${start}`, `${start}a${end}${start}b${end}`])(
    '拒绝损坏或重复标记而不吞正文',
    (current) => {
      expect(() => applyManagedReleaseSection(current, 'new')).toThrow('标记')
      expect(() => extractManagedReleaseSection(current)).toThrow('标记')
    },
  )
  it('拒绝正文嵌入控制标记', () => {
    expect(() => applyManagedReleaseSection('手工内容', start)).toThrow('正文')
  })
})

describe('模板归一化与发布配置持久化', () => {
  it('所有内置模板默认禁用，Gitflow 开发规则明确发布例外不等于授权', () => {
    for (const template of BUILTIN_TEMPLATES) expect(template.releaseWorkflow?.enabled).toBe(false)
    for (const id of ['gitflow-dev', 'gitflow-strict']) {
      const template = getTemplate(id)
      expect(template.releaseWorkflow).toMatchObject({
        developmentBranch: 'dev',
        releaseBranch: 'master',
        enabled: false,
      })
      expect(template.promptOverrides.delivery).toContain('日常开发')
      expect(template.promptOverrides.delivery).toContain('缺失该段不授权向发布分支合并')
    }
  })

  it('旧自定义模板继承开发基线但不自动启用，新配置真实保存后可回读', () => {
    writeFileSync(
      join(sandbox.directory, 'legacy.json'),
      JSON.stringify({ id: 'legacy', name: '旧模板', workflow: { baseBranch: 'integration' } }),
    )
    expect(listTemplates().find((template) => template.id === 'legacy')?.releaseWorkflow).toMatchObject({
      enabled: false,
      developmentBranch: 'integration',
    })
    const releaseWorkflow = normalizeReleaseWorkflow({
      enabled: true,
      developmentBranch: 'integration',
      releaseBranch: 'main',
      checkCommands: ['npm test'],
    })
    const saved = saveTemplate({
      id: 'release-test',
      name: '发布模板',
      workflow: { baseBranch: 'integration', branchPrefix: 'feature', linkNodeModules: false },
      releaseWorkflow,
    })
    expect(saved.releaseWorkflow).toEqual(releaseWorkflow)
    expect(getTemplate('release-test').releaseWorkflow).toEqual(releaseWorkflow)
    expect(
      JSON.parse(readFileSync(join(sandbox.directory, 'release-test.json'), 'utf8')).releaseWorkflow,
    ).toEqual(releaseWorkflow)
  })

  it('复制内置模板保留发布默认，非法发布配置保存失败且不创建文件', () => {
    const original = getTemplate('gitflow-dev')
    const saved = saveTemplate({ ...original, id: 'copied-gitflow', builtin: false })
    expect(saved.releaseWorkflow).toEqual(original.releaseWorkflow)
    expect(() =>
      saveTemplate({ id: 'invalid-release', releaseWorkflow: { enabled: 'true' } as never }),
    ).toThrow('发布流程')
    expect(existsSync(join(sandbox.directory, 'invalid-release.json'))).toBe(false)
  })
})
