import { useId } from 'react'
import catalog from '../assets/agent-icons.generated.json'

export type ModelVendor =
  | 'gemini'
  | 'openai'
  | 'claude'
  | 'deepseek'
  | 'qwen'
  | 'kimi'
  | 'minimax'
  | 'doubao'
  | 'grok'
  | 'glm'
  | 'llama'
  | 'mistral'
  | 'default'

const CATALOG_ICONS = new Map(
  Object.entries(catalog).map(([id, { svg }]) => {
    const src = `data:image/svg+xml,${encodeURIComponent(svg)}`
    const darkInk = /#(?:18181b|111111|000000)\b/i.test(svg)
    return [id, { src, darkInk }] as const
  }),
)

const CATALOG_KEY: Partial<Record<ModelVendor, string>> = {
  deepseek: 'dsh',
  qwen: 'qwen',
  kimi: 'kimi',
  minimax: 'minimax',
  doubao: 'doubao',
  grok: 'grok',
}

function matchVendorText(raw: string): ModelVendor | null {
  const s = raw.toLowerCase()
  if (!s) return null
  if (/(?:gemini|gemma|palm|google\/)/.test(s)) return 'gemini'
  if (/(?:claude|anthropic|sonnet|opus|haiku)/.test(s)) return 'claude'
  if (/(?:deepseek|deep-seek|\bdsh\b)/.test(s)) return 'deepseek'
  if (/(?:kimi|moonshot)/.test(s)) return 'kimi'
  if (/(?:minimax|\babab\d)/.test(s)) return 'minimax'
  if (/(?:qwen|qwq|tongyi|dashscope)/.test(s)) return 'qwen'
  if (/(?:doubao|volcengine|bytedance|\bseed[-_/])/.test(s)) return 'doubao'
  if (/(?:grok|\bxai\b|x-ai\/)/.test(s)) return 'grok'
  if (/(?:glm|chatglm|zhipu|bigmodel|cogview)/.test(s)) return 'glm'
  if (/(?:llama|meta-llama|meta\/)/.test(s)) return 'llama'
  if (/(?:mistral|mixtral|codestral|pixtral)/.test(s)) return 'mistral'
  if (/(?:gpt|openai|chatgpt|codex|\bo[134](?:[-_.]|$)|dall-e|whisper|text-embedding)/.test(s)) return 'openai'
  return null
}

/** 优先按模型 ID 识别厂商（兼容 Magpie / OpenRouter 等聚合提供商），未命中再回退到提供商标识。 */
export function detectModelVendor(model: string, provider?: string): ModelVendor {
  return matchVendorText(model) ?? matchVendorText(provider ?? '') ?? 'default'
}

function GeminiSparkle({ size }: { size: number }) {
  const gid = useId().replace(/:/g, '')
  const baseId = `gmb-${gid}`
  const r1 = `gmr1-${gid}`
  const r2 = `gmr2-${gid}`
  return (
    <svg className="model-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <defs>
        <linearGradient id={baseId} x1="0%" y1="100%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#1A73E8" />
          <stop offset="52%" stopColor="#4285F4" />
          <stop offset="100%" stopColor="#7BAAF7" />
        </linearGradient>
        <radialGradient id={r1} cx="12%" cy="12%" r="68%">
          <stop offset="0%" stopColor="#EA4335" />
          <stop offset="48%" stopColor="#FBBC05" stopOpacity="0.92" />
          <stop offset="100%" stopColor="#FBBC05" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={r2} cx="20%" cy="95%" r="62%">
          <stop offset="0%" stopColor="#34A853" />
          <stop offset="55%" stopColor="#34A853" stopOpacity="0.82" />
          <stop offset="100%" stopColor="#34A853" stopOpacity="0" />
        </radialGradient>
      </defs>
      <path
        d="M12 1.2C12.9 7.1 16.9 11.1 22.8 12C16.9 12.9 12.9 16.9 12 22.8C11.1 16.9 7.1 12.9 1.2 12C7.1 11.1 11.1 7.1 12 1.2Z"
        fill={`url(#${baseId})`}
      />
      <path
        d="M12 1.2C12.9 7.1 16.9 11.1 22.8 12C16.9 12.9 12.9 16.9 12 22.8C11.1 16.9 7.1 12.9 1.2 12C7.1 11.1 11.1 7.1 12 1.2Z"
        fill={`url(#${r1})`}
      />
      <path
        d="M12 1.2C12.9 7.1 16.9 11.1 22.8 12C16.9 12.9 12.9 16.9 12 22.8C11.1 16.9 7.1 12.9 1.2 12C7.1 11.1 11.1 7.1 12 1.2Z"
        fill={`url(#${r2})`}
      />
    </svg>
  )
}

