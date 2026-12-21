import type {
  EnvFieldType,
  ProfileSharedVar,
  ProfileSkillEnvState,
  SkillEnvField,
} from '../../../shared/types.js'

export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const VALID_ENV_TYPES: EnvFieldType[] = ['text', 'secret', 'number', 'boolean']
const NUMERIC_RE = /^-?\d+(?:\.\d+)?$/

export function parseEnvFieldType(raw: unknown, key: string): EnvFieldType {
  if (raw === undefined || raw === null || raw === '') return 'text'
  if (typeof raw === 'string' && VALID_ENV_TYPES.includes(raw as EnvFieldType)) {
    return raw as EnvFieldType
  }
  throw new Error(`环境变量 ${key} 的 type 仅支持 text、secret、number 或 boolean`)
}

export function validateAndNormalizeEnvValue(
  field: Pick<SkillEnvField, 'key' | 'type'>,
  raw: unknown,
  contextLabel = '环境变量',
): string {
  if (field.type === 'number') {
    const trimmed = String(raw ?? '').trim()
    if (!NUMERIC_RE.test(trimmed) || !Number.isFinite(Number(trimmed))) {
      throw new Error(`${contextLabel}「${field.key}」必须是有效数字`)
    }
    return String(Number(trimmed))
  }
  if (field.type === 'boolean') {
    if (typeof raw === 'boolean') return raw ? 'true' : 'false'
    const lower = String(raw ?? '')
      .trim()
      .toLowerCase()
    if (lower === 'true' || lower === 'false') return lower
    throw new Error(`${contextLabel}「${field.key}」必须是布尔值 true 或 false`)
  }
  return String(raw ?? '')
}

export function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function mcpEnvVarName(mcpId: string, key: string): string {
  const safeId = mcpId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return `DSH_MCP_${safeId}_${key}`
}

export function normalizeEnvFields(rawEnv: unknown): SkillEnvField[] {
  const envFields: SkillEnvField[] = []
  const seenKeys = new Set<string>()
  if (!Array.isArray(rawEnv)) return envFields
  for (const item of rawEnv) {
    if (!item || typeof item !== 'object') continue
    const key = String((item as any).key ?? '').trim()
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`环境变量名不合法：${key || '(空)'}（仅支持字母、数字与下划线）`)
    }
    if (seenKeys.has(key)) throw new Error(`存在重复的环境变量名：${key}`)
    seenKeys.add(key)
    const type = parseEnvFieldType((item as any).type, key)
    const rawDefault = (item as any).defaultValue
    const hasDefault = rawDefault !== undefined && rawDefault !== null && String(rawDefault) !== ''
    const defaultValue = hasDefault
      ? validateAndNormalizeEnvValue({ key, type }, rawDefault, '默认值')
      : undefined
    envFields.push({
      key,
      label: String((item as any).label ?? key).trim() || key,
      type,
      placeholder: (item as any).placeholder !== undefined ? String((item as any).placeholder) : undefined,
      required: (item as any).required === true,
      defaultValue,
    })
  }
  return envFields
}

export function redactGroupedEnv<T extends { id: string; env: SkillEnvField[] }>(
  itemIds: string[],
  rawEnv: Record<string, Record<string, string>> | undefined,
  catalog: T[],
): ProfileSkillEnvState {
  const map = new Map(catalog.map((item) => [item.id, item]))
  const values: Record<string, Record<string, string>> = {}
  const configuredSecrets: Record<string, string[]> = {}

  for (const id of itemIds) {
    const meta = map.get(id)
    const secretKeys = new Set((meta?.env ?? []).filter((e) => e.type === 'secret').map((e) => e.key))
    const stored = rawEnv?.[id] ?? {}
    const cleanVals: Record<string, string> = {}
    const secrets: string[] = []
    for (const [k, v] of Object.entries(stored)) {
      if (secretKeys.has(k)) {
        if (v) secrets.push(k)
        cleanVals[k] = ''
      } else {
        cleanVals[k] = String(v ?? '')
      }
    }
    values[id] = cleanVals
    configuredSecrets[id] = secrets
  }
  return { values, configuredSecrets }
}

