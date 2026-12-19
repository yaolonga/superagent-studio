import { normalizeCatalogModelList } from '../../shared/model-list.js'
import { CODEX_DEFAULT_BASE_INSTRUCTIONS } from './base-instructions.js'

export interface CodexCatalogModelEntry {
  slug: string
  display_name: string
  description: string
  base_instructions: string
  default_reasoning_level: 'low' | 'medium' | 'high'
  supported_reasoning_levels: Array<{ effort: string; description: string }>
  shell_type: 'unified_exec'
  visibility: 'list'
  supported_in_api: boolean
  priority: number
  support_verbosity: boolean
  default_verbosity: null
  apply_patch_tool_type: 'freeform'
  truncation_policy: { mode: 'tokens'; limit: number }
  experimental_supported_tools: string[]
  input_modalities: string[]
  context_window: number
  effective_context_window_percent: number
  supports_search_tool: boolean
  supports_parallel_tool_calls: boolean
  supports_reasoning_summaries: boolean
}

export function buildCodexModelCatalog(params: {
  providerName: string
  providerDisplayName?: string | null
  models: readonly string[]
  defaultModel?: string | null
  compactPreview?: boolean
}): { models: CodexCatalogModelEntry[] } | null {
  const ordered = normalizeCatalogModelList(params.models, params.defaultModel)
  if (!ordered.length) return null
  const providerLabel = params.providerDisplayName?.trim() || params.providerName
  const instructions = params.compactPreview
    ? `<Codex 标准系统提示词（${CODEX_DEFAULT_BASE_INSTRUCTIONS.length} 字符，写入磁盘时自动填充完整内容）>`
    : CODEX_DEFAULT_BASE_INSTRUCTIONS

  return {
    models: ordered.map((slug, idx) => ({
      slug,
      display_name: slug,
      description: `${slug} via ${providerLabel}`,
      base_instructions: instructions,
      default_reasoning_level: 'high',
      supported_reasoning_levels: [
        { effort: 'low', description: '' },
        { effort: 'medium', description: '' },
        { effort: 'high', description: '' },
        { effort: 'xhigh', description: '' },
      ],
      shell_type: 'unified_exec',
      visibility: 'list',
      supported_in_api: true,
      priority: idx + 1,
      support_verbosity: false,
      default_verbosity: null,
      apply_patch_tool_type: 'freeform',
      truncation_policy: { mode: 'tokens', limit: 10_000 },
      experimental_supported_tools: [],
      input_modalities: ['text', 'image'],
      context_window: 256_000,
      effective_context_window_percent: 95,
      supports_search_tool: true,
      supports_parallel_tool_calls: true,
      supports_reasoning_summaries: true,
    })),
  }
}
