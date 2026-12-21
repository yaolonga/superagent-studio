import type { AcpCliProvider, AcpLaunch, AcpSessionMetadata } from '../acp/catalog.ts'
import { geminiConfiguration } from './configuration.ts'

type GeminiRuntimeOptions = typeof geminiConfiguration.runtimeSchema._output

const fallbackConfiguration = { ...geminiConfiguration.cliConfiguration, approvalMode: ['cli-default'] }

export const geminiProvider = {
  id: geminiConfiguration.providerId,
  title: 'Gemini CLI',
  binary: 'gemini',
  args: ['--acp'],
  versionArgs: ['--version'],
  executionConfiguration: geminiConfiguration,
  configSchemaVersion: 2,
  configHome: { from: 'DSH_SUPERAGENT_GEMINI_HOME', to: 'GEMINI_CLI_HOME' },
  authenticationTerminal: {
    credentialCompatibility: 'unknown',
    createLaunch: () => ({
      args: [],
      configHome: { from: 'DSH_SUPERAGENT_GEMINI_HOME', to: 'GEMINI_CLI_HOME' },
      instructions: '首次启动时选择 Google 登录；如需重新登录，在 Gemini CLI 中输入 /auth signin。登录凭据保存在 AgentHost 运行用户的配置目录中。',
    }),
  },
  prepare: prepareGemini,
  prepareModelTest: prepareGeminiModelTest,
  sessionMetadata: {
    extraArgs: ['--extensions', 'none', '--allowed-mcp-server-names', 'superagent-standalone-test-no-servers'],
    env: { GEMINI_SANDBOX: 'false', NO_BROWSER: 'true' },
    timeoutMs: 45_000,
    fallback: { configuration: fallbackConfiguration },
    read: geminiSessionMetadata,
  },
  npmBin: { package: '@google/gemini-cli', entry: 'dist/index.js' },
  probeTimeoutMs: 15_000,
} as const satisfies AcpCliProvider

export function prepareGemini(args: readonly string[], values: Record<string, unknown>): AcpLaunch {
  const options = geminiConfiguration.runtimeSchema.parse(values)
  const mode = options.approvalMode === 'cli-default' ? undefined : options.approvalMode
  return {
    args: geminiArgs(args, options), env: geminiEnvironment(options), model: options.model, mode,
    requireAdvertisedMode: mode === 'plan',
    permission: kind => mode === 'plan' ? 'deny'
      : mode === 'yolo' || (mode === 'auto_edit' && kind === 'edit') ? 'allow-once' : 'ask',
  }
}

function prepareGeminiModelTest(args: readonly string[], model: string | undefined): AcpLaunch {
  const launch = prepareGemini(args, { model, approvalMode: 'plan' })
  return {
    ...launch,
    args: [...launch.args, '--extensions', 'none', '--allowed-mcp-server-names', 'superagent-standalone-test-no-servers'],
  }
}

function geminiArgs(args: readonly string[], options: GeminiRuntimeOptions): string[] {
  return [...args,
    ...(options.model ? ['--model', options.model] : []),
    ...(options.sandbox === 'enabled' ? ['--sandbox=true'] : options.sandbox === 'disabled' ? ['--sandbox=false'] : []),
    ...(options.approvalMode && options.approvalMode !== 'cli-default' ? ['--approval-mode', options.approvalMode] : []),
  ]
}

function geminiEnvironment(options: GeminiRuntimeOptions): Record<string, string> {
  return options.sandbox === 'enabled' ? { GEMINI_SANDBOX: 'true' }
    : options.sandbox === 'disabled' ? { GEMINI_SANDBOX: 'false' } : {}
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown, max = 200): string | undefined => typeof value === 'string'
  && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined

export function geminiSessionMetadata(result: unknown): AcpSessionMetadata {
  if (!isRecord(result)) return {}
  const models: NonNullable<AcpSessionMetadata['models']> = []
  const seen = new Set<string>()
  const state = isRecord(result.models) ? result.models : undefined
  if (Array.isArray(state?.availableModels)) {
    for (const entry of state.availableModels.slice(0, 200)) {
      if (!isRecord(entry)) continue
      const slug = text(entry.modelId)
      if (!slug || seen.has(slug)) continue
      seen.add(slug)
      const displayName = text(entry.name, 160)
      const description = text(entry.description, 500)
      models.push({ slug, ...(displayName ? { displayName } : {}), ...(description ? { description } : {}) })
    }
  }
  const defaultModel = text(state?.currentModelId)
  const modeState = isRecord(result.modes) ? result.modes : undefined
  const offeredModes = Array.isArray(modeState?.availableModes) ? modeState.availableModes : []
  const approvalMode = geminiConfiguration.cliConfiguration.approvalMode.filter(mode =>
    mode === 'cli-default' || offeredModes.some(entry => isRecord(entry) && entry.id === mode))
  return {
    ...(models.length ? { models } : {}), ...(defaultModel ? { defaultModel } : {}),
    configuration: { ...fallbackConfiguration, approvalMode },
  }
}