export function redactSharedEnv(rawShared: ProfileSharedVar[] | undefined): ProfileSharedVar[] {
  if (!Array.isArray(rawShared)) return []
  return rawShared
    .filter((item) => item && typeof item === 'object' && ENV_KEY_RE.test(String(item.key ?? '')))
    .map((item) => {
      const type = parseEnvFieldType(item.type, item.key)
      const isSecret = type === 'secret'
      const rawVal = typeof item.value === 'string' ? item.value : ''
      return {
        key: item.key,
        label: item.label?.trim() || item.key,
        type,
        value: isSecret ? '' : rawVal,
        ...(isSecret ? { hasSecret: Boolean(rawVal) } : {}),
      }
    })
}

export function mergeSharedEnv(
  prevShared: ProfileSharedVar[] | undefined,
  inputShared: unknown,
): ProfileSharedVar[] {
  if (!Array.isArray(inputShared)) {
    return Array.isArray(prevShared) ? prevShared : []
  }
  const prevMap = new Map((prevShared ?? []).map((item) => [item.key, item]))
  const seen = new Set<string>()
  const next: ProfileSharedVar[] = []
  for (const raw of inputShared) {
    if (!raw || typeof raw !== 'object') continue
    const entry = raw as Partial<ProfileSharedVar>
    const key = String(entry.key ?? '').trim()
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`共享变量名不合法：${key || '(空)'}（仅支持字母、数字与下划线）`)
    }
    if (seen.has(key)) throw new Error(`存在重复的共享变量名：${key}`)
    seen.add(key)

    const type = parseEnvFieldType(entry.type, key)
    const label = String(entry.label ?? key).trim() || key
    const prev = prevMap.get(key)
    let value = ''
    if (type === 'secret') {
      if (entry.clearSecret) {
        value = ''
      } else if (typeof entry.value === 'string' && entry.value !== '') {
        value = entry.value
      } else if (prev?.type === 'secret' && typeof prev.value === 'string') {
        value = prev.value
      }
    } else if (entry.value !== undefined && entry.value !== null && String(entry.value) !== '') {
      value = validateAndNormalizeEnvValue({ key, type }, entry.value, `共享变量「${label}」`)
    }
    next.push({ key, label, type, value })
  }
  return next
}

export function sharedEnvToValueMap(sharedEnv: ProfileSharedVar[] | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const item of sharedEnv ?? []) {
    if (item && ENV_KEY_RE.test(item.key) && typeof item.value === 'string' && item.value !== '') {
      out[item.key] = item.value
    }
  }
  return out
}

export function redactGroupedEnvRefs(
  itemIds: string[],
  rawRefs: Record<string, Record<string, string>> | undefined,
  sharedEnv: ProfileSharedVar[] | undefined,
): Record<string, Record<string, string>> {
  const sharedSet = new Set((sharedEnv ?? []).map((s) => s.key))
  const out: Record<string, Record<string, string>> = {}
  for (const id of itemIds) {
    const group = rawRefs?.[id]
    if (!group || typeof group !== 'object') continue
    const cleanGroup: Record<string, string> = {}
    for (const [k, sharedKey] of Object.entries(group)) {
      if (ENV_KEY_RE.test(k) && typeof sharedKey === 'string' && sharedSet.has(sharedKey)) {
        cleanGroup[k] = sharedKey
      }
    }
    if (Object.keys(cleanGroup).length) out[id] = cleanGroup
  }
  return out
}

