import { z } from 'zod'
import { modelOverride, portableModel, type AgentExecutionConfiguration } from '@superagent-studio/contracts/agent-defaults'

export const GEMINI_SANDBOX_MODES = ['cli-default', 'enabled', 'disabled'] as const
export const GEMINI_APPROVAL_MODES = ['cli-default', 'default', 'auto_edit', 'yolo', 'plan'] as const
const profileSchema = z.strictObject({
  model: modelOverride,
  sandbox: z.enum(GEMINI_SANDBOX_MODES).optional(),
  approvalMode: z.enum(GEMINI_APPROVAL_MODES).optional(),
})

type GeminiExecutionOptions = Required<z.infer<typeof profileSchema>>
const defaults: GeminiExecutionOptions = { model: '', sandbox: 'cli-default', approvalMode: 'cli-default' }

export const geminiConfiguration = {
  providerId: 'gemini',
  settingsKey: 'gemini',
  snapshotVersion: 1,
  profileSchema,
  runtimeSchema: profileSchema.extend({ model: z.string().max(200).regex(/^[^\x00-\x1f\x7f]*$/).optional() }),
  snapshotValues: profileSchema.extend({ model: portableModel }),
  defaults,
  cliConfiguration: { model: true, sandbox: GEMINI_SANDBOX_MODES, approvalMode: GEMINI_APPROVAL_MODES },
  remoteDefaults: [
    { key: 'model', kind: 'model', label: '默认模型', hint: '留空时使用执行机上的 Gemini CLI 默认模型。' },
    {
      key: 'sandbox',
      kind: 'select',
      label: '沙箱模式',
      options: [
        { value: 'cli-default', label: '沿用 CLI 默认' },
        { value: 'enabled', label: '开启沙箱' },
        { value: 'disabled', label: '关闭沙箱' },
      ],
    },
    {
      key: 'approvalMode',
      kind: 'select',
      label: '审批模式',
      options: [
        { value: 'cli-default', label: '沿用 CLI 默认' },
        { value: 'default', label: '默认询问' },
        { value: 'auto_edit', label: '自动接受编辑' },
        { value: 'yolo', label: '自动批准所有工具' },
        { value: 'plan', label: '仅规划（只读）' },
      ],
    },
  ],
  editor: {
    missingConfigurationHint: 'geminiConfigurationUnavailable',
    missingModelsHint: 'geminiModelsUnavailable',
    rows: [[
      { key: 'model', kind: 'model-select', label: 'geminiModel', hint: 'geminiModelHint', defaultNote: 'geminiDefaultModel',
        choices: [{ value: '', label: 'geminiCliDefault', always: true }, { value: 'auto', label: 'geminiModelAuto' }] },
    ], [
      { key: 'sandbox', kind: 'select', label: 'geminiSandbox', hint: 'geminiSandboxHint', advertised: 'sandbox', choices: [
        { value: 'cli-default', label: 'geminiCliDefault', always: true },
        { value: 'enabled', label: 'geminiSandboxEnabled' }, { value: 'disabled', label: 'geminiSandboxDisabled' },
      ] },
      { key: 'approvalMode', kind: 'select', label: 'geminiApprovalMode', hint: 'geminiApprovalModeHint', advertised: 'approvalMode', choices: [
        { value: 'cli-default', label: 'geminiCliDefault', always: true }, { value: 'default', label: 'geminiApprovalDefault' },
        { value: 'auto_edit', label: 'geminiApprovalAutoEdit' }, { value: 'yolo', label: 'geminiApprovalYolo' },
        { value: 'plan', label: 'geminiApprovalPlan' },
      ] },
    ]],
  },
} as const satisfies AgentExecutionConfiguration
