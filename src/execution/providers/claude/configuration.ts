import { z } from 'zod'
import { modelOverride, portableModel, type AgentExecutionConfiguration } from '../shared/agent-defaults.ts'

export const CLAUDE_PERMISSION_MODES = ['bypassPermissions', 'acceptEdits', 'dontAsk'] as const
const effortLevels = ['low', 'medium', 'high', 'max'] as const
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