export function mergeGroupedEnvRefs<T extends { id: string; name?: string; env: SkillEnvField[] }>(
  itemIds: string[],
  prevRefs: Record<string, Record<string, string>> | undefined,
  inputRefs: Record<string, Record<string, string>> | undefined,
  sharedEnv: ProfileSharedVar[] | undefined,
  catalog: T[],
  options: {
    replaceRefs?: boolean
    strictDependencies?: boolean
    kindLabel: string
  },
): Record<string, Record<string, string>> {
  const catalogMap = new Map(catalog.map((item) => [item.id, item]))
  const sharedMap = new Map((sharedEnv ?? []).map((s) => [s.key, s]))
  const nextRefs: Record<string, Record<string, string>> = {}

  for (const id of itemIds) {
    const meta = catalogMap.get(id)
    const fieldMap = new Map((meta?.env ?? []).map((f) => [f.key, f]))
    const baseGroup = options.replaceRefs ? {} : (prevRefs?.[id] ?? {})
    const incoming = inputRefs?.[id]
    const mergedGroup: Record<string, string> = {}

    for (const [k, v] of Object.entries(baseGroup)) {
      if (ENV_KEY_RE.test(k) && typeof v === 'string' && v && fieldMap.has(k) && sharedMap.has(v)) {
        mergedGroup[k] = v
      }
    }
    if (incoming && typeof incoming === 'object') {
      for (const [k, rawTarget] of Object.entries(incoming)) {
        if (!ENV_KEY_RE.test(k)) continue
        const target = typeof rawTarget === 'string' ? rawTarget.trim() : ''
        if (!target) {
          delete mergedGroup[k]
          continue
        }
        if (!sharedMap.has(target)) {
          throw new Error(
            `${options.kindLabel}「${meta?.name ?? id}」的变量 ${k} 引用的共享变量「${target}」不存在`,
          )
        }
        const field = fieldMap.get(k)
        const sharedItem = sharedMap.get(target)!
        if (field && sharedItem.value !== undefined && sharedItem.value !== '') {
          validateAndNormalizeEnvValue(
            field,
            sharedItem.value,
            `${options.kindLabel}「${meta?.name ?? id}」引用的共享变量`,
          )
        }
        mergedGroup[k] = target
      }
    }
    if (options.strictDependencies) {
      for (const [k, sharedKey] of Object.entries(mergedGroup)) {
        const field = fieldMap.get(k)
        const sharedItem = sharedMap.get(sharedKey)
        if (!sharedItem) {
          throw new Error(
            `${options.kindLabel}「${meta?.name ?? id}」的变量 ${k} 引用的共享变量「${sharedKey}」不存在`,
          )
        }
        if (field?.required && (!sharedItem.value || sharedItem.value === '')) {
          throw new Error(
            `${options.kindLabel}「${meta?.name ?? id}」的必填变量 ${k} 引用的共享变量「${sharedKey}」尚未填写值`,
          )
        }
      }
    }
    if (Object.keys(mergedGroup).length) nextRefs[id] = mergedGroup
  }
  return nextRefs
}

export function resolveEffectiveGroupValues(
  itemIds: string[],
  rawEnv: Record<string, Record<string, string>> | undefined,
  refs: Record<string, Record<string, string>> | undefined,
  sharedEnv: ProfileSharedVar[] | undefined,
): Record<string, Record<string, string>> {
  const sharedValues = sharedEnvToValueMap(sharedEnv)
  const resolved: Record<string, Record<string, string>> = {}
  for (const id of itemIds) {
    const out: Record<string, string> = {}
    const direct = rawEnv?.[id]
    if (direct && typeof direct === 'object') {
      for (const [k, v] of Object.entries(direct)) {
        if (ENV_KEY_RE.test(k) && v !== '') out[k] = v
      }
    }
    const groupRefs = refs?.[id]
    if (groupRefs && typeof groupRefs === 'object') {
      for (const [k, sharedKey] of Object.entries(groupRefs)) {
        if (!ENV_KEY_RE.test(k)) continue
        const sv = sharedValues[sharedKey]
        if (sv !== undefined && sv !== '') out[k] = sv
        else delete out[k]
      }
    }
    if (Object.keys(out).length) resolved[id] = out
  }
  return resolved
}

