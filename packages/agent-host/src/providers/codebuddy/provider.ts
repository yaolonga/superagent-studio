import { z } from 'zod'
import type { AcpCliProvider, AcpLaunch } from '../acp/catalog.ts'
import { portableModel, type AgentExecutionConfiguration } from '@superagent-studio/contracts/agent-defaults'
import { codeBuddySessionMetadata } from './discovery.ts'

const permissionModes = ['default', 'acceptEdits', 'auto', 'dontAsk', 'plan', 'bypassPermissions'] as const
const permissionLabels = { default: '标准审批', acceptEdits: '自动接受文件编辑', auto: '自动审批',
  dontAsk: '拒绝需要询问的操作', plan: '仅规划', bypassPermissions: '跳过权限检查' }
const modeLabels = {
  default: 'codeBuddyModeDefault',
  acceptEdits: 'codeBuddyModeAcceptEdits',
  auto: 'codeBuddyModeAuto',
  dontAsk: 'codeBuddyModeDontAsk',
  plan: 'codeBuddyModePlan',
  bypassPermissions: 'codeBuddyModeBypass',
} as const

const snapshotValues = z.strictObject({
  model: portableModel,
  permissionMode: z.enum(permissionModes).optional(),
})
// A Profile may explicitly ask to use the CLI default even when Manager supplies a value.
const profileSchema = snapshotValues.extend({
  model: z.union([portableModel.unwrap(), z.literal('')]).optional(),
  permissionMode: z.enum(['', ...permissionModes]).optional(),
})

const codeBuddyConfiguration = {
  providerId: 'codebuddy',
  settingsKey: 'codebuddy',
  snapshotVersion: 1,
  profileSchema,
  snapshotValues,
  defaults: {},
  cliConfiguration: { model: true, sandbox: [], approvalMode: [], permissionMode: permissionModes },
  remoteDefaults: [
    { key: 'model', kind: 'model', label: '默认模型', hint: '留空沿用执行机上的 CodeBuddy 默认模型。' },
    { key: 'permissionMode', kind: 'select', label: '权限模式',
      options: permissionModes.map(value => ({ value, label: permissionLabels[value] })) },
  ],
  editor: {
    rows: [[
      { key: 'model', kind: 'model-text', label: 'codeBuddyModel', hint: 'codeBuddyModelHint',
        placeholder: 'default-model', defaultNote: 'codeBuddyDefaultModel' },
      { key: 'permissionMode', kind: 'select', label: 'codeBuddyPermissionMode', advertised: 'permissionMode', choices: [
        { value: '', label: 'codeBuddyCliDefault', always: true },
        ...permissionModes.map(value => ({ value, label: modeLabels[value] })),
      ] },
    ]],
  },
} as const satisfies AgentExecutionConfiguration

function prepareCodeBuddy(args: readonly string[], values: Record<string, unknown>): AcpLaunch {
  const { model, permissionMode } = profileSchema.parse(values)
  const asksForApproval = permissionMode === 'default' || permissionMode === 'acceptEdits' || permissionMode === 'auto'
  return {
    // Launch options apply to this process. CodeBuddy's session/set_model can persist the CLI default.
    args: [...args, ...(model ? ['--model', model] : []), ...(permissionMode ? ['--permission-mode', permissionMode] : [])],
    ...(asksForApproval ? { permission: (): 'ask' => 'ask' } : {}),
  }
}

function prepareCodeBuddyModelTest(args: readonly string[], model: string | undefined): AcpLaunch {
  const launch = prepareCodeBuddy(args, { model, permissionMode: 'plan' })
  return {
    ...launch,
    args: [...launch.args, '--tools', '', '--strict-mcp-config', '--no-session-persistence',
      '--settings', JSON.stringify({ disableAllHooks: true })],
  }
}

export const codeBuddyProvider = {
  id: codeBuddyConfiguration.providerId,
  title: 'CodeBuddy Code',
  binary: 'codebuddy',
  aliases: ['codebuddy-code'],
  args: ['--acp'],
  configHome: { from: 'DSH_SUPERAGENT_CODEBUDDY_HOME', to: 'CODEBUDDY_CONFIG_DIR' },
  configSchemaVersion: 2,
  executionConfiguration: codeBuddyConfiguration,
  authenticationTerminal: {
    credentialCompatibility: 'independent',
    createLaunch: () => ({
      args: [],
      instructions: '输入 /login 并按提示完成 CodeBuddy 账号登录。CLI 账号认证与 Provider 模型配置分开保存，可以同时使用。',
      configHome: { from: 'DSH_SUPERAGENT_CODEBUDDY_HOME', to: 'CODEBUDDY_CONFIG_DIR' },
    }),
  },
  prepare: prepareCodeBuddy,
  prepareModelTest: prepareCodeBuddyModelTest,
  sessionMetadata: {
    extraArgs: ['--no-session-persistence'],
    timeoutMs: 12_000,
    fallback: { configuration: codeBuddyConfiguration.cliConfiguration },
    read: codeBuddySessionMetadata,
  },
} as const satisfies AcpCliProvider
