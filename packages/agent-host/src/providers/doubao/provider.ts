import { z } from 'zod'
import type { RemoteModelOption } from '@superagent-studio/contracts/remote-protocol'
import type { AcpCliProvider, AcpLaunch, AcpSessionMetadata } from '../acp/catalog.ts'
import { portableModel, type AgentExecutionConfiguration } from '@superagent-studio/contracts/agent-defaults'

const MAX_DOUBAO_MODELS = 200

export const DOUBAO_EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export const DOUBAO_PERMISSION_MODES = ['default', 'auto', 'plan', 'bypass_permissions'] as const

const effortLabels: Record<(typeof DOUBAO_EFFORT_LEVELS)[number], string> = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
}

const permissionLabels: Record<(typeof DOUBAO_PERMISSION_MODES)[number], string> = {
  default: '按需审批',
  auto: '风险操作时确认',
  plan: '只读计划模式',
  bypass_permissions: '跳过权限确认',
}

const modeLocaleKeys: Record<(typeof DOUBAO_PERMISSION_MODES)[number], string> = {
  default: 'doubaoModeDefault',
  auto: 'doubaoModeAuto',
  plan: 'doubaoModePlan',
  bypass_permissions: 'doubaoModeBypass',
}

const snapshotValues = z.strictObject({
  model: portableModel,
  effort: z.enum(DOUBAO_EFFORT_LEVELS).optional(),
  permissionMode: z.enum(DOUBAO_PERMISSION_MODES).optional(),
})

// A Profile may explicitly ask to use the CLI default even when Manager or AgentHost supplies a value.
const profileSchema = snapshotValues.extend({
  model: z.union([portableModel.unwrap(), z.literal('')]).optional(),
  effort: z.enum(['', ...DOUBAO_EFFORT_LEVELS]).optional(),
  permissionMode: z.enum(['', ...DOUBAO_PERMISSION_MODES]).optional(),
})

export const doubaoConfiguration = {
  providerId: 'doubao',
  settingsKey: 'doubao',
  snapshotVersion: 1,
  profileSchema,
  snapshotValues,
  defaults: {},
  cliConfiguration: {
    model: true,
    sandbox: [],
    approvalMode: [],
    effort: DOUBAO_EFFORT_LEVELS,
    permissionMode: DOUBAO_PERMISSION_MODES,
  },
  remoteDefaults: [
    { key: 'model', kind: 'model', label: '默认模型', hint: '留空沿用执行机上的 Doubao CLI 默认模型。' },
    {
      key: 'effort',
      kind: 'select',
      label: '推理强度',
      choicesFromModel: 'supportedEffortLevels',
      options: DOUBAO_EFFORT_LEVELS.map(value => ({ value, label: effortLabels[value] })),
    },
    {
      key: 'permissionMode',
      kind: 'select',
      label: '权限模式',
      options: DOUBAO_PERMISSION_MODES.map(value => ({ value, label: permissionLabels[value] })),
    },
  ],
  editor: {
    rows: [[
      {
        key: 'model',
        kind: 'model-text',
        label: 'doubaoModel',
        hint: 'doubaoModelHint',
        placeholder: 'default-model',
        defaultNote: 'doubaoDefaultModel',
      },
      {
        key: 'effort',
        kind: 'effort',
        label: 'doubaoEffort',
        hint: 'doubaoEffortHint',
        suggestions: 'supportedEffortLevels',
        modelDefault: 'defaultEffortLevel',
        useRuntimeDefault: true,
        defaults: DOUBAO_EFFORT_LEVELS,
        defaultNote: 'doubaoDefaultEffort',
      },
    ], [
      {
        key: 'permissionMode',
        kind: 'select',
        label: 'doubaoPermissionMode',
        advertised: 'permissionMode',
        choices: [
          { value: '', label: 'doubaoCliDefault', always: true },
          ...DOUBAO_PERMISSION_MODES.map(value => ({ value, label: modeLocaleKeys[value] })),
        ],
      },
    ]],
  },
} as const satisfies AgentExecutionConfiguration

export function prepareDoubao(args: readonly string[], values: Record<string, unknown>): AcpLaunch {
  const { model, effort, permissionMode } = profileSchema.parse(values)
  const permission: AcpLaunch['permission'] = permissionMode === 'bypass_permissions'
    ? () => 'allow-once'
    : permissionMode === 'plan'
      ? () => 'deny'
      : () => 'ask'
  return {
    args: [
      ...args,
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      ...(permissionMode ? ['--permission-mode', permissionMode] : []),
    ],
    permission,
  }
}

function prepareDoubaoModelTest(args: readonly string[], model: string | undefined): AcpLaunch {
  return prepareDoubao(args, { model, permissionMode: 'plan' })
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function cleanText(value: unknown, max = 200): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return undefined
  const trimmed = value.trim()
  return trimmed && trimmed.length <= max ? trimmed : undefined
}

function safeModelSlug(value: unknown): string | undefined {
  const text = cleanText(value, 200)
  return text ? portableModel.safeParse(text).data : undefined
}

