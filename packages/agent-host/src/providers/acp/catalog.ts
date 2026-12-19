/** Browser-safe declarations shared by the UI and AgentHost. */
import { codeBuddyProvider } from '../codebuddy/provider.ts'
import { doubaoProvider } from '../doubao/provider.ts'
import { geminiProvider } from '../gemini/provider.ts'
import { sessionCli } from './session-options.ts'
import type { RemoteModelOption } from '@superagent-studio/contracts/remote-protocol'
import type { AgentExecutionConfiguration, CliConfigurationCapabilities } from '@superagent-studio/contracts/agent-defaults'
import type { AgentAuthTerminalLaunch, AgentCredentialCompatibility } from '@superagent-studio/contracts/agent-auth-terminal'

export interface AcpSessionMetadata {
  models?: RemoteModelOption[]
  defaultModel?: string
  defaultEffort?: string
  authentication?: 'known-valid' | 'required' | 'unknown'
  configuration?: CliConfigurationCapabilities
}

export interface AcpLaunch {
  args: readonly string[]
  sessionModel?: string
  env?: Readonly<Record<string, string>>
  model?: string
  mode?: string
  requireAdvertisedMode?: boolean
  permission?: (kind: unknown) => 'allow-once' | 'ask' | 'deny'
}

export interface AcpCliProvider {
  id: string
  title: string
  binary: string
  args: readonly string[]
  aliases?: readonly string[]
  /** Ambiguous desktop launchers must not be discovered via PATH. */
  explicitPathOnly?: boolean
  versionArgs?: readonly string[]
  /** Some npm CLIs boot their entire application even for --version. */
  npmBin?: { package: string; entry: string }
  probeTimeoutMs?: number
  /** Some installed releases predate the documented ACP entry point. */
  verifyAcpFlag?: boolean
  env?: Readonly<Record<string, string>>
  configHome?: { from: string; to: string }
  configSchemaVersion?: number
  prepare?: (args: readonly string[], options: Record<string, unknown>) => AcpLaunch
  /** Optional CLI-specific restrictions for an isolated, standalone model test. */
  prepareModelTest?: (args: readonly string[], model: string | undefined) => AcpLaunch
  sessionMetadata?: {
    readonly extraArgs?: readonly string[]
    readonly env?: Readonly<Record<string, string>>
    readonly timeoutMs?: number
    readonly fallback: AcpSessionMetadata
    read(session: unknown): AcpSessionMetadata
  }
  executionConfiguration?: AgentExecutionConfiguration
  authenticationTerminal?: {
    credentialCompatibility: AgentCredentialCompatibility
    createLaunch(environment: NodeJS.ProcessEnv): AgentAuthTerminalLaunch
  }
}

/** Opt in trusted, fixed CLI entry points to a single default-model prompt without additional options. */
function defaultModelCli<const Cli extends AcpCliProvider>(cli: Cli) {
  return { ...cli, prepareModelTest: (args: readonly string[]): AcpLaunch => ({ args }) }
}

/** Installed CLI entry points only. See docs/integrations/cli-workers.md for upstream versions. */
export const ACP_CLI_PROVIDERS = [
  geminiProvider,
  defaultModelCli({ id: 'antigravity', title: 'Google Antigravity CLI', binary: 'antigravity-acp', args: ['acp', '--process-per-session'], explicitPathOnly: true }),
  sessionCli({ id: 'qwen', title: 'Qwen Code', binary: 'qwen', args: ['--acp', '--experimental-skills'], configHome: { from: 'DSH_SUPERAGENT_QWEN_HOME', to: 'QWEN_HOME' } },
    { args: [], instructions: '在 Qwen Code 终端输入 /auth，按提示选择认证方式。' }),
  sessionCli({ id: 'opencode', title: 'OpenCode', binary: 'opencode', args: ['acp'], configHome: { from: 'DSH_SUPERAGENT_OPENCODE_HOME', to: 'OPENCODE_CONFIG_DIR' } },
    { args: ['auth', 'login'], instructions: '在 OpenCode 终端选择供应商并完成认证。' }),
  sessionCli({ id: 'kimi', title: 'Kimi Code', binary: 'kimi', args: ['acp'], configHome: { from: 'DSH_SUPERAGENT_KIMI_HOME', to: 'KIMI_CODE_HOME' } },
    { args: ['login'], instructions: '打开 Kimi Code 输出的授权网址，按提示输入设备码。' }),
  sessionCli({ id: 'copilot', title: 'GitHub Copilot CLI', binary: 'copilot', args: ['--acp'] },
    { args: ['login', '--device-code'], instructions: '在浏览器打开 GitHub 授权网址并输入终端中的设备码。' }),
  sessionCli({ id: 'cursor', title: 'Cursor CLI', binary: 'cursor-agent', args: ['acp'] }),
  defaultModelCli({ id: 'qoder', title: 'Qoder CLI', binary: 'qodercli', args: ['--acp'], versionArgs: ['--version'], verifyAcpFlag: true }),
  defaultModelCli({ id: 'trae', title: 'TRAE CLI', binary: 'traecli', args: ['acp', 'serve'], versionArgs: ['--version'] }),
  defaultModelCli({ id: 'kiro', title: 'Kiro CLI', binary: 'kiro-cli', args: ['acp'] }),
  defaultModelCli({ id: 'goose', title: 'Goose', binary: 'goose', args: ['acp'] }),
  defaultModelCli({ id: 'kilo', title: 'Kilo CLI', binary: 'kilo', aliases: ['kilocode'], args: ['acp'] }),
  defaultModelCli({ id: 'vibe', title: 'Mistral Vibe', binary: 'vibe-acp', args: [] }),
  defaultModelCli({ id: 'augment', title: 'Augment Auggie CLI', binary: 'auggie', args: ['--acp'], env: { AUGMENT_DISABLE_AUTO_UPDATE: '1' } }),
  defaultModelCli({ id: 'junie', title: 'JetBrains Junie', binary: 'junie', args: ['--acp=true'] }),
  defaultModelCli({ id: 'droid', title: 'Factory Droid', binary: 'droid', args: ['exec', '--output-format', 'acp-daemon'], env: { DROID_DISABLE_AUTO_UPDATE: 'true', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false' } }),
  codeBuddyProvider,
  doubaoProvider,
  defaultModelCli({ id: 'cline', title: 'Cline CLI', binary: 'cline', args: ['--acp'] }),
  defaultModelCli({ id: 'pi', title: 'pi ACP', binary: 'pi-acp', args: [] }),
  defaultModelCli({ id: 'amp', title: 'Amp ACP', binary: 'amp-acp', args: [] }),
  defaultModelCli({ id: 'devin', title: 'Devin CLI', binary: 'devin', args: ['acp'] }),
  defaultModelCli({ id: 'grok', title: 'Grok Build', binary: 'grok', args: ['agent', 'stdio'] }),
  defaultModelCli({ id: 'minimax', title: 'MiniMax Code', binary: 'code-acp', args: ['acp'] }),
  defaultModelCli({ id: 'deepagents', title: 'DeepAgents ACP', binary: 'deepagents-acp', args: [] }),
] as const satisfies readonly AcpCliProvider[]