function ClaudeStarburst({ size }: { size: number }) {
  return (
    <svg className="model-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#D97757"
        d="M12 2.2l1.25 6.08 4.92-3.9-3.16 5.44 6.19-.19-5.65 2.57 5.26 3.31-6.2-.79 2.38 5.75-4.38-4.46-.61 6.2-1.45-6.06-4.78 4.05 2.97-5.54-6.18.42 5.56-2.78-5.38-3.11 6.21.57-2.59-5.66 4.53 4.31L12 2.2z"
      />
    </svg>
  )
}

function OpenAiMark({ size }: { size: number }) {
  return (
    <svg
      className="model-icon model-icon-mono"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="2.7" />
      <path d="M12 2.6a4.7 4.7 0 0 1 4.1 2.4l-2.3 3.9" />
      <path d="M20.1 7.3a4.7 4.7 0 0 1 0 4.7l-4.5 0" />
      <path d="M20.1 16.7a4.7 4.7 0 0 1-4.1 2.4l-2.2-3.9" />
      <path d="M12 21.4a4.7 4.7 0 0 1-4.1-2.4l2.3-3.9" />
      <path d="M3.9 16.7a4.7 4.7 0 0 1 0-4.7l4.5 0" />
      <path d="M3.9 7.3a4.7 4.7 0 0 1 4.1-2.4l2.2 3.9" />
    </svg>
  )
}

function GlmMark({ size }: { size: number }) {
  return (
    <svg className="model-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="2" y="2" width="20" height="20" rx="5" fill="#3B82F6" />
      <path d="M7 8h10l-7.2 8H17" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function LlamaMark({ size }: { size: number }) {
  return (
    <svg className="model-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="none"
        stroke="#0668E1"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M12 12c-1.8-3-3.6-4.8-5.5-4.8A3.8 3.8 0 0 0 2.7 11c0 3 2.1 5.8 4.4 5.8 1.9 0 3.3-1.6 4.9-4.8 1.6-3.2 3-4.8 4.9-4.8a3.8 3.8 0 0 1 3.8 3.8c0 3-2.1 5.8-4.4 5.8-1.9 0-3.3-1.6-4.3-4.8Z"
      />
    </svg>
  )
}

function MistralMark({ size }: { size: number }) {
  return (
    <svg className="model-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#FFD000" d="M3 4h4v4H3zM17 4h4v4h-4z" />
      <path fill="#FF8C00" d="M3 8h8v4H3zM13 8h8v4h-8z" />
      <path fill="#FA520F" d="M3 12h18v4H3z" />
      <path fill="#E10500" d="M3 16h4v4H3zM10 16h4v4h-4zM17 16h4v4h-4z" />
    </svg>
  )
}

function DefaultModelMark({ size }: { size: number }) {
  return (
    <svg className="model-icon model-icon-muted" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" strokeLinejoin="round" />
      <path d="M12 12 20 7.5M12 12v9M12 12 4 7.5" strokeLinejoin="round" />
    </svg>
  )
}

export function ModelIcon({
  model,
  provider,
  size = 14,
}: {
  model: string
  provider?: string
  size?: number
}) {
  const vendor = detectModelVendor(model, provider)
  const catalogId = CATALOG_KEY[vendor]
  if (catalogId) {
    const icon = CATALOG_ICONS.get(catalogId)
    if (icon) {
      return (
        <img
          className={icon.darkInk ? 'agent-icon model-icon dark-ink' : 'agent-icon model-icon'}
          src={icon.src}
          alt=""
          width={size}
          height={size}
        />
      )
    }
  }
  switch (vendor) {
    case 'gemini':
      return <GeminiSparkle size={size} />
    case 'claude':
      return <ClaudeStarburst size={size} />
    case 'openai':
      return <OpenAiMark size={size} />
    case 'glm':
      return <GlmMark size={size} />
    case 'llama':
      return <LlamaMark size={size} />
    case 'mistral':
      return <MistralMark size={size} />
    default:
      return <DefaultModelMark size={size} />
  }
}
