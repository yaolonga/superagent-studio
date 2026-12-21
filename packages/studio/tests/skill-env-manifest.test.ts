import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readDshSuperagentYamlConfig } from '../src/server/infra/dsh-client.js'
import {
  IS_WIN_HOST,
  WSL_INFO,
  rtExists,
  rtReadJson,
  rtReadText,
  rtWriteText,
  toHostPath,
} from '../src/server/infra/runtime.js'
import { buildProfileSkillEnvManifest } from '../src/server/services/profile-env/manifest.js'

const createdRoots: string[] = []
const prevDshSaBase = process.env.SUPERAGENT_STUDIO_HOME

function makeTestRoot(): string {
  const name = `superagent-studio-skill-env-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const root = IS_WIN_HOST && WSL_INFO.available ? `/tmp/${name}` : join(tmpdir(), name).replace(/\\/g, '/')
  createdRoots.push(root)
  return root
}

afterEach(() => {
  if (prevDshSaBase === undefined) Reflect.deleteProperty(process.env, 'SUPERAGENT_STUDIO_HOME')
  else process.env.SUPERAGENT_STUDIO_HOME = prevDshSaBase
  vi.resetModules()
  while (createdRoots.length) {
    const root = createdRoots.pop()!
    try {
      rmSync(toHostPath(root), { recursive: true, force: true })
    } catch {
      /* ignore cleanup error */
    }
  }
})

describe('skill-env.json manifest & path resolution', () => {
  it('extracts stateDir and skillEnvFile strictly from the dsh-superagent YAML block', () => {
    const yaml = [
      '- id: other-plugin',
      '  config:',
      '    stateDir: /wrong/state',
      '    skillEnvFile: /wrong/skill-env.json',
      '- id: "dsh-superagent"',
      '  config:',
      "    stateDir: '/data/profile-test/state'",
      '    skillEnvFile: "/data/profile-test/custom-skill-env.json" # UI override',
      '  disabled: false',
      '- id: trailing-plugin',
      '  config:',
      '    skillEnvFile: /should/not/win.json',
    ].join('\n')

    expect(readDshSuperagentYamlConfig(yaml)).toEqual({
      stateDir: '/data/profile-test/state',
      skillEnvFile: '/data/profile-test/custom-skill-env.json',
    })

    const cleared = ['- id: dsh-superagent', '  config:', '    skillEnvFile: ""'].join('\n')
    expect(readDshSuperagentYamlConfig(cleared)).toEqual({ skillEnvFile: '' })
  })

  it('builds manifest entries matching dsh-superagent schema while skipping reserved keys', () => {
    const { manifest } = buildProfileSkillEnvManifest(
      ['service-manager'],
      {
        'service-manager': {
          SERVICE_MANAGER_API_BASE_URL: 'https://sm.example.com/api',
          SERVICE_MANAGER_MCP_TOKEN: 'sec-token-123',
          DSH_INTERNAL_FLAG: 'ignored',
          GITHUB_TOKEN: 'ignored-reserved',
          EXTRA_TIMEOUT: '30',
        },
      },
      {
        skillCatalog: [
          {
            id: 'service-manager',
            env: [
              { key: 'SERVICE_MANAGER_API_BASE_URL', label: 'API Base', type: 'text', required: true },
              { key: 'SERVICE_MANAGER_MCP_TOKEN', label: 'MCP Token', type: 'secret', required: true },
              { key: 'OPTIONAL_RETRIES', label: 'Retries', type: 'number', required: false },
              { key: 'DRY_RUN', label: 'Dry Run', type: 'boolean', required: false },
              { key: 'DSH_INTERNAL_FLAG', label: 'Reserved', type: 'text', required: false },
            ],
          },
        ],
        existingManifestText: JSON.stringify({ customMeta: 'keep-me', skills: { old: [] } }),
      },
    )

    expect(manifest.customMeta).toBe('keep-me')
    expect(manifest.skills.old).toBeUndefined()
    expect(manifest.skills['service-manager']).toEqual([
      {
        key: 'SERVICE_MANAGER_API_BASE_URL',
        label: 'API Base',
        type: 'text',
        value: 'https://sm.example.com/api',
      },
      { key: 'SERVICE_MANAGER_MCP_TOKEN', label: 'MCP Token', type: 'secret', value: 'sec-token-123' },
      { key: 'OPTIONAL_RETRIES', label: 'Retries', type: 'number', value: null },
      { key: 'DRY_RUN', label: 'Dry Run', type: 'boolean', value: null },
      { key: 'EXTRA_TIMEOUT', label: 'EXTRA_TIMEOUT', type: 'text', value: '30' },
    ])
  })

  it('keeps reserved skill variables out of both runtime exports and the manifest', async () => {
    const root = makeTestRoot()
    process.env.SUPERAGENT_STUDIO_HOME = root
    vi.resetModules()
    const { writeProfileRuntimeEnv } = await import('../src/server/services/profile-env/runtime.js')
    const profile = 'reserved-vars'
    const projectDir = posix.join(root, 'data', 'projects', profile)
    rtWriteText(
      posix.join(projectDir, 'project.json'),
      JSON.stringify({
        repository: { provider: 'github', baseUrl: 'https://github.com', repo: 'team/demo', branch: 'dev' },
        skills: ['example'],
        skillEnv: {
          example: {
            PATH: '/untrusted/bin',
            HOME: '/untrusted/home',
            GH_TOKEN: 'untrusted-gh-token',
            GIT_CONFIG_COUNT: '99',
            DSH_SUPERAGENT_BASE_BRANCH: 'untrusted-branch',
            NORMAL_TOKEN: 'allowed-token',
          },
        },
        sharedEnv: [{ key: 'SHARED_TOKEN', type: 'secret', value: 'allowed-shared-token' }],
        skillEnvRefs: { example: { GITHUB_TOKEN: 'SHARED_TOKEN', SERVICE_TOKEN: 'SHARED_TOKEN' } },
      }),
    )
    const keys = [
      'PATH',
      'HOME',
      'GH_TOKEN',
      'GIT_CONFIG_COUNT',
      'DSH_SUPERAGENT_BASE_BRANCH',
      'NORMAL_TOKEN',
      'GITHUB_TOKEN',
      'SERVICE_TOKEN',
    ]
    const result = writeProfileRuntimeEnv(profile, {
      skillCatalog: [
        {
          id: 'example',
          env: keys.map((key) => ({
            key,
            label: key,
            type: 'secret' as const,
          })),
        },
      ],
    })

    const runtimeEnv = rtReadText(posix.join(projectDir, 'skills.env'))
    expect(runtimeEnv).toContain("export DSH_SUPERAGENT_BASE_BRANCH='dev'")
    expect(runtimeEnv).not.toContain('untrusted-')
    expect(runtimeEnv).not.toMatch(/^export (?:PATH|HOME|GH_TOKEN|GITHUB_TOKEN|GIT_CONFIG_COUNT)=/m)
    expect(runtimeEnv).toContain("export NORMAL_TOKEN='allowed-token'")
    expect(runtimeEnv).toContain("export SERVICE_TOKEN='allowed-shared-token'")
    const manifest = rtReadJson<{ skills: Record<string, Array<{ key: string; value: string }>> }>(
      result.skillEnvFile,
    )
    expect(manifest?.skills.example).toEqual([
      { key: 'NORMAL_TOKEN', label: 'NORMAL_TOKEN', type: 'secret', value: 'allowed-token' },
      { key: 'SERVICE_TOKEN', label: 'SERVICE_TOKEN', type: 'secret', value: 'allowed-shared-token' },
    ])
  })

  it('reads active path from superagent configs before writing skill-env.json', async () => {
    const root = makeTestRoot()
    process.env.SUPERAGENT_STUDIO_HOME = root
    vi.resetModules()

    const { resolveProfileSkillEnvPaths } = await import('../src/server/infra/dsh-client.js')
    const { writeProfileRuntimeEnv } = await import('../src/server/services/profile-env/runtime.js')

    const profile = 'profile-test'
    const projectDir = posix.join(root, 'data', 'projects', profile)
    const stateDir = posix.join(projectDir, 'state')
    const cordisPatchPath = posix.join(root, 'dsh-home', 'profiles', profile, 'cordis.patch.yml')
    const overlayPath = posix.join(projectDir, 'machine.patch.yml')
    const uiEditedPath = posix.join(root, 'custom', 'ui-skill-env.json')
    const overlayEditedPath = posix.join(root, 'custom', 'overlay-skill-env.json')

    rtWriteText(
      posix.join(projectDir, 'project.json'),
      JSON.stringify({
        skills: ['service-manager'],
        claudeHome: '/isolated/claude-home',
        sharedEnv: [{ key: 'SM_MCP_TOKEN', label: 'Token', type: 'secret', value: 'real-secret-token' }],
        skillEnv: { 'service-manager': { SERVICE_MANAGER_API_BASE_URL: 'https://sm.example.com/api' } },
        skillEnvRefs: { 'service-manager': { SERVICE_MANAGER_MCP_TOKEN: 'SM_MCP_TOKEN' } },
      }),
    )
    rtWriteText(
      posix.join(root, 'skills', 'service-manager', 'skill.json'),
      JSON.stringify({
        id: 'service-manager',
        env: [
          { key: 'SERVICE_MANAGER_API_BASE_URL', label: 'API 地址', type: 'text', required: true },
          { key: 'SERVICE_MANAGER_MCP_TOKEN', label: '令牌', type: 'secret', required: true },
        ],
      }),
    )
    rtWriteText(overlayPath, ['- id: dsh-superagent', '  config:', `    stateDir: ${stateDir}`].join('\n'))

    // 1. Default path when neither patch overrides skillEnvFile
    expect(resolveProfileSkillEnvPaths(profile)).toEqual({
      stateDir,
      skillEnvFile: posix.join(stateDir, 'credentials', 'skill-env.json'),
    })

    // 2. Live state fallback when patches don't configure it
    expect(
      resolveProfileSkillEnvPaths(profile, { liveSkillEnvFile: posix.join(root, 'custom', 'live.json') })
        .skillEnvFile,
    ).toBe(posix.join(root, 'custom', 'live.json'))

    // 3. DSH UI edit in cordis.patch.yml wins over live fallback and default; preserves existing extra metadata
    rtWriteText(
      cordisPatchPath,
      ['- id: dsh-superagent', '  config:', `    skillEnvFile: "${uiEditedPath}"`].join('\n'),
    )
    rtWriteText(uiEditedPath, JSON.stringify({ uiVersion: 2, skills: {} }), 0o600)

    const firstWrite = writeProfileRuntimeEnv(profile)
    expect(firstWrite.skillEnvFile).toBe(uiEditedPath)
    expect(firstWrite.manifestChanged).toBe(true)
    const writtenUi = rtReadJson<{
      uiVersion: number
      skills: Record<string, Array<{ key: string; value: unknown }>>
    }>(uiEditedPath)
    expect(writtenUi?.uiVersion).toBe(2)
    expect(writtenUi?.skills['service-manager']).toEqual([
      {
        key: 'SERVICE_MANAGER_API_BASE_URL',
        label: 'API 地址',
        type: 'text',
        value: 'https://sm.example.com/api',
      },
      { key: 'SERVICE_MANAGER_MCP_TOKEN', label: '令牌', type: 'secret', value: 'real-secret-token' },
    ])
    expect(rtExists(posix.join(stateDir, 'credentials', 'skill-env.json'))).toBe(false)

    // 4. machine.patch.yml wins over cordis.patch.yml
    rtWriteText(
      overlayPath,
      [
        '- id: dsh-superagent',
        '  config:',
        `    stateDir: ${stateDir}`,
        `    skillEnvFile: ${overlayEditedPath}`,
      ].join('\n'),
    )
    const secondWrite = writeProfileRuntimeEnv(profile)
    expect(secondWrite.skillEnvFile).toBe(overlayEditedPath)
    expect(rtExists(overlayEditedPath)).toBe(true)

    // 5. Explicit empty skillEnvFile in machine.patch.yml resets to default credentials/skill-env.json
    rtWriteText(
      overlayPath,
      ['- id: dsh-superagent', '  config:', `    stateDir: ${stateDir}`, '    skillEnvFile: ""'].join('\n'),
    )
    const thirdWrite = writeProfileRuntimeEnv(profile)
    const defaultManifestPath = posix.join(stateDir, 'credentials', 'skill-env.json')
    expect(thirdWrite.skillEnvFile).toBe(defaultManifestPath)
    expect(rtExists(defaultManifestPath)).toBe(true)

    // 6. Relative path throws explicit validation error
    rtWriteText(
      overlayPath,
      [
        '- id: dsh-superagent',
        '  config:',
        `    stateDir: ${stateDir}`,
        '    skillEnvFile: relative/skill-env.json',
      ].join('\n'),
    )
    expect(() => writeProfileRuntimeEnv(profile)).toThrow(/绝对路径/)
    expect(rtReadText(posix.join(projectDir, 'skills.env'))).toContain(
      "export SERVICE_MANAGER_MCP_TOKEN='real-secret-token'",
    )
    expect(rtReadText(posix.join(projectDir, 'skills.env'))).toContain(
      "export DSH_SUPERAGENT_CLAUDE_HOME='/isolated/claude-home'",
    )
  })
})
