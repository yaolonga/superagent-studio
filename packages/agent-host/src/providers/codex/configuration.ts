import { z } from 'zod'
import { modelOverride, portableModel, type AgentExecutionConfiguration } from '@superagent-studio/contracts/agent-defaults'

export const CODEX_SANDBOX_MODES = ['workspace-write', 'read-only', 'danger-full-access'] as const
const reasoningEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const
const reasoningLabels = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高' }
const sandboxLabels = { 'read-only': '只读', 'workspace-write': '工作区可写', 'danger-full-access': '完全访问' }
const profileSchema = z.strictObject({
  model: modelOverride,
  reasoningEffort: z.string().trim().optional(),
  sandbox: z.enum(CODEX_SANDBOX_MODES).optional(),
})

export type CodexExecutionOptions = Required<z.infer<typeof profileSchema>>
const defaults: CodexExecutionOptions = { model: '', reasoningEffort: '', sandbox: 'workspace-write' }

export const codexConfiguration = {
  providerId: 'codex',
  settingsKey: 'codex',
  snapshotVersion: 1,
  profileSchema,
  snapshotValues: profileSchema.extend({ model: portableModel, reasoningEffort: z.enum(reasoningEfforts).optional() }),
  defaults,
  cliConfiguration: { model: true, sandbox: CODEX_SANDBOX_MODES, approvalMode: [], reasoningEffort: reasoningEfforts },
  remoteDefaults: [
    { key: 'model', kind: 'model', label: '默认模型', hint: '留空时使用执行机上的 Codex 默认模型。' },
    { key: 'reasoningEffort', kind: 'select', label: '思考程度', choicesFromModel: 'supportedReasoningLevels',
      options: reasoningEfforts.map(value => ({ value, label: reasoningLabels[value] })) },
    { key: 'sandbox', kind: 'select', label: '沙箱权限', options: CODEX_SANDBOX_MODES.map(value => ({ value, label: sandboxLabels[value] })) },
  ],
  editor: {
    runtimeSection: { title: 'codexRuntime', hint: 'codexRuntimeHint', choiceLabel: 'driverCodex', authLabel: 'codexAuth' },
    rows: [[
      { key: 'model', kind: 'model-text', label: 'codexModel', hint: 'codexModelHint', defaultNote: 'codexDefaultModel',
        placeholder: 'o4-mini / gpt-5-codex' },
      { key: 'reasoningEffort', kind: 'effort', label: 'codexReasoningEffort', hint: 'codexReasoningEffortHint',
        suggestions: 'supportedReasoningLevels', modelDefault: 'defaultReasoningLevel', defaults: ['low', 'medium', 'high', 'xhigh'],
        defaultNote: 'codexDefaultEffort' },
    ], [
      { key: 'sandbox', kind: 'segments', label: 'codexSandbox', hint: 'codexSandboxHint',
        choices: CODEX_SANDBOX_MODES.map(value => ({ value })) },
    ]],
  },
} as const satisfies AgentExecutionConfiguration
