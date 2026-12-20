import { describe, expect, it } from 'vitest'
import { normalizeMcpDefinition, parseImportedMcps } from '../src/server/services/mcps/definitions.js'
import { buildMcpProbeSpec, redactProbeResultSecrets } from '../src/server/services/mcps/probe.js'
import {
  applyManagedMcpOverlay,
  renderExecutorMcpJson,
  renderMcpOverlayBlock,
} from '../src/server/services/mcps/render.js'
import {
  mergeGroupedEnv,
  mergeGroupedEnvRefs,
  mergeSharedEnv,
  normalizeEnvFields,
  redactSharedEnv,
  resolveEffectiveGroupValues,
  sharedEnvToValueMap,
} from '../src/server/services/profile-env/values.js'
import { validateSkillMetaJson } from '../src/server/services/skills/catalog.js'

describe('MCP configuration & rendering', () => {
  it('parses Claude/Cursor mcpServers JSON with stdio and streamable-http transports', () => {
    const imported = parseImportedMcps({
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github', '--host', '${GITHUB_HOST}'],
          env: {
            GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}',
            LOG_LEVEL: 'info',
          },
        },
        linearRemote: {
          url: 'https://mcp.linear.app/sse',
          headers: {
            Authorization: 'Bearer ${LINEAR_API_KEY}',
          },
          toolCallTimeoutMs: 15000,
          failOnStartupError: true,
        },
      },
    })

    expect(imported).toHaveLength(2)

    const gh = imported.find((m) => m.id === 'github')
    expect(gh).toBeDefined()
    expect(gh?.transport).toBe('stdio')
    expect(gh?.serverName).toBe('github')
    expect(gh?.args).toEqual(['-y', '@modelcontextprotocol/server-github', '--host', '{{GITHUB_HOST}}'])
    expect(gh?.envTemplate).toEqual({
      GITHUB_PERSONAL_ACCESS_TOKEN: '{{GITHUB_TOKEN}}',
      LOG_LEVEL: '{{LOG_LEVEL}}',
    })
    expect(gh?.env).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'GITHUB_HOST', type: 'text', required: true }),
        expect.objectContaining({ key: 'GITHUB_TOKEN', type: 'secret', required: true }),
        expect.objectContaining({
          key: 'LOG_LEVEL',
          type: 'text',
          required: false,
          defaultValue: 'info',
        }),
      ]),
    )

    const linear = imported.find((m) => m.id === 'linearremote')
    expect(linear).toBeDefined()
    expect(linear?.transport).toBe('streamable-http')
    expect(linear?.serverName).toBe('linearRemote')
    expect(linear?.headersTemplate).toEqual({
      Authorization: 'Bearer {{LINEAR_API_KEY}}',
    })
    expect(linear?.toolCallTimeoutMs).toBe(15000)
    expect(linear?.failOnStartupError).toBe(true)
    expect(linear?.env).toEqual([
      expect.objectContaining({ key: 'LINEAR_API_KEY', type: 'secret', required: true }),
    ])
  })

  it('validates stdio and streamable-http fields cleanly', () => {
    expect(() =>
      normalizeMcpDefinition({
        id: 'Bad Id!',
        transport: 'stdio',
        command: 'npx',
      }),
    ).toThrow()

    expect(() =>
      normalizeMcpDefinition({
        id: 'no-cmd',
        transport: 'stdio',
        command: '   ',
      }),
    ).toThrow(/command/)

    expect(() =>
      normalizeMcpDefinition({
        id: 'bad-url',
        transport: 'streamable-http',
        url: 'ftp://example.com/mcp',
      }),
    ).toThrow(/http/)

    expect(() =>
      normalizeMcpDefinition({
        id: 'bad-timeout',
        transport: 'stdio',
        command: 'npx',
        toolCallTimeoutMs: 500,
      }),
    ).toThrow(/1000-600000/)
  })

  it('renders machine.patch.yml block with - insert: and !!js env indirection (no plaintext secrets)', () => {
    const github = normalizeMcpDefinition({
      id: 'github-mcp',
      serverName: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github', '{{EXTRA_FLAG}}'],
      envTemplate: {
        GITHUB_TOKEN: '{{API_TOKEN}}',
      },
      env: [
        { key: 'API_TOKEN', label: 'Token', type: 'secret', required: true },
        {
          key: 'EXTRA_FLAG',
          label: 'Flag',
          type: 'text',
          required: false,
          defaultValue: '--read-only',
        },
      ],
      toolCallTimeoutMs: 30000,
      failOnStartupError: true,
    })

    const httpMcp = normalizeMcpDefinition({
      id: 'remote-docs',
      serverName: 'docs',
      transport: 'streamable-http',
      url: 'https://docs.example.com/mcp',
      headersTemplate: {
        Authorization: 'Bearer {{DOCS_TOKEN}}',
      },
      env: [{ key: 'DOCS_TOKEN', label: 'Docs Token', type: 'secret', required: true }],
    })

    const block = renderMcpOverlayBlock([github, httpMcp])
    expect(block).toContain('# BEGIN dsh-sam:mcp')
    expect(block).toContain('# END dsh-sam:mcp')
    expect(block).toContain('\n- insert:\n')
    expect(block).toContain('    - id: "mcp-github-mcp"')
    expect(block).toContain("      name: '@deepseek-ai/dsh-mcp-client'")
    expect(block).toContain(
      '          "GITHUB_TOKEN": !!js "(process.env[\\"DSH_MCP_GITHUB_MCP_API_TOKEN\\"] || \\"\\")"',
    )
    expect(block).toContain(
      '          - !!js "(process.env[\\"DSH_MCP_GITHUB_MCP_EXTRA_FLAG\\"] || \\"--read-only\\")"',
    )
    expect(block).toContain(
      '          "Authorization": !!js "(\\"Bearer \\" + (process.env[\\"DSH_MCP_REMOTE_DOCS_DOCS_TOKEN\\"] || \\"\\"))"',
    )
    expect(block).toContain('        toolCallTimeoutMs: 30000')
    expect(block).toContain('        failOnStartupError: true')
    expect(block).not.toContain('ghp_super_secret')

    const existingOverlay = `- id: model\n  config:\n    name: deepseek-chat\n# BEGIN dsh-sam:mcp\n- insert:\n    - id: "mcp-stale"\n# END dsh-sam:mcp\n`
    const updated = applyManagedMcpOverlay(existingOverlay, [httpMcp])
    expect(updated).toContain('name: deepseek-chat')
    expect(updated).not.toContain('mcp-stale')
    expect(updated).toContain('mcp-remote-docs')

    const cleared = applyManagedMcpOverlay(updated, [])
    expect(cleared).toBe('- id: model\n  config:\n    name: deepseek-chat\n')
  })

  it('renders resolved mcp.json for claude-code / codex executors', () => {
    const github = normalizeMcpDefinition({
      id: 'github-mcp',
      serverName: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github', '{{MODE_FLAG}}'],
      cwd: '/tmp/mcp',
      envTemplate: {
        GITHUB_TOKEN: '{{API_TOKEN}}',
      },
      env: [
        { key: 'API_TOKEN', label: 'Token', type: 'secret', required: true },
        {
          key: 'MODE_FLAG',
          label: 'Mode',
          type: 'text',
          required: false,
          defaultValue: '--default',
        },
      ],
    })
    const httpMcp = normalizeMcpDefinition({
      id: 'remote-docs',
      serverName: 'docs',
      transport: 'streamable-http',
      url: 'https://docs.example.com/mcp',
      headersTemplate: {
        Authorization: 'Bearer {{DOCS_TOKEN}}',
      },
      env: [{ key: 'DOCS_TOKEN', label: 'Docs Token', type: 'secret', required: true }],
    })

    const jsonText = renderExecutorMcpJson([github, httpMcp], {
      'github-mcp': { API_TOKEN: 'ghp_123' },
      'remote-docs': { DOCS_TOKEN: 'tok_456' },
    })
    const parsed = JSON.parse(jsonText)
    expect(parsed).toEqual({
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github', '--default'],
          cwd: '/tmp/mcp',
          env: {
            GITHUB_TOKEN: 'ghp_123',
            API_TOKEN: 'ghp_123',
            MODE_FLAG: '--default',
          },
        },
        docs: {
          type: 'http',
          url: 'https://docs.example.com/mcp',
          headers: {
            Authorization: 'Bearer tok_456',
          },
        },
      },
    })
  })

  it('supports number and boolean env field types across MCPs, Skills, JSON import, and merging', () => {
    const imported = parseImportedMcps({
      mcpServers: {
        typed: {
          command: 'node',
          args: ['index.js'],
          env: {
            PORT: 8080,
            VERBOSE: true,
          },
        },
      },
    })
    expect(imported[0].env).toEqual([
      expect.objectContaining({ key: 'PORT', type: 'number', defaultValue: '8080', required: false }),
      expect.objectContaining({ key: 'VERBOSE', type: 'boolean', defaultValue: 'true', required: false }),
    ])

    const fields = normalizeEnvFields([
      { key: 'RETRY_COUNT', label: 'Retries', type: 'number', defaultValue: '3', required: true },
      { key: 'DRY_RUN', label: 'Dry Run', type: 'boolean', defaultValue: false, required: true },
    ])
    expect(fields[0].defaultValue).toBe('3')
    expect(fields[1].defaultValue).toBe('false')

    expect(() =>
      normalizeEnvFields([{ key: 'BAD_NUM', label: 'Bad', type: 'number', defaultValue: 'abc' }]),
    ).toThrow(/有效数字/)
    expect(() =>
      normalizeEnvFields([{ key: 'BAD_BOOL', label: 'Bad', type: 'boolean', defaultValue: 'yes' }]),
    ).toThrow(/布尔值/)

    const skillMeta = validateSkillMetaJson(
      {
        id: 'typed-skill',
        name: 'Typed',
        description: 'desc',
        env: [
          { key: 'MAX_ITEMS', type: 'number', defaultValue: 10 },
          { key: 'STRICT', type: 'boolean', defaultValue: true },
        ],
      },
      'typed-skill',
      'desc',
    )
    expect(skillMeta.env).toEqual([
      expect.objectContaining({ key: 'MAX_ITEMS', type: 'number', defaultValue: '10' }),
      expect.objectContaining({ key: 'STRICT', type: 'boolean', defaultValue: 'true' }),
    ])

    const catalog = [
      normalizeMcpDefinition({
        id: 'typed-mcp',
        transport: 'stdio',
        command: 'node',
        env: fields,
      }),
    ]
    const merged = mergeGroupedEnv(['typed-mcp'], {}, catalog, {
      envInput: { 'typed-mcp': { RETRY_COUNT: '5', DRY_RUN: 'FALSE' } },
      strictDependencies: true,
      kindLabel: 'MCP 服务',
    })
    expect(merged['typed-mcp']).toEqual({ RETRY_COUNT: '5', DRY_RUN: 'false' })

    expect(() =>
      mergeGroupedEnv(['typed-mcp'], {}, catalog, {
        envInput: { 'typed-mcp': { RETRY_COUNT: 'not-a-number' } },
        kindLabel: 'MCP 服务',
      }),
    ).toThrow(/有效数字/)
  })

  it('builds probe spec with missing-var checks and masks secrets in probe results', () => {
    const def = normalizeMcpDefinition({
      id: 'secure-mcp',
      serverName: 'sec',
      transport: 'streamable-http',
      url: 'https://example.com/mcp',
      headersTemplate: { Authorization: 'Bearer {{SECRET_TOKEN}}' },
      env: [{ key: 'SECRET_TOKEN', label: 'Secret', type: 'secret', required: true }],
    })

    const missing = buildMcpProbeSpec(def, {})
    expect(missing.missingVars).toEqual(['SECRET_TOKEN'])

    const fromSaved = buildMcpProbeSpec(def, {
      profileSavedEnv: { SECRET_TOKEN: 'super-secret-token-999' },
    })
    expect(fromSaved.missingVars).toEqual([])
    expect(fromSaved.spec.headers).toEqual({ Authorization: 'Bearer super-secret-token-999' })

    const masked = redactProbeResultSecrets(
      {
        ok: false,
        transport: 'streamable-http',
        serverName: 'sec',
        durationMs: 12,
        tools: [],
        error: 'Auth failed with super-secret-token-999',
        stderr: 'Header Authorization: Bearer super-secret-token-999 rejected',
      },
      fromSaved.secretsToRedact,
    )
    expect(masked.error).toBe('Auth failed with ***')
    expect(masked.stderr).toBe('Header Authorization: Bearer *** rejected')
  })

  it('manages Profile sharedEnv pool and resolves skill & MCP shared variable references cleanly', () => {
    const initial = mergeSharedEnv(undefined, [
      { key: 'COMMON_TOKEN', label: '共用令牌', type: 'secret', value: 'ghp_shared_secret_abc' },
      { key: 'RETRY_LIMIT', label: '重试次数', type: 'number', value: '5' },
      { key: 'VERBOSE', label: '详细日志', type: 'boolean', value: 'true' },
    ])
    expect(initial).toHaveLength(3)
    expect(initial[1].value).toBe('5')

    // Redaction masks secrets but indicates hasSecret=true
    const redacted = redactSharedEnv(initial)
    expect(redacted.find((v) => v.key === 'COMMON_TOKEN')).toMatchObject({
      key: 'COMMON_TOKEN',
      type: 'secret',
      value: '',
      hasSecret: true,
    })

    // Empty secret input preserves existing secret; clearSecret clears it
    const kept = mergeSharedEnv(initial, [
      { key: 'COMMON_TOKEN', type: 'secret', value: '' },
      { key: 'RETRY_LIMIT', type: 'number', value: '8' },
    ])
    expect(kept.find((v) => v.key === 'COMMON_TOKEN')?.value).toBe('ghp_shared_secret_abc')

    const cleared = mergeSharedEnv(kept, [
      { key: 'COMMON_TOKEN', type: 'secret', value: '', clearSecret: true },
    ])
    expect(cleared.find((v) => v.key === 'COMMON_TOKEN')?.value).toBe('')

    // Resolve Skill + MCP references pointing to the same shared variable
    const skillCatalog = [
      {
        id: 'deploy-skill',
        name: 'Deploy',
        env: [{ key: 'GH_TOKEN', label: 'GitHub', type: 'secret' as const, required: true }],
      },
    ]
    const mcpCatalog = [
      normalizeMcpDefinition({
        id: 'gh-mcp',
        serverName: 'gh',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        headersTemplate: { Authorization: 'Bearer {{API_TOKEN}}' },
        env: [{ key: 'API_TOKEN', label: 'API Token', type: 'secret', required: true }],
      }),
    ]

    const skillRefs = mergeGroupedEnvRefs(
      ['deploy-skill'],
      {},
      { 'deploy-skill': { GH_TOKEN: 'COMMON_TOKEN' } },
      initial,
      skillCatalog,
      { strictDependencies: true, kindLabel: '技能' },
    )
    const mcpRefs = mergeGroupedEnvRefs(
      ['gh-mcp'],
      {},
      { 'gh-mcp': { API_TOKEN: 'COMMON_TOKEN' } },
      initial,
      mcpCatalog,
      { strictDependencies: true, kindLabel: 'MCP 服务' },
    )

    // Strict merge succeeds when required field is backed by a non-empty shared ref
    const mergedSkillEnv = mergeGroupedEnv(['deploy-skill'], {}, skillCatalog, {
      refs: skillRefs,
      sharedValues: sharedEnvToValueMap(initial),
      strictDependencies: true,
      kindLabel: '技能',
    })
    expect(mergedSkillEnv).toEqual({})

    const resolvedSkillValues = resolveEffectiveGroupValues(
      ['deploy-skill'],
      mergedSkillEnv,
      skillRefs,
      initial,
    )
    const resolvedMcpValues = resolveEffectiveGroupValues(['gh-mcp'], {}, mcpRefs, initial)
    expect(resolvedSkillValues['deploy-skill']).toEqual({ GH_TOKEN: 'ghp_shared_secret_abc' })
    expect(resolvedMcpValues['gh-mcp']).toEqual({ API_TOKEN: 'ghp_shared_secret_abc' })

    // Missing shared variable reference throws a descriptive error
    expect(() =>
      mergeGroupedEnvRefs(['gh-mcp'], {}, { 'gh-mcp': { API_TOKEN: 'NON_EXISTENT' } }, initial, mcpCatalog, {
        strictDependencies: true,
        kindLabel: 'MCP 服务',
      }),
    ).toThrow(/不存在/)

    // Empty required shared variable fails strict dependency check
    expect(() =>
      mergeGroupedEnvRefs(['gh-mcp'], {}, { 'gh-mcp': { API_TOKEN: 'COMMON_TOKEN' } }, cleared, mcpCatalog, {
        strictDependencies: true,
        kindLabel: 'MCP 服务',
      }),
    ).toThrow(/尚未填写值/)

    // buildMcpProbeSpec resolves shared refs and marks secret values for redaction
    const probe = buildMcpProbeSpec(mcpCatalog[0], {
      envRefs: { API_TOKEN: 'COMMON_TOKEN' },
      sharedEnv: initial,
    })
    expect(probe.missingVars).toEqual([])
    expect(probe.spec.headers).toEqual({ Authorization: 'Bearer ghp_shared_secret_abc' })
    expect(probe.secretsToRedact).toContain('ghp_shared_secret_abc')
  })
})
