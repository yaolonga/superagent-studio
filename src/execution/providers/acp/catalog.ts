/** Browser-safe declarations shared by the UI and AgentHost. */
import { codeBuddyProvider } from '../codebuddy/provider.ts'
import { geminiProvider } from '../gemini/provider.ts'
import type { RemoteModelOption } from '../../contracts/remote-protocol.ts'
import type { AgentExecutionConfiguration, CliConfigurationCapabilities } from '../shared/agent-defaults.ts'
import type { AgentAuthTerminalLaunch, AgentCredentialCompatibility } from '../../contracts/agent-auth-terminal.ts'

export interface AcpSessionMetadata {
  models?: RemoteModelOption[]
  defaultModel?: string
  configuration?: CliConfigurationCapabilities
}

export interface AcpLaunch {
  args: readonly string[]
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

/** Installed CLI entry points only. See docs/integrations/cli-workers.md for upstream versions. */
export const ACP_CLI_PROVIDERS = [
  geminiProvider,
  { id: 'antigravity', title: 'Google Antigravity CLI', binary: 'antigravity-acp', args: ['acp', '--process-per-session'], explicitPathOnly: true },
  { id: 'qwen', title: 'Qwen Code', binary: 'qwen', args: ['--acp', '--experimental-skills'] },
  { id: 'opencode', title: 'OpenCode', binary: 'opencode', args: ['acp'] },
  { id: 'kimi', title: 'Kimi Code', binary: 'kimi', args: ['acp'] },
  { id: 'copilot', title: 'GitHub Copilot CLI', binary: 'copilot', args: ['--acp'] },
  { id: 'cursor', title: 'Cursor CLI', binary: 'cursor-agent', args: ['acp'] },
  { id: 'qoder', title: 'Qoder CLI', binary: 'qodercli', args: ['--acp'], versionArgs: ['--version'], verifyAcpFlag: true },
  { id: 'trae', title: 'TRAE CLI', binary: 'traecli', args: ['acp', 'serve'], versionArgs: ['--version'] },
  { id: 'kiro', title: 'Kiro CLI', binary: 'kiro-cli', args: ['acp'] },
  { id: 'goose', title: 'Goose', binary: 'goose', args: ['acp'] },
  { id: 'kilo', title: 'Kilo CLI', binary: 'kilo', aliases: ['kilocode'], args: ['acp'] },
  { id: 'vibe', title: 'Mistral Vibe', binary: 'vibe-acp', args: [] },
  { id: 'augment', title: 'Augment Auggie CLI', binary: 'auggie', args: ['--acp'], env: { AUGMENT_DISABLE_AUTO_UPDATE: '1' } },
  { id: 'junie', title: 'JetBrains Junie', binary: 'junie', args: ['--acp=true'] },
  { id: 'droid', title: 'Factory Droid', binary: 'droid', args: ['exec', '--output-format', 'acp-daemon'], env: { DROID_DISABLE_AUTO_UPDATE: 'true', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false' } },
  codeBuddyProvider,
  { id: 'cline', title: 'Cline CLI', binary: 'cline', args: ['--acp'] },
  { id: 'pi', title: 'pi ACP', binary: 'pi-acp', args: [] },
  { id: 'amp', title: 'Amp ACP', binary: 'amp-acp', args: [] },
  { id: 'devin', title: 'Devin CLI', binary: 'devin', args: ['acp'] },
  { id: 'grok', title: 'Grok Build', binary: 'grok', args: ['agent', 'stdio'] },
  { id: 'minimax', title: 'MiniMax Code', binary: 'code-acp', args: ['acp'] },
  { id: 'deepagents', title: 'DeepAgents ACP', binary: 'deepagents-acp', args: [] },
] as const satisfies readonly AcpCliProvider[]