function safeEffort(value: unknown): (typeof DOUBAO_EFFORT_LEVELS)[number] | undefined {
  return typeof value === 'string' && (DOUBAO_EFFORT_LEVELS as readonly string[]).includes(value)
    ? value as (typeof DOUBAO_EFFORT_LEVELS)[number]
    : undefined
}

function flattenOptions(entries: unknown): Record<string, unknown>[] {
  if (!Array.isArray(entries)) return []
  const flat: Record<string, unknown>[] = []
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if (isRecord(nested)) flat.push(nested)
      }
    } else {
      flat.push(entry)
    }
  }
  return flat
}

/** Extracts models, effort levels, modes and auth status from Doubao ACP `session/new` responses. */
export function doubaoSessionMetadata(result: unknown): AcpSessionMetadata {
  if (!isRecord(result)) return {}

  const models: RemoteModelOption[] = []
  const seen = new Set<string>()
  const pushModel = (slugRaw: unknown, nameRaw?: unknown, descRaw?: unknown) => {
    if (models.length >= MAX_DOUBAO_MODELS) return
    const slug = safeModelSlug(slugRaw)
    if (!slug || seen.has(slug)) return
    seen.add(slug)
    const displayName = cleanText(nameRaw, 160)
    const description = cleanText(descRaw, 500)
    models.push({
      slug,
      ...(displayName && displayName !== slug ? { displayName } : {}),
      ...(description ? { description } : {}),
    })
  }

  const modelState = isRecord(result.models) ? result.models : undefined
  if (Array.isArray(modelState?.availableModels)) {
    for (const entry of modelState.availableModels.slice(0, MAX_DOUBAO_MODELS)) {
      if (isRecord(entry)) pushModel(entry.modelId ?? entry.id ?? entry.value, entry.name, entry.description)
    }
  }

  const configOptions = Array.isArray(result.configOptions) ? result.configOptions.filter(isRecord) : []
  const modelOption = configOptions.find(opt =>
    opt.type === 'select' && (opt.category === 'model' || (!opt.category && opt.id === 'model')))
  if (modelOption) {
    for (const entry of flattenOptions(modelOption.options).slice(0, MAX_DOUBAO_MODELS)) {
      pushModel(entry.value ?? entry.modelId ?? entry.id, entry.name, entry.description)
    }
  }

  const defaultModel = safeModelSlug(modelState?.currentModelId) ?? safeModelSlug(modelOption?.currentValue)
  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({ slug: defaultModel })
  }

  const effortOption = configOptions.find(opt =>
    opt.type === 'select' && (opt.category === 'thought_level' || opt.id === 'effort'))
  const advertisedEfforts = effortOption
    ? [...new Set(flattenOptions(effortOption.options).map(entry => safeEffort(entry.value)).filter(
      (level): level is (typeof DOUBAO_EFFORT_LEVELS)[number] => Boolean(level)))]
    : []
  const defaultEffort = safeEffort(effortOption?.currentValue)

  if (defaultModel && (advertisedEfforts.length || defaultEffort)) {
    const index = models.findIndex(item => item.slug === defaultModel)
    if (index >= 0) {
      models[index] = {
        ...models[index]!,
        ...(defaultEffort ? { defaultEffortLevel: defaultEffort } : {}),
        ...(advertisedEfforts.length ? { supportedEffortLevels: advertisedEfforts } : {}),
      }
    }
  }

  const modeState = isRecord(result.modes) ? result.modes : undefined
  const availableModes = Array.isArray(modeState?.availableModes) ? modeState.availableModes : []
  const offeredModes = DOUBAO_PERMISSION_MODES.filter(mode =>
    availableModes.some((entry: unknown) => isRecord(entry) && entry.id === mode))

  return {
    authentication: 'known-valid',
    ...(models.length ? { models } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    configuration: {
      ...doubaoConfiguration.cliConfiguration,
      ...(offeredModes.length ? { permissionMode: offeredModes } : {}),
    },
  }
}

export const doubaoProvider = {
  id: doubaoConfiguration.providerId,
  title: 'Doubao CLI',
  binary: 'doubao',
  args: ['acp', 'serve'],
  versionArgs: ['--version'],
  verifyAcpFlag: true,
  env: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' },
  probeTimeoutMs: 10_000,
  executionConfiguration: doubaoConfiguration,
  authenticationTerminal: {
    credentialCompatibility: 'unknown',
    createLaunch: () => ({
      args: ['login'],
      instructions: '请使用豆包 App 扫描终端中的二维码完成登录。如需切换账号，可先执行 doubao logout。登录凭据保存在 AgentHost 运行用户的配置目录中。',
    }),
  },
  prepare: prepareDoubao,
  prepareModelTest: prepareDoubaoModelTest,
  sessionMetadata: {
    timeoutMs: 12_000,
    fallback: { configuration: doubaoConfiguration.cliConfiguration },
    read: doubaoSessionMetadata,
  },
} as const satisfies AcpCliProvider
