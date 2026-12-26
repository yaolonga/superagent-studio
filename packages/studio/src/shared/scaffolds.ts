export type ScaffoldSourceKind = 'builtin' | 'zip' | 'git' | 'export'

export interface ScaffoldVariable {
  key: string
  label: string
  description?: string
  type: 'text' | 'select' | 'boolean'
  default?: string
  required?: boolean
  pattern?: string
  options?: string[]
}

export interface ScaffoldCommands {
  install?: string
  dev?: string
  build?: string
  test?: string
}

export interface ScaffoldDefaults {
  workflowTemplateId?: string
  skills?: string[]
  mcps?: string[]
}

export interface ScaffoldManifest {
  id: string
  name: string
  description: string
  version: string
  tags: string[]
  cover?: string
  variables: ScaffoldVariable[]
  ignore: string[]
  textExtensions: string[]
  requiredTools: string[]
  commands: ScaffoldCommands
  defaults: ScaffoldDefaults
}

export interface ScaffoldSourceMeta {
  kind: ScaffoldSourceKind
  filename?: string
  provider?: 'github' | 'gitea'
  baseUrl?: string
  repo?: string
  ref?: string
  subpath?: string
  identityRef?: string
  commitSha?: string
  exportedFromProject?: string
  exportedFromPath?: string
  syncedAt?: string
}

export interface ScaffoldSummary {
  id: string
  name: string
  description: string
  version: string
  tags: string[]
  cover?: string
  source: ScaffoldSourceMeta
  fileCount: number
  variableCount: number
  requiredTools: string[]
  defaults: ScaffoldDefaults
  builtin: boolean
  updatedAt: string
}

export interface ScaffoldTreeEntry {
  path: string
  name: string
  kind: 'file' | 'dir'
  size?: number
  binary?: boolean
}

export interface ScaffoldDetail extends ScaffoldSummary {
  manifest: ScaffoldManifest
  files: ScaffoldTreeEntry[]
  /** 当为 true 时，files 仅包含顶层节点，子目录通过 /tree?path= 按需懒加载。 */
  treeLazy?: boolean
}

export interface ScaffoldTreeResponse {
  path?: string
  query?: string
  entries: ScaffoldTreeEntry[]
  truncated?: boolean
}

export interface ScaffoldFileContent {
  path: string
  content: string
  size: number
  binary: boolean
  truncated: boolean
}

export interface ScaffoldToolCheck {
  tool: string
  available: boolean
  version?: string | null
  error?: string | null
}

export interface ScaffoldPreviewFile {
  path: string
  replacements: number
  binary: boolean
  sample?: string
}

export interface ScaffoldPreviewResult {
  scaffoldId: string
  variables: Record<string, string>
  totalFiles: number
  replacedFileCount: number
  ignoredCount: number
  warnings: string[]
  files: ScaffoldPreviewFile[]
}

export interface ScaffoldUpdateCheckResult {
  scaffoldId: string
  supported: boolean
  hasUpdate: boolean
  currentCommit?: string
  latestCommit?: string
  ref?: string
  message: string
}

export interface ScaffoldInitializeResult {
  ok: boolean
  scaffoldId: string
  repo?: string
  branch: string
  devBranchCreated?: boolean
  commitSha?: string
  fileCount: number
  replacedFileCount: number
  targetDir?: string
  nextCommands: ScaffoldCommands
  warnings: string[]
  message: string
}

export const SCAFFOLD_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export const DEFAULT_SCAFFOLD_IGNORE: readonly string[] = [
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.vite',
  '.turbo',
  '.DS_Store',
  '__MACOSX',
  '.env',
  '.env.local',
  '.env.*.local',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.log',
  '.scaffold-meta.json',
]

export const DEFAULT_TEXT_EXTENSIONS: readonly string[] = [
  '.json',
  '.toml',
  '.md',
  '.html',
  '.htm',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.css',
  '.scss',
  '.rs',
  '.yml',
  '.yaml',
  '.txt',
  '.py',
  '.go',
  '.sh',
  '.ps1',
  '.xml',
  '.svg',
]

export const SKIP_RENDER_FILENAMES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'cargo.lock',
  'bun.lockb',
  'poetry.lock',
])

export function isValidScaffoldId(raw: string): boolean {
  return SCAFFOLD_ID_RE.test(String(raw ?? '').trim())
}
