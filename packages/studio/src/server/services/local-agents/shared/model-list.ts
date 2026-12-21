export function normalizeCatalogModelList(
  models: readonly string[] | null | undefined,
  defaultModel?: string | null,
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  const push = (raw?: string | null) => {
    const clean = typeof raw === 'string' ? raw.trim() : ''
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    result.push(clean)
  }
  push(defaultModel)
  for (const model of models ?? []) {
    push(model)
  }
  return result
}
