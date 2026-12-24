import type {
  LocalAgentCapabilities,
  LocalAgentConfigInput,
  LocalAgentConfigPreview,
  LocalAgentId,
  LocalAgentModelSource,
  LocalAgentProbeOutcome,
  ProfileWorkspaceLayout,
  ProviderConfig,
} from '../../../shared/types.js'
import type { RootLayout } from '../../infra/config.js'
import type { RtExecResult } from '../../infra/runtime.js'
import type { AgentDefaultsDefinition } from './shared/execution-defaults.js'

export interface LocalAgentProbeOptions {
  checkUpdate?: boolean
  explicitConfigHome?: string | null
  /** 仅用于测试或显式补充非 PATH 候选目录；生产环境自动扫描常见安装位置。 */
  extraSystemCandidates?: string[]
}

export interface LocalAgentSavedConfig {
  modelSource: LocalAgentModelSource
  providerName: string | null
  model: string | null
  catalogModels?: string[] | null
  updatedAt: string | null
}

/** 由单个智能体适配器定义的原生 CLI 登录会话，不序列化也不返回给浏览器。 */
export interface LocalAgentAuthSessionSpec {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string | undefined>
  instructions: string
}

export interface LocalAgentAuthenticationAdapter {
  createTerminalSession: (agent: LocalAgentProbeOutcome) => Promise<LocalAgentAuthSessionSpec | null>
}

export interface LocalAgentRuntimeDeps {
  paths: Pick<
    RootLayout,
    | 'root'
    | 'configDir'
    | 'configFile'
    | 'toolchain'
    | 'node'
    | 'agentsDir'
    | 'agentsEnvFile'
    | 'cache'
    | 'bin'
  >
  runtimeHome: string
  usesWsl: boolean
  run: (
    cmd: string,
    args: string[],
    timeout?: number,
    extraEnv?: Record<string, string | undefined>,
    cwd?: string,
    maxBuffer?: number,
  ) => Promise<RtExecResult>
  exists: (path: string) => boolean
  readJson: <T = any>(path: string) => T | undefined
  readText?: (path: string) => string
  writeText: (path: string, content: string, mode?: number) => void
  writeTextAtomic: (path: string, content: string, mode?: number) => void
  chmod?: (path: string, mode: number) => void
  mkdir: (path: string) => void
  moveDir: (from: string, to: string) => Promise<void>
  removeTree: (path: string) => Promise<void>
  listDirNames: (path: string) => string[]
  proxyEnv: () => Record<string, string>
  listProviders?: () => ProviderConfig[]
  readProviderSecret?: (envName: string) => string | null
}

export interface AgentConfigAdapter {
  readonly executionDefaults?: AgentDefaultsDefinition
  configure?: (input: LocalAgentConfigInput) => Promise<LocalAgentProbeOutcome>
  preview?: (input: LocalAgentConfigInput) => Promise<LocalAgentConfigPreview>
  restore?: (backupId: string) => Promise<LocalAgentProbeOutcome>
  syncFromProviders?: () => Promise<boolean>
}

export type AgentProfileOverrides = Readonly<Record<string, string | null | undefined>>

/** 项目启动只需要已验证的可执行文件和环境，无需等待登录状态、模型目录或备份。 */
export type LocalAgentRuntimeBinding = Pick<
  LocalAgentProbeOutcome,
  'id' | 'name' | 'available' | 'source' | 'binPath' | 'env' | 'probeFailed' | 'runtimePathDirs'
>

/** 安装和探测由本机策略管理，各智能体按需提供配置能力。 */
export interface LocalAgentStrategy {
  readonly id: LocalAgentId
  readonly name: string
  readonly description: string
  readonly npmPackage: string
  readonly capabilities: LocalAgentCapabilities
  readonly injectedEnvKeys: readonly string[]
  readonly profileWorkspace?: ProfileWorkspaceLayout
  readonly profileConfigHome?: { readonly profileKey: string; readonly envKey: string }
  readonly configAdapter?: AgentConfigAdapter
  readonly authenticationAdapter?: LocalAgentAuthenticationAdapter
  probe: (options?: LocalAgentProbeOptions) => Promise<LocalAgentProbeOutcome>
  probeRuntime?: () => Promise<LocalAgentRuntimeBinding>
  install: (options?: { checkUpdate?: boolean }) => Promise<LocalAgentProbeOutcome>
  upgrade: (options?: { checkUpdate?: boolean }) => Promise<LocalAgentProbeOutcome>
  uninstall: () => Promise<LocalAgentProbeOutcome>
  resolveInjectedEnv: (
    outcome: LocalAgentRuntimeBinding,
    profileOverrides?: AgentProfileOverrides | null,
  ) => Record<string, string>
}
