import { describe, expect, it } from 'vitest'
import {
  STUDIO_WRITE_OPS,
  buildStudioWriteTools,
  resolveStudioOperationSpec,
  scrubOperationSecrets,
} from '../src/server/services/assistant/studio-ops.js'
import { ASSISTANT_TOOL_META } from '../src/server/services/assistant/tools.js'

describe('studio assistant management operations', () => {
  it('registers all write ops under write tier and blocks direct execution', async () => {
    const tools = buildStudioWriteTools()
    expect(tools.length).toBe(STUDIO_WRITE_OPS.length)
    for (const tool of tools) {
      expect(ASSISTANT_TOOL_META[tool.name]?.tier).toBe('write')
      await expect(tool.execute('call_x', {})).rejects.toThrow(/人工审批/)
    }
  })

  it('redacts provider apiKey and MCP headersTemplate in summaries and after scrubbing', async () => {
    const providerSpec = await resolveStudioOperationSpec('propose_save_provider', {
      name: 'demo-llm',
      displayName: 'Demo LLM',
      baseURL: 'https://api.example.com/v1',
      api: 'openai-completions',
      models: ['gpt-test', 'gpt-mini'],
      apiKey: 'sk-super-secret-value-123456',
      reason: '新增测试提供商',
    })
    expect(providerSpec).not.toBeNull()
    expect(providerSpec?.action).toBe('studio_operation')
    expect(providerSpec?.projectId).toBe('global')
    expect(JSON.stringify(providerSpec?.operation.summary)).not.toContain('sk-super-secret-value-123456')

    const scrubbed = scrubOperationSecrets(providerSpec?.operation)
    expect('apiKey' in (scrubbed?.payload ?? {})).toBe(false)

    const mcpSpec = await resolveStudioOperationSpec('propose_save_mcp', {
      id: 'my-mcp',
      transport: 'streamable-http',
      url: 'https://mcp.example.com/sse',
      headersTemplate: { Authorization: 'Bearer secret-token-9999' },
      reason: '新增测试 MCP',
    })
    expect(JSON.stringify(mcpSpec?.operation.summary)).not.toContain('secret-token-9999')
    const scrubbedMcp = scrubOperationSecrets(mcpSpec?.operation)
    expect((scrubbedMcp?.payload.headersTemplate as Record<string, string>).Authorization).toBe('[REDACTED]')
  })

  it('marks destructive delete ops and validates schemas strictly', async () => {
    const delSkill = await resolveStudioOperationSpec('propose_delete_skill', {
      skillId: 'old-skill',
      reason: '不再使用',
    })
    expect(delSkill?.operation.destructive).toBe(true)

    const delMcp = await resolveStudioOperationSpec('propose_delete_mcp', {
      mcpId: 'old-mcp',
      reason: '下线',
    })
    expect(delMcp?.operation.destructive).toBe(true)

    const delTpl = await resolveStudioOperationSpec('propose_delete_template', {
      templateId: 'old-tpl',
      reason: '清理模板',
    })
    expect(delTpl?.operation.destructive).toBe(true)

    await expect(resolveStudioOperationSpec('propose_save_provider', {
      name: 'Invalid_Name',
      baseURL: 'not-a-url',
      models: [],
      reason: '坏参数',
    })).rejects.toThrow()
  })

  it('validates batch 1 extension ops (plugin, template apply, ticket action, port forward)', async () => {
    const rmPlugin = await resolveStudioOperationSpec('propose_remove_plugin', {
      name: '@scope/demo-plugin',
      reason: '清理无用插件',
    })
    expect(rmPlugin?.operation.destructive).toBe(true)

    await expect(resolveStudioOperationSpec('propose_download_plugin', {
      specs: ['bad; rm -rf /'],
      reason: '注入测试',
    })).rejects.toThrow()

    const pf = await resolveStudioOperationSpec('propose_set_port_forward', {
      enabled: true,
      listenHost: '0.0.0.0',
      targetHost: '127.0.0.1',
      startPort: 3080,
      endPort: 3099,
      reason: '局域网调试',
    })
    expect(pf?.operation.op).toBe('port_forward_set')
    expect(pf?.operation.summary.some((item) => item.value.includes('3080-3099'))).toBe(true)

    await expect(resolveStudioOperationSpec('propose_set_port_forward', {
      enabled: true,
      listenHost: '0.0.0.0',
      targetHost: '127.0.0.1',
      startPort: 70000,
      endPort: 70010,
      reason: '非法端口',
    })).rejects.toThrow()
  })
})
