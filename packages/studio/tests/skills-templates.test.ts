import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { extractArchive } from '../src/server/services/archive.js'
import { redactProfileSkillEnv } from '../src/server/services/skills/bindings.js'
import {
  assertValidSkillId,
  executorSkillSubdir,
  parseSkillFrontmatter,
  rewriteFrontmatterName,
  validateSkillMetaJson,
} from '../src/server/services/skills/catalog.js'
import {
  BUILTIN_TEMPLATES,
  applyManagedDeliverySection,
  assertSafeClonePath,
  buildPrepareCommand,
  renderDeliveryPrompt,
  saveTemplate,
  shellQuote,
} from '../src/server/services/templates.js'
import {
  buildGithubSourceWithBaseBranch,
  resolveProfileRepositoryUrl,
  resolveProfileBaseBranch,
} from '../src/server/services/workflow-apply.js'

function buildMinimalStoredZip(entryName: string, content: string): Buffer {
  const name = Buffer.from(entryName, 'utf8')
  const body = Buffer.from(content, 'utf8')
  const crc = crc32(body)

  const lfh = Buffer.alloc(30 + name.length)
  lfh.writeUInt32LE(0x04034b50, 0)
  lfh.writeUInt16LE(20, 4)
  lfh.writeUInt16LE(0, 8)
  lfh.writeUInt32LE(crc, 14)
  lfh.writeUInt32LE(body.length, 18)
  lfh.writeUInt32LE(body.length, 22)
  lfh.writeUInt16LE(name.length, 26)
  name.copy(lfh, 30)

  const cdh = Buffer.alloc(46 + name.length)
  cdh.writeUInt32LE(0x02014b50, 0)
  cdh.writeUInt16LE(0x031e, 4)
  cdh.writeUInt16LE(20, 6)
  cdh.writeUInt32LE(crc, 16)
  cdh.writeUInt32LE(body.length, 20)
  cdh.writeUInt32LE(body.length, 24)
  cdh.writeUInt16LE(name.length, 28)
  cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38)
  cdh.writeUInt32LE(0, 42)
  name.copy(cdh, 46)

  const cdOffset = lfh.length + body.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cdh.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  return Buffer.concat([lfh, body, cdh, eocd])
}

function buildMinimalZipWithSymlink(): Buffer {
  const name = Buffer.from('evil-link', 'utf8')
  const body = Buffer.from('/etc/passwd', 'utf8')

  const lfh = Buffer.alloc(30 + name.length)
  lfh.writeUInt32LE(0x04034b50, 0)
  lfh.writeUInt16LE(20, 4)
  lfh.writeUInt16LE(0, 8)
  lfh.writeUInt32LE(body.length, 18)
  lfh.writeUInt32LE(body.length, 22)
  lfh.writeUInt16LE(name.length, 26)
  name.copy(lfh, 30)

  const cdh = Buffer.alloc(46 + name.length)
  cdh.writeUInt32LE(0x02014b50, 0)
  cdh.writeUInt16LE(0x031e, 4)
  cdh.writeUInt16LE(20, 6)
  cdh.writeUInt32LE(body.length, 20)
  cdh.writeUInt32LE(body.length, 24)
  cdh.writeUInt16LE(name.length, 28)
  cdh.writeUInt32LE((0o120777 << 16) >>> 0, 38)
  cdh.writeUInt32LE(0, 42)
  name.copy(cdh, 46)

  const cdOffset = lfh.length + body.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cdh.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  return Buffer.concat([lfh, body, cdh, eocd])
}

