/** Patch only Manager's block-style Cordis entry. Preserve unrelated plugins, comments and line endings. */
export function ensureProfileId(text: string, profile: string): string {
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(newline)
  const entry = lines.findIndex(line => /^\s*-\s+id:\s*(['"]?)dsh-superagent\1\s*(?:#.*)?$/.test(line))
  if (entry < 0) return text

  const indent = (line: string) => line.length - line.trimStart().length
  const entryIndent = indent(lines[entry])
  let config = -1
  let fieldIndent = -1
  let emptyField = -1
  for (let i = entry + 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const depth = indent(line)
    if (depth <= entryIndent) break
    if (config < 0) {
      if (depth === entryIndent + 2 && /^\s*config:\s*(?:#.*)?$/.test(line)) config = i
      continue
    }
    if (depth <= indent(lines[config])) break
    if (fieldIndent < 0) fieldIndent = depth
    if (depth !== fieldIndent || !/^\s*(['"]?)profileId\1\s*:/.test(line)) continue
    const value = line.slice(line.indexOf(':') + 1).replace(/\s+#.*$/, '').trim()
    if (!/^(?:"\s*"|'\s*'|null|~)?$/i.test(value)) return text
    emptyField = i
    break
  }
  if (config < 0) return text
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(profile)) {
    throw new Error('无法从项目名称生成有效的 profileId，请在 machine.patch.yml 中指定有效的 profileId')
  }
  const field = `${' '.repeat(fieldIndent < 0 ? indent(lines[config]) + 2 : fieldIndent)}profileId: ${JSON.stringify(profile)}`
  if (emptyField >= 0) lines[emptyField] = field + (lines[emptyField].match(/\s+#.*$/)?.[0] ?? '')
  else lines.splice(config + 1, 0, field)
  return lines.join(newline)
}
