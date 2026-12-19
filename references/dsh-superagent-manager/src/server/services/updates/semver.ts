function parseSemver(raw: string): [number, number, number, string] | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? '']
}

function comparePrerelease(a: string, b: string): number {
  const pa = a.split('.')
  const pb = b.split('.')
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const ai = pa[i]
    const bi = pb[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    const an = /^\d+$/.test(ai)
    const bn = /^\d+$/.test(bi)
    if (an && bn) {
      const diff = Number(ai) - Number(bi)
      if (diff !== 0) return diff
    } else if (an !== bn) {
      return an ? -1 : 1
    } else {
      const diff = ai.localeCompare(bi)
      if (diff !== 0) return diff
    }
  }
  return 0
}

/** Returns > 0 if a > b, < 0 if a < b, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return a.replace(/^v/i, '') === b.replace(/^v/i, '') ? 0 : 1
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return (pa[i] as number) - (pb[i] as number)
  }
  if (!pa[3] && pb[3]) return 1
  if (pa[3] && !pb[3]) return -1
  if (!pa[3] && !pb[3]) return 0
  return comparePrerelease(pa[3], pb[3])
}

function matchSemverClause(installed: string, clause: string): boolean {
  const pv = parseSemver(installed)
  if (!pv) return false
  const tokens = clause.trim().split(/\s+/).filter(Boolean)
  if (!tokens.length) return false

  const prereleaseAllowedForTuple = new Set<string>()
  for (const token of tokens) {
    const bare = token.replace(/^(?:\^|~|>=|<=|>|<|=)/, '')
    const pb = parseSemver(bare)
    if (pb && pb[3]) prereleaseAllowedForTuple.add(`${pb[0]}.${pb[1]}.${pb[2]}`)
  }
  if (pv[3] && !prereleaseAllowedForTuple.has(`${pv[0]}.${pv[1]}.${pv[2]}`)) {
    return false
  }

  for (const token of tokens) {
    const caret = /^\^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(token)
    if (caret) {
      const base = caret[1]
      const pb = parseSemver(base)
      if (!pb || compareSemver(installed, base) < 0) return false
      if (pb[0] > 0) {
        if (pv[0] !== pb[0]) return false
      } else if (pb[1] > 0) {
        if (pv[0] !== 0 || pv[1] !== pb[1]) return false
      } else {
        if (pv[0] !== 0 || pv[1] !== 0 || pv[2] !== pb[2]) return false
      }
      continue
    }
    const tilde = /^~(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(token)
    if (tilde) {
      const base = tilde[1]
      const pb = parseSemver(base)
      if (!pb || compareSemver(installed, base) < 0) return false
      if (pv[0] !== pb[0] || pv[1] !== pb[1]) return false
      continue
    }
    const cmp = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(token)
    if (!cmp) return false
    const op = cmp[1] ?? '='
    const base = cmp[2]
    const diff = compareSemver(installed, base)
    if (op === '>=' && diff < 0) return false
    if (op === '<=' && diff > 0) return false
    if (op === '>' && diff <= 0) return false
    if (op === '<' && diff >= 0) return false
    if (op === '=' && diff !== 0) return false
  }
  return true
}

export function isDshCompatible(installed: string | null, range: string | null): boolean {
  if (!installed || !range) return false
  if (!parseSemver(installed)) return false
  const clauses = range.split('||').map((s) => s.trim()).filter(Boolean)
  if (!clauses.length) return false
  return clauses.some((clause) => matchSemverClause(installed, clause))
}