describe('unified skills library helpers', () => {
  it('validates skill IDs and parses standard YAML frontmatter', () => {
    expect(assertValidSkillId('deploy-docker_v1')).toBe('deploy-docker_v1')
    expect(() => assertValidSkillId('../bad')).toThrow()
    expect(() => assertValidSkillId('BadUpper')).toThrow()

    const parsed = parseSkillFrontmatter(
      '---\nname: deploy-docker\ndescription: "Build and deploy"\n---\n# Body\n',
    )
    expect(parsed).toEqual({ name: 'deploy-docker', description: 'Build and deploy' })

    const rewritten = rewriteFrontmatterName('---\nname: old-id\ndescription: test\n---\n# Hi', 'new-id')
    expect(parseSkillFrontmatter(rewritten).name).toBe('new-id')
  })

  it('validates skill.json env schema and redacts secret values', () => {
    const meta = validateSkillMetaJson(
      {
        id: 'deploy-docker',
        name: 'Docker 发布',
        description: '发布服务',
        env: [
          { key: 'DEPLOY_ENV', label: '环境', type: 'text', required: true },
          { key: 'DEPLOY_TOKEN', label: '令牌', type: 'secret', required: true },
        ],
      },
      'deploy-docker',
      'fallback',
    )
    expect(meta.env).toHaveLength(2)

    const redacted = redactProfileSkillEnv(
      ['deploy-docker'],
      { 'deploy-docker': { DEPLOY_ENV: 'staging', DEPLOY_TOKEN: 'super-secret-value' } },
      [
        {
          id: 'deploy-docker',
          name: 'Docker 发布',
          description: '发布服务',
          env: meta.env ?? [],
          hasScripts: true,
          hasReferences: false,
          hasAssets: false,
          fileCount: 2,
          usedBy: ['proj-a'],
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    )
    expect(redacted.values['deploy-docker'].DEPLOY_ENV).toBe('staging')
    expect(redacted.values['deploy-docker'].DEPLOY_TOKEN).toBe('')
    expect(redacted.configuredSecrets['deploy-docker']).toEqual(['DEPLOY_TOKEN'])
  })

  it('maps executor skill directories correctly and rejects symlink entries in zip archives', () => {
    expect(executorSkillSubdir('dsh')).toBe('.agents/skills')
    expect(executorSkillSubdir('codex')).toBe('.agents/skills')
    expect(executorSkillSubdir('claude-code')).toBe('.claude/skills')

    const evilZip = buildMinimalZipWithSymlink()
    const tmpStage = mkdtempSync(join(tmpdir(), 'dsh-zip-test-'))
    try {
      expect(() => extractArchive(evilZip, 'evil.skill', tmpStage)).toThrow(/软链接/)
    } finally {
      rmSync(tmpStage, { recursive: true, force: true })
    }
  })
})

describe('workflow templates, controlled delivery, branch resolution & quoting', () => {
  it('includes built-in templates and rejects overwriting built-in template IDs or missing skills', () => {
    const ids = BUILTIN_TEMPLATES.map((t) => t.id)
    expect(ids).toEqual(['github-flow', 'gitflow-dev', 'gitflow-strict'])
    expect(BUILTIN_TEMPLATES.find((t) => t.id === 'gitflow-strict')?.executorDefaults.reviewGate).toBe(true)

    expect(() => saveTemplate({ id: 'gitflow-dev', name: 'Hijacked' })).toThrow(/内置预置模板/)
    expect(() => saveTemplate({ id: 'github-flow', name: 'Hijacked' })).toThrow(/内置预置模板/)
    expect(() =>
      saveTemplate(
        { id: 'custom-missing-skill', name: 'Custom', skills: ['nonexistent-skill'] },
        { knownSkillIds: ['deploy-docker'] },
      ),
    ).toThrow(/技能不存在/)
  })

  it('replaces or removes managed delivery section while preserving manual user content', () => {
    const manualOnly = 'Manual PR checklist: run unit tests.'
    const step1 = applyManagedDeliverySection(manualOnly, '基于 origin/dev 创建分支')
    expect(step1.startsWith('<!-- dsh-sam:template-delivery:start -->')).toBe(true)
    expect(step1).toContain(manualOnly)
    expect(step1).toContain('基于 origin/dev 创建分支')

    // Switch template branch dev -> main: replaces managed block cleanly without duplicating
    const step2 = applyManagedDeliverySection(step1, '基于 origin/main 创建分支')
    expect(step2).toContain(manualOnly)
    expect(step2).toContain('基于 origin/main 创建分支')
    expect(step2).not.toContain('基于 origin/dev 创建分支')

    // Switch to template with empty delivery: removes managed block and preserves manual text
    const step3 = applyManagedDeliverySection(step2, '')
    expect(step3).toBe(manualOnly)
  })

  it('explicitly resolves HEAD default branch without falling back to stale template branch', () => {
    const tplDev = BUILTIN_TEMPLATES.find((t) => t.id === 'gitflow-dev')!
    const tplGithub = BUILTIN_TEMPLATES.find((t) => t.id === 'github-flow')!
    const repository = { provider: 'github' as const, baseUrl: 'https://github.com', repo: 'acme/app', branch: 'dev' }
    expect(resolveProfileBaseBranch({ repository: { ...repository, branch: 'HEAD' } }, tplDev)).toBe('dev')
    expect(resolveProfileBaseBranch({ repository }, tplGithub)).toBe('')
    expect(resolveProfileBaseBranch({ repository: { ...repository, branch: 'HEAD' } }, null)).toBe('')
    expect(resolveProfileBaseBranch({ repository }, null)).toBe('dev')
  })

  it('按现行配置同步和清空基准分支，保留其他配置并跳过未安装或未变更的来源', () => {
    const value = { enabled: true, config: { repository: 'acme/app', provider: 'gitea' } }
    expect(buildGithubSourceWithBaseBranch(undefined, 'dev')).toBeNull()
    expect(buildGithubSourceWithBaseBranch({ installed: false, value }, 'dev')).toBeNull()
    expect(buildGithubSourceWithBaseBranch({ value: {} }, 'dev')).toBeNull()
    const toDev = buildGithubSourceWithBaseBranch({ value }, ' dev ')
    expect(toDev).toEqual({ enabled: true, config: { ...value.config, baseBranch: 'dev' } })
    expect(value.config).not.toHaveProperty('baseBranch')
    expect(buildGithubSourceWithBaseBranch({ value: toDev! }, 'dev')).toBeNull()
    expect(buildGithubSourceWithBaseBranch({ value: toDev! }, '')?.config.baseBranch).toBe('')
  })

  it('按已保存的 GitHub/Gitea 地址生成 prepare URL，不把 Gitea 回退成 GitHub', () => {
    const flat = { alias: '旧实例', repo: 'acme/app', branch: 'stale' }
    expect(() => resolveProfileRepositoryUrl(flat)).toThrow(/代码库平台/)
    expect(resolveProfileBaseBranch(flat)).toBe('')
    expect(resolveProfileRepositoryUrl({
      repository: { provider: 'github', baseUrl: 'https://github.com', repo: 'acme/app', branch: 'HEAD' },
    })).toBe('https://github.com/acme/app.git')
    expect(resolveProfileRepositoryUrl({
      repository: { provider: 'gitea', baseUrl: 'https://git.example.test:8443/code', repo: 'team/demo', branch: 'dev' },
    })).toBe('https://git.example.test:8443/code/team/demo.git')
    expect(() => resolveProfileRepositoryUrl({
      repository: { provider: 'gitea', baseUrl: '', repo: 'team/demo', branch: 'dev' },
    })).toThrow(/baseUrl/)
    for (const baseUrl of [
      'https://user:secret@git.example.test', 'https://git.example.test/?token=secret',
      'https://git.example.test/#fragment', 'file:///tmp/repo',
    ]) {
      expect(() => resolveProfileRepositoryUrl({
        repository: { provider: 'gitea', baseUrl, repo: 'team/demo', branch: 'dev' },
      })).toThrow()
    }
  })

  it('quotes paths with spaces safely and rejects control characters in clone paths', () => {
    expect(shellQuote("/tmp/my 'repo' dir")).toBe("'/tmp/my '\\''repo'\\'' dir'")
    expect(() => shellQuote('/tmp/bad\nrm -rf /')).toThrow(/控制字符/)
    expect(() => assertSafeClonePath('/tmp/bad\rpath')).toThrow(/控制字符/)
    expect(() => assertSafeClonePath('/tmp/../etc')).toThrow()
    expect(() => assertSafeClonePath('relative/path')).toThrow()

    const prompt = renderDeliveryPrompt('基于 origin/{{baseBranch}} 创建 {{branchPrefix}} 分支', {
      baseBranch: 'dev',
      branchPrefix: 'feature',
    })
    expect(prompt).toBe('基于 origin/dev 创建 feature 分支')

    const cmd = buildPrepareCommand({
      profileName: 'web-app',
      cloneDir: '/opt/dsh/my repos/web-app',
      repoUrl: 'https://github.com/acme/web-app.git',
      baseBranch: 'dev',
      branchPrefix: 'feature',
      linkNodeModules: true,
      workspace: { skillDirectory: '.claude/skills', mcp: 'workspace-json' },
    })
    expect(cmd).toContain(
      'git -C \'/opt/dsh/my repos/web-app\' worktree add -b "feature/$DSH_SUPERAGENT_NAME"',
    )
    expect(cmd).toContain('prepare-profile-workspace')
    expect(cmd).toContain("--profile 'web-app'")
    expect(cmd).toContain("--skill-dir '.claude/skills' --mcp-layout 'workspace-json'")
    expect(cmd).toContain('--link-node-modules')
  })

  it('auto-creates skill.json when importing a skill archive without skill.json', async () => {
    const rtMod = await import('../src/server/infra/runtime.js')
    const isolatedBase =
      rtMod.IS_WIN_HOST && rtMod.WSL_INFO.available
        ? `/tmp/superagent-studio-skill-import-${process.pid}-${Date.now()}`
        : mkdtempSync(join(tmpdir(), 'superagent-studio-skill-import-'))

    const prevEnv = process.env.SUPERAGENT_STUDIO_HOME
    process.env.SUPERAGENT_STUDIO_HOME = isolatedBase
    vi.resetModules()
    try {
      const { importSkillArchive } = await import('../src/server/services/skills/archives.js')
      const zipBuf = buildMinimalStoredZip(
        'SKILL.md',
        '---\nname: imported-no-json\ndescription: "Imported without skill.json"\n---\n# Imported\n',
      )
      const res = await importSkillArchive(zipBuf, 'imported-no-json.skill')
      expect('ok' in res && res.ok).toBe(true)
      if ('ok' in res && res.ok) {
        expect(res.skill.id).toBe('imported-no-json')
        expect(res.skill.description).toBe('Imported without skill.json')
        expect(res.skill.env).toEqual([])
        expect(res.skill.skillJsonRaw).not.toBeNull()
        const meta = JSON.parse(res.skill.skillJsonRaw!)
        expect(meta).toEqual({
          id: 'imported-no-json',
          name: 'imported-no-json',
          description: 'Imported without skill.json',
          env: [],
        })
      }
    } finally {
      if (prevEnv === undefined) Reflect.deleteProperty(process.env, 'SUPERAGENT_STUDIO_HOME')
      else process.env.SUPERAGENT_STUDIO_HOME = prevEnv
      vi.resetModules()
      await rtMod.rtRemoveTree(isolatedBase)
    }
  }, 20_000)
})