export function mergeGroupedEnv<T extends { id: string; name?: string; env: SkillEnvField[] }>(
  itemIds: string[],
  prevEnv: Record<string, Record<string, string>>,
  catalog: T[],
  options: {
    envInput?: Record<string, Record<string, string>>
    clearSecrets?: Record<string, string[]>
    refs?: Record<string, Record<string, string>>
    sharedValues?: Record<string, string>
    replaceEnv?: boolean
    strictDependencies?: boolean
    kindLabel: string
  },
): Record<string, Record<string, string>> {
  const map = new Map(catalog.map((item) => [item.id, item]))
  const nextEnv: Record<string, Record<string, string>> = {}

  for (const id of itemIds) {
    const meta = map.get(id)
    const envSchema = meta?.env ?? []
    const secretSet = new Set(envSchema.filter((f) => f.type === 'secret').map((f) => f.key))
    const clearSet = new Set(options.clearSecrets?.[id] ?? [])
    const existingGroup = prevEnv[id] ?? {}
    const inputGroup = options.envInput?.[id]
    const mergedGroup: Record<string, string> = {}

    const fieldMap = new Map(envSchema.map((f) => [f.key, f]))
    const valContext = `${options.kindLabel}「${meta?.name ?? id}」的变量`

    if (options.replaceEnv) {
      if (inputGroup && typeof inputGroup === 'object') {
        for (const [k, v] of Object.entries(inputGroup)) {
          if (!ENV_KEY_RE.test(k)) throw new Error(`变量名不合法：${k}`)
          const val = String(v ?? '')
          if (secretSet.has(k) && val === '' && !clearSet.has(k) && existingGroup[k]) {
            mergedGroup[k] = existingGroup[k]
          } else if (val !== '') {
            const field = fieldMap.get(k)
            mergedGroup[k] = field ? validateAndNormalizeEnvValue(field, v, valContext) : val
          }
        }
      }
      for (const secretKey of secretSet) {
        if (!clearSet.has(secretKey) && !(secretKey in mergedGroup) && existingGroup[secretKey]) {
          mergedGroup[secretKey] = existingGroup[secretKey]
        }
      }
    } else {
      for (const [k, v] of Object.entries(existingGroup)) {
        if (ENV_KEY_RE.test(k) && v !== '' && !(secretSet.has(k) && clearSet.has(k))) {
          mergedGroup[k] = v
        }
      }
      if (inputGroup && typeof inputGroup === 'object') {
        for (const [k, v] of Object.entries(inputGroup)) {
          if (!ENV_KEY_RE.test(k)) throw new Error(`变量名不合法：${k}`)
          const val = String(v ?? '')
          if (val === '') {
            if (!secretSet.has(k) || clearSet.has(k)) {
              delete mergedGroup[k]
            }
          } else {
            const field = fieldMap.get(k)
            mergedGroup[k] = field ? validateAndNormalizeEnvValue(field, v, valContext) : val
          }
        }
      }
    }

    for (const field of envSchema) {
      const refSharedKey = options.refs?.[id]?.[field.key]
      if (refSharedKey) {
        const sharedVal = options.sharedValues?.[refSharedKey] ?? ''
        if (field.required && options.strictDependencies && !sharedVal) {
          throw new Error(
            `${options.kindLabel}「${meta?.name ?? id}」缺少必填环境变量 ${field.key}（引用共享变量 ${refSharedKey} 为空）`,
          )
        }
        continue
      }
      if (!mergedGroup[field.key] && field.defaultValue) {
        mergedGroup[field.key] = field.defaultValue
      }
      if (field.required && options.strictDependencies && !mergedGroup[field.key]) {
        throw new Error(`${options.kindLabel}「${meta?.name ?? id}」缺少必填环境变量 ${field.key}`)
      }
    }

    if (Object.keys(mergedGroup).length > 0) {
      nextEnv[id] = mergedGroup
    }
  }

  return nextEnv
}
