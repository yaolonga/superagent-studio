import { z } from 'zod'
import { modelOverride, portableModel, type AgentExecutionConfiguration } from '@superagent-studio/contracts/agent-defaults'

export const CLAUDE_PERMISSION_MODES = ['bypassPermissions', 'acceptEdits', 'dontAsk'] as const
const effortLevels = ['low', 'medium', 'high', 'max'] as const
const effortLabels = { low: '低', medium: '中', high: '高', max: '最高' }
const permissionLabels = { bypassPermissions: '跳过权限检查', acceptEdits: '自动接受文件编辑', dontAsk: '拒绝需要询问的操作' }
const profileSchema = z.strictObject({
  model: modelOverride,
  effort: z.string().trim().optional(),
  permissionMode: z.enum(CLAUDE_PERMISSION_MODES).optional(),
})

export type ClaudeExecutionOptions = Required<z.infer<typeof profileSchema>>
const defaults: ClaudeExecutionOptions = { model: '', effort: '', permissionMode: 'bypassPermissions' }

export const claudeConfiguration = {
  providerId: 'claude-code',
  settingsKey: 'claude',
  snapshotVersion: 1,
  profileSchema,
  snapshotValues: profileSchema.extend({ model: portableModel, effort: z.enum(effortLevels).optional() }),
  defaults,
  cliConfiguration: { model: true, sandbox: [], approvalMode: [], effort: effortLevels, permissionMode: CLAUDE_PERMISSION_MODES },
  remoteDefaults: [
    { key: 'model', kind: 'model', label: '默认模型', hint: '留空沿用执行机上的 Claude Code 默认模型。' },
    { key: 'effort', kind: 'select', label: '推理强度', choicesFromModel: 'supportedEffortLevels',
      options: effortLevels.map(value => ({ value, label: effortLabels[value] })) },
    { key: 'permissionMode', kind: 'select', label: '权限模式',
      options: CLAUDE_PERMISSION_MODES.map(value => ({ value, label: permissionLabels[value] })) },
  ],
  editor: {
    runtimeSection: { title: 'claudeRuntime', hint: 'claudeRuntimeHint', choiceLabel: 'driverClaude', authLabel: 'claudeAuth' },
    rows: [[
      { key: 'model', kind: 'model-text', label: 'claudeModel', hint: 'claudeModelHint', defaultNote: 'claudeDefaultModel',
        placeholder: 'sonnet / opus' },
      { key: 'effort', kind: 'effort', label: 'claudeEffort', hint: 'claudeEffortHint', suggestions: 'supportedEffortLevels',
        modelDefault: 'defaultEffortLevel', useRuntimeDefault: true, defaults: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultNote: 'claudeDefaultEffort' },
    ], [
      { key: 'permissionMode', kind: 'segments', label: 'claudePermissionMode', hint: 'claudePermissionModeHint',
        choices: CLAUDE_PERMISSION_MODES.map(value => ({ value })) },
    ]],
  },
} as const satisfies AgentExecutionConfiguration
