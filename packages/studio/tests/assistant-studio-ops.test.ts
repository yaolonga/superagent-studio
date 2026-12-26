import { describe, expect, it } from 'vitest'
import {
  STUDIO_OP_DOMAINS,
  STUDIO_READ_TOOL_META,
  STUDIO_WRITE_OPS,
  buildStudioReadTools,
  buildStudioWriteTools,
  resolveStudioOperationSpec,
  scrubOperationSecrets,
} from '../src/server/services/assistant/ops/registry.js'
import { redactProxyUrl } from '../src/server/services/assistant/ops/shared.js'
import { normalizeApprovalMode, shouldRequireApproval } from '../src/server/services/assistant/approval/policy.js'
import { ASSISTANT_TOOL_META } from '../src/server/services/assistant/tools.js'

describe('studio assistant management operations', () => {
  it('organizes all 59 write ops and 53 read tools cleanly across 5 domains with no duplicates', () => {
    const domainOps = Object.values(STUDIO_OP_DOMAINS).flat()
    expect(domainOps.length).toBe(59)
    expect(new Set(domainOps.map((def) => def.op)).size).toBe(59)
    expect(new Set(domainOps.map((def) => def.toolName)).size).toBe(59)
    expect(STUDIO_WRITE_OPS.length).toBe(59)

    const readTools = buildStudioReadTools()
    expect(readTools.length).toBe(53)
    expect(new Set(readTools.map((tool) => tool.name)).size).toBe(53)
    expect(Object.keys(STUDIO_READ_TOOL_META).length).toBe(53)
    for (const tool of readTools) {
      expect(STUDIO_READ_TOOL_META[tool.name]?.tier).toBe('read')
      expect(ASSISTANT_TOOL_META[tool.name]?.tier).toBe('read')
    }
  })

  it('resolves propose_create_scaffold into an approval spec cleanly', async () => {
    const spec = await resolveStudioOperationSpec('propose_create_scaffold', {
      id: 'go-vue-starter',
      name: 'Go + Vue 外壳',
      tags: ['go', 'vue'],
      variables: [{ key: 'projectName', label: '项目名称', required: true }],
      files: [{ path: 'README.md', content: '# {{projectName}}\n' }],
      reason: '新增 Go + Vue 新项目脚手架',
    })
    expect(spec?.operation.op).toBe('scaffold_create')
    expect(spec?.operation.summary[0]?.value).toContain('go-vue-starter')
  })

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

  it('validates batch 2 admin ops (proxy redaction, archive prune, remove project, local agents, studio update)', async () => {
    expect(redactProxyUrl('http://alice:secret123@127.0.0.1:7890')).toBe('http://***:***@127.0.0.1:7890/')

    const proxySpec = await resolveStudioOperationSpec('propose_save_proxy_settings', {
      url: 'http://alice:secret123@127.0.0.1:7890',
      noProxy: '127.0.0.1,localhost',
      reason: '配置出站代理',
    })
    expect(JSON.stringify(proxySpec?.operation.summary)).not.toContain('secret123')
    const scrubbedProxy = scrubOperationSecrets(proxySpec?.operation)
    expect(String(scrubbedProxy?.payload.url)).not.toContain('secret123')

    const pruneSpec = await resolveStudioOperationSpec('propose_prune_archive', {
      days: 14,
      reason: '释放磁盘空间',
    })
    expect(pruneSpec?.operation.destructive).toBe(true)
    await expect(resolveStudioOperationSpec('propose_prune_archive', {
      days: 0,
      reason: '不能全部清空',
    })).rejects.toThrow()

    const uninstallSpec = await resolveStudioOperationSpec('propose_uninstall_local_agent', {
      id: 'codex',
      reason: '清理托管 CLI',
    })
    expect(uninstallSpec?.operation.destructive).toBe(true)

    const updateSpec = await resolveStudioOperationSpec('propose_start_studio_update', {
      tag: 'v0.5.0',
      stopAndRestore: true,
      reason: '升级到新版本',
    })
    expect(updateSpec?.operation.destructive).toBe(true)
    expect(updateSpec?.operation.summary.some((item) => item.value.includes('v0.5.0'))).toBe(true)

    const restartSpec = await resolveStudioOperationSpec('propose_apply_studio_update_restart', {
      jobId: '12345678-abcd-ef01-2345-67890abcdef0',
      reason: '应用已下载好的更新',
    })
    expect(restartSpec?.operation.destructive).toBe(true)
    const repoSpec = await resolveStudioOperationSpec('propose_save_update_config', {
      studioRepo: 'yaolonga/superagent-studio',
      reason: '切换更新源',
    })
    expect(repoSpec?.operation.op).toBe('studio_update_config_save')

    await expect(resolveStudioOperationSpec('propose_create_project', {
      name: 'Invalid_Name',
      port: 3099,
      repo: 'owner/repo',
      allow: 'alice',
      reason: '非法项目名',
    })).rejects.toThrow()

    await expect(resolveStudioOperationSpec('propose_remove_project', {
      projectId: 'demo-proj',
      confirm: 'wrong-name',
      reason: '二次确认不匹配',
    })).rejects.toThrow()

    await expect(resolveStudioOperationSpec('propose_save_source_allowed', {
      projectId: 'demo-proj',
      sourceId: 'feishu',
      allowed: [{ id: 'bad user; rm' }],
      reason: '非法允许名单',
    })).rejects.toThrow()
  })

  it('validates batch 3 hub, project advanced, and resource library ops with secret scrubbing', async () => {
    const hubLifecycle = await resolveStudioOperationSpec('propose_hub_node_lifecycle', {
      nodeId: 'win-dev-1',
      action: 'restart',
      reason: '节点重启恢复',
    })
    expect(hubLifecycle?.operation.op).toBe('hub_node_lifecycle')
    expect(hubLifecycle?.projectId).toBe('win-dev-1')

    const hubUpdate = await resolveStudioOperationSpec('propose_hub_node_self_update', {
      nodeId: 'win-dev-1',
      version: '0.4.1',
      reason: '升级节点',
    })
    expect(hubUpdate?.operation.destructive).toBe(true)

    const revokeClient = await resolveStudioOperationSpec('propose_revoke_hub_client', {
      clientId: 'cli_123',
      reason: '凭据轮换',
    })
    expect(revokeClient?.operation.destructive).toBe(true)

    const batchSkills = await resolveStudioOperationSpec('propose_batch_delete_skills', {
      ids: ['skill-a', 'skill-b'],
      reason: '清理过期技能',
    })
    expect(batchSkills?.operation.destructive).toBe(true)

    const batchMcps = await resolveStudioOperationSpec('propose_batch_delete_mcps', {
      ids: ['mcp-a'],
      reason: '清理 MCP',
    })
    expect(batchMcps?.operation.destructive).toBe(true)

    const batchTpls = await resolveStudioOperationSpec('propose_batch_delete_templates', {
      ids: ['tpl-a'],
      reason: '清理模板',
    })
    expect(batchTpls?.operation.destructive).toBe(true)

    const delEntry = await resolveStudioOperationSpec('propose_delete_skill_entry', {
      skillId: 'skill-a',
      path: 'scripts/old.sh',
      reason: '删旧脚本',
    })
    expect(delEntry?.operation.destructive).toBe(true)

    await expect(resolveStudioOperationSpec('propose_skill_mkdir', {
      skillId: 'skill-a',
      path: '../escape',
      reason: '越界路径',
    })).rejects.toThrow()

    const importMcp = await resolveStudioOperationSpec('propose_import_mcps_json', {
      raw: '{"mcpServers":{"demo":{"headers":{"Authorization":"Bearer secret-xyz"}}}}',
      reason: '导入 MCP',
    })
    expect(JSON.stringify(importMcp?.operation.summary)).not.toContain('secret-xyz')
    const scrubbedImport = scrubOperationSecrets(importMcp?.operation)
    expect(scrubbedImport?.payload.raw).toBe('[REDACTED_AFTER_EXECUTION]')

    const sharedEnvScrub = scrubOperationSecrets({
      op: 'profile_shared_env_save',
      label: '更新项目共享变量',
      summary: [],
      payload: {
        projectId: 'demo',
        sharedEnv: [
          { key: 'PUBLIC_URL', type: 'url', value: 'https://example.com' },
          { key: 'OPENAI_API_KEY', type: 'secret', value: 'sk-1234567890' },
        ],
      },
    })
    const envList = sharedEnvScrub?.payload.sharedEnv as Array<{ key: string; value: string }>
    expect(envList[0]?.value).toBe('https://example.com')
    expect(envList[1]?.value).toBe('[REDACTED]')

    const sourceScrub = scrubOperationSecrets({
      op: 'profile_source_save',
      label: '保存项目消息来源配置',
      summary: [],
      payload: {
        projectId: 'demo',
        id: 'feishu',
        value: { enabled: true, config: { appSecret: 'top-secret-abc', chatId: 'oc_123' } },
      },
    })
    const srcCfg = (sourceScrub?.payload.value as { config: Record<string, string> }).config
    expect(srcCfg.appSecret).toBe('[REDACTED]')
    expect(srcCfg.chatId).toBe('oc_123')

    await expect(resolveStudioOperationSpec('propose_save_market_indexes', {
      indexes: ['file:///etc/passwd'],
      reason: '非法协议',
    })).rejects.toThrow()
  })

  it('enforces approval mode matrix (ask / smart / full)', () => {
    expect(normalizeApprovalMode(undefined)).toBe('ask')
    expect(normalizeApprovalMode('invalid')).toBe('ask')
    expect(normalizeApprovalMode('smart')).toBe('smart')
    expect(normalizeApprovalMode('full')).toBe('full')

    const safeOp = { action: 'studio_operation' as const, operation: { destructive: false } }
    const destructiveOp = { action: 'studio_operation' as const, operation: { destructive: true } }
    const stopOp = { action: 'project_stop' as const }
    const dispatchOp = { action: 'task_dispatch' as const }

    expect(shouldRequireApproval('ask', safeOp)).toBe(true)
    expect(shouldRequireApproval('ask', destructiveOp)).toBe(true)
    expect(shouldRequireApproval('ask', dispatchOp)).toBe(true)

    expect(shouldRequireApproval('smart', safeOp)).toBe(false)
    expect(shouldRequireApproval('smart', destructiveOp)).toBe(true)
    expect(shouldRequireApproval('smart', stopOp)).toBe(true)
    expect(shouldRequireApproval('smart', dispatchOp)).toBe(true)

    expect(shouldRequireApproval('full', safeOp)).toBe(false)
    expect(shouldRequireApproval('full', destructiveOp)).toBe(false)
    expect(shouldRequireApproval('full', stopOp)).toBe(false)
    expect(shouldRequireApproval('full', dispatchOp)).toBe(false)
  })
})
