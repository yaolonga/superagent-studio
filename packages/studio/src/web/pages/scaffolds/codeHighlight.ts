export type CodeLang =
  | 'ts'
  | 'tsx'
  | 'js'
  | 'jsx'
  | 'json'
  | 'rust'
  | 'html'
  | 'css'
  | 'md'
  | 'toml'
  | 'yaml'
  | 'shell'
  | 'gitignore'
  | 'env'
  | 'text'

export type CodeTokenKind =
  | 'plain'
  | 'comment'
  | 'keyword'
  | 'bool'
  | 'string'
  | 'number'
  | 'type'
  | 'fn'
  | 'prop'
  | 'tag'
  | 'macro'
  | 'heading'
  | 'template'
  | 'punct'

export interface CodeToken {
  kind: CodeTokenKind
  text: string
}

export interface HighlightedCode {
  lang: CodeLang
  label: string
  lines: CodeToken[][]
  lineCount: number
  highlightSkipped: boolean
}

const MAX_HIGHLIGHT_CHARS = 180_000
const MAX_HIGHLIGHT_LINES = 3_000

const LANG_META: Record<CodeLang, string> = {
  ts: 'TypeScript',
  tsx: 'TSX',
  js: 'JavaScript',
  jsx: 'JSX',
  json: 'JSON',
  rust: 'Rust',
  html: 'HTML',
  css: 'CSS',
  md: 'Markdown',
  toml: 'TOML',
  yaml: 'YAML',
  shell: 'Shell',
  gitignore: 'Git Ignore',
  env: 'Env',
  text: 'Plain Text',
}

export function detectCodeLanguage(filePath: string): { lang: CodeLang; label: string } {
  const base = filePath.split('/').pop()?.toLowerCase() ?? ''
  if (base === '.gitignore' || base === '.gitattributes' || base === '.dockerignore' || base === '.npmignore') {
    return { lang: 'gitignore', label: LANG_META.gitignore }
  }
  if (base === '.env' || base.startsWith('.env.')) {
    return { lang: 'env', label: LANG_META.env }
  }
  const dot = base.lastIndexOf('.')
  const ext = dot >= 0 ? base.slice(dot + 1) : ''
  let lang: CodeLang = 'text'
  switch (ext) {
    case 'ts':
    case 'mts':
    case 'cts':
    case 'd':
      lang = 'ts'
      break
    case 'tsx':
      lang = 'tsx'
      break
    case 'js':
    case 'mjs':
    case 'cjs':
      lang = 'js'
      break
    case 'jsx':
      lang = 'jsx'
      break
    case 'json':
    case 'jsonc':
      lang = 'json'
      break
    case 'rs':
      lang = 'rust'
      break
    case 'html':
    case 'htm':
    case 'xml':
    case 'svg':
      lang = 'html'
      break
    case 'css':
    case 'scss':
    case 'less':
      lang = 'css'
      break
    case 'md':
    case 'mdx':
      lang = 'md'
      break
    case 'toml':
    case 'ini':
    case 'conf':
      lang = 'toml'
      break
    case 'yaml':
    case 'yml':
      lang = 'yaml'
      break
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'ps1':
      lang = 'shell'
      break
    default:
      lang = 'text'
  }
  return { lang, label: LANG_META[lang] }
}

const JS_KEYWORDS = new Set([
  'import', 'export', 'from', 'default', 'as', 'type', 'interface', 'enum', 'namespace',
  'const', 'let', 'var', 'function', 'class', 'extends', 'implements', 'new', 'this', 'super',
  'return', 'if', 'else', 'switch', 'case', 'break', 'continue', 'for', 'of', 'in', 'while', 'do',
  'try', 'catch', 'finally', 'throw', 'async', 'await', 'yield', 'void', 'typeof', 'keyof',
  'instanceof', 'satisfies', 'readonly', 'private', 'protected', 'public', 'static', 'abstract',
  'override', 'declare', 'module', 'get', 'set', 'delete',
])

const JS_BOOLS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity'])

const JS_TYPES = new Set([
  'string', 'number', 'boolean', 'unknown', 'any', 'never', 'object', 'symbol', 'bigint',
  'Promise', 'Record', 'Array', 'Map', 'Set', 'Readonly', 'Partial', 'Required', 'Pick', 'Omit',
  'Error', 'Date', 'URL', 'Buffer', 'HTMLElement', 'ReactNode',
])

const RUST_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern',
  'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref',
  'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'type', 'unsafe', 'use', 'where',
  'while', 'macro_rules',
])

const RUST_BOOLS = new Set(['true', 'false', 'None', 'Some', 'Ok', 'Err'])

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'elif', 'else', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac',
  'function', 'return', 'exit', 'export', 'local', 'readonly', 'set', 'unset', 'cd', 'echo', 'printf',
  'param', 'try', 'catch', 'finally', 'throw',
])

const TEMPLATE_RE = /\{\{[A-Za-z_][A-Za-z0-9_.-]*\}\}/g

function pushTextWithTemplate(lines: CodeToken[][], kind: CodeTokenKind, text: string, allowTemplate: boolean) {
  if (!text) return
  const parts = text.split('\n')
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) lines.push([])
    const chunk = parts[i]!
    if (!chunk) continue
    if (!allowTemplate || !chunk.includes('{{')) {
      pushMerged(lines[lines.length - 1]!, kind, chunk)
      continue
    }
    TEMPLATE_RE.lastIndex = 0
    let last = 0
    let match: RegExpExecArray | null
    while ((match = TEMPLATE_RE.exec(chunk)) !== null) {
      if (match.index > last) {
        pushMerged(lines[lines.length - 1]!, kind, chunk.slice(last, match.index))
      }
      pushMerged(lines[lines.length - 1]!, 'template', match[0])
      last = match.index + match[0].length
    }
    if (last < chunk.length) {
      pushMerged(lines[lines.length - 1]!, kind, chunk.slice(last))
    }
  }
}

function pushMerged(line: CodeToken[], kind: CodeTokenKind, text: string) {
  const prev = line[line.length - 1]
  if (prev && prev.kind === kind) {
    prev.text += text
  } else {
    line.push({ kind, text })
  }
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

function isUpper(ch: string): boolean {
  return ch >= 'A' && ch <= 'Z'
}

function skipWs(src: string, idx: number): number {
  let i = idx
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++
  return i
}

function readQuoted(src: string, start: number, quote: string): number {
  let i = start + 1
  while (i < src.length) {
    const ch = src[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) return i + 1
    if (quote !== '`' && ch === '\n') return i
    i++
  }
  return src.length
}

function highlightJsLike(code: string, lines: CodeToken[][], isTsx: boolean) {
  let i = 0
  const len = code.length
  while (i < len) {
    const ch = code[i]!
    const next = code[i + 1] ?? ''

    // Comments
    if (ch === '/' && next === '/') {
      const end = code.indexOf('\n', i)
      const sliceEnd = end === -1 ? len : end
      pushTextWithTemplate(lines, 'comment', code.slice(i, sliceEnd), false)
      i = sliceEnd
      continue
    }
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2)
      const sliceEnd = end === -1 ? len : end + 2
      pushTextWithTemplate(lines, 'comment', code.slice(i, sliceEnd), false)
      i = sliceEnd
      continue
    }

    // Template placeholder outside strings
    if (ch === '{' && next === '{') {
      const end = code.indexOf('}}', i + 2)
      if (end !== -1 && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(code.slice(i + 2, end))) {
        pushTextWithTemplate(lines, 'template', code.slice(i, end + 2), false)
        i = end + 2
        continue
      }
    }

    // Strings
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = readQuoted(code, i, ch)
      pushTextWithTemplate(lines, 'string', code.slice(i, end), true)
      i = end
      continue
    }

    // JSX tags like <div>, </App>, <Component
    if (isTsx && ch === '<') {
      const tagMatch = /^<\/?([A-Za-z][A-Za-z0-9_.:-]*)/.exec(code.slice(i))
      if (tagMatch) {
        const prefixLen = code[i + 1] === '/' ? 2 : 1
        pushTextWithTemplate(lines, 'punct', code.slice(i, i + prefixLen), false)
        const name = tagMatch[1]!
        pushTextWithTemplate(lines, isUpper(name[0]!) ? 'type' : 'tag', name, false)
        i += prefixLen + name.length
        continue
      }
    }

    // Numbers
    if (isDigit(ch)) {
      let end = i + 1
      while (end < len && /[0-9a-fA-FxXoObB._n]/.test(code[end]!)) end++
      pushTextWithTemplate(lines, 'number', code.slice(i, end), false)
      i = end
      continue
    }

    // Identifiers
    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < len && isIdentPart(code[end]!)) end++
      const word = code.slice(i, end)
      const after = code[skipWs(code, end)] ?? ''
      let kind: CodeTokenKind = 'plain'
      if (JS_KEYWORDS.has(word)) kind = 'keyword'
      else if (JS_BOOLS.has(word)) kind = 'bool'
      else if (JS_TYPES.has(word)) kind = 'type'
      else if (after === '(') kind = 'fn'
      else if (after === ':' && word.length > 0 && !isUpper(word[0]!)) kind = 'prop'
      else if (isUpper(word[0]!) && /[a-z]/.test(word)) kind = 'type'
      pushTextWithTemplate(lines, kind, word, false)
      i = end
      continue
    }

    // Newline or punctuation
    if (ch === '\n') {
      pushTextWithTemplate(lines, 'plain', '\n', false)
      i++
      continue
    }
    if ('{}[]().,;:+-*/%=&|!<>?^~'.includes(ch)) {
      pushTextWithTemplate(lines, 'punct', ch, false)
      i++
      continue
    }

    pushTextWithTemplate(lines, 'plain', ch, false)
    i++
  }
}

function highlightJson(code: string, lines: CodeToken[][]) {
  let i = 0
  const len = code.length
  while (i < len) {
    const ch = code[i]!
    const next = code[i + 1] ?? ''
    if (ch === '/' && next === '/') {
      const end = code.indexOf('\n', i)
      const sliceEnd = end === -1 ? len : end
      pushTextWithTemplate(lines, 'comment', code.slice(i, sliceEnd), false)
      i = sliceEnd
      continue
    }
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2)
      const sliceEnd = end === -1 ? len : end + 2
      pushTextWithTemplate(lines, 'comment', code.slice(i, sliceEnd), false)
      i = sliceEnd
      continue
    }
    if (ch === '"') {
      const end = readQuoted(code, i, '"')
      const after = code[skipWs(code, end)]
      pushTextWithTemplate(lines, after === ':' ? 'prop' : 'string', code.slice(i, end), true)
      i = end
      continue
    }
    if (ch === '-' && isDigit(next) || isDigit(ch)) {
      let end = i + 1
      while (end < len && /[0-9.eE+-]/.test(code[end]!)) end++
      pushTextWithTemplate(lines, 'number', code.slice(i, end), false)
      i = end
      continue
    }
    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < len && isIdentPart(code[end]!)) end++
      const word = code.slice(i, end)
      pushTextWithTemplate(lines, word === 'true' || word === 'false' || word === 'null' ? 'bool' : 'plain', word, false)
      i = end
      continue
    }
    if ('{}[]:,'.includes(ch)) {
      pushTextWithTemplate(lines, 'punct', ch, false)
      i++
      continue
    }
    pushTextWithTemplate(lines, 'plain', ch, true)
    i++
  }
}

function highlightRust(code: string, lines: CodeToken[][]) {
  let i = 0
  const len = code.length
  while (i < len) {
    const ch = code[i]!
    const next = code[i + 1] ?? ''

    if (ch === '/' && next === '/') {
      const end = code.indexOf('\n', i)
      const sliceEnd = end === -1 ? len : end
      pushTextWithTemplate(lines, 'comment', code.slice(i, sliceEnd), false)
      i = sliceEnd
      continue
    }
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2)
      const sliceEnd = end === -1 ? len : end + 2
      pushTextWithTemplate(lines, 'comment', code.slice(i, sliceEnd), false)
      i = sliceEnd
      continue
    }
    // Attributes #[...] / #![...]
    if (ch === '#' && (next === '[' || (next === '!' && code[i + 2] === '['))) {
      const end = code.indexOf(']', i)
      const sliceEnd = end === -1 ? code.indexOf('\n', i) : end + 1
      const finalEnd = sliceEnd === -1 ? len : sliceEnd
      pushTextWithTemplate(lines, 'macro', code.slice(i, finalEnd), true)
      i = finalEnd
      continue
    }
    if (ch === '"') {
      const end = readQuoted(code, i, '"')
      pushTextWithTemplate(lines, 'string', code.slice(i, end), true)
      i = end
      continue
    }
    if (ch === "'" && isIdentStart(next)) {
      // char literal vs lifetime
      if (code[i + 2] === "'") {
        pushTextWithTemplate(lines, 'string', code.slice(i, i + 3), false)
        i += 3
        continue
      }
      let end = i + 2
      while (end < len && isIdentPart(code[end]!)) end++
      pushTextWithTemplate(lines, 'type', code.slice(i, end), false)
      i = end
      continue
    }
    if (isDigit(ch)) {
      let end = i + 1
      while (end < len && /[0-9a-fA-FxXoObB._iu]/.test(code[end]!)) end++
      pushTextWithTemplate(lines, 'number', code.slice(i, end), false)
      i = end
      continue
    }
    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < len && isIdentPart(code[end]!)) end++
      const word = code.slice(i, end)
      if (code[end] === '!') {
        pushTextWithTemplate(lines, 'macro', `${word}!`, false)
        i = end + 1
        continue
      }
      const after = code[skipWs(code, end)] ?? ''
      let kind: CodeTokenKind = 'plain'
      if (RUST_KEYWORDS.has(word)) kind = 'keyword'
      else if (RUST_BOOLS.has(word)) kind = 'bool'
      else if (after === '(') kind = 'fn'
      else if (isUpper(word[0]!) && /[a-z]/.test(word)) kind = 'type'
      pushTextWithTemplate(lines, kind, word, false)
      i = end
      continue
    }
    if (ch === '{' && next === '{') {
      const end = code.indexOf('}}', i + 2)
      if (end !== -1 && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(code.slice(i + 2, end))) {
        pushTextWithTemplate(lines, 'template', code.slice(i, end + 2), false)
        i = end + 2
        continue
      }
    }
    if ('{}[]().,;:+-*/%=&|!<>?^~'.includes(ch)) {
      pushTextWithTemplate(lines, 'punct', ch, false)
      i++
      continue
    }
    pushTextWithTemplate(lines, 'plain', ch, false)
    i++
  }
}

function highlightHtml(code: string, lines: CodeToken[][]) {
  let i = 0
  const len = code.length
  while (i < len) {
    const ch = code[i]!
    if (code.startsWith('<!--', i)) {
      const end = code.indexOf('-->', i + 4)
      const sliceEnd = end === -1 ? len : end + 3
      pushTextWithTemplate(lines, 'comment', code.slice(i, sliceEnd), false)
      i = sliceEnd
      continue
    }
    if (ch === '<') {
      const closeIdx = code.indexOf('>', i + 1)
      const end = closeIdx === -1 ? len : closeIdx + 1
      const chunk = code.slice(i, end)
      if (/^<!doctype/i.test(chunk)) {
        pushTextWithTemplate(lines, 'keyword', chunk, false)
        i = end
        continue
      }
      const headMatch = /^(<\/?)([A-Za-z][A-Za-z0-9_.:-]*)/.exec(chunk)
      if (headMatch) {
        pushTextWithTemplate(lines, 'punct', headMatch[1]!, false)
        pushTextWithTemplate(lines, 'tag', headMatch[2]!, false)
        let j = headMatch[0].length
        while (j < chunk.length) {
          const c = chunk[j]!
          if (c === '"' || c === "'") {
            const qEnd = readQuoted(chunk, j, c)
            pushTextWithTemplate(lines, 'string', chunk.slice(j, qEnd), true)
            j = qEnd
            continue
          }
          if (isIdentStart(c)) {
            let wEnd = j + 1
            while (wEnd < chunk.length && /[A-Za-z0-9_.:-]/.test(chunk[wEnd]!)) wEnd++
            pushTextWithTemplate(lines, 'prop', chunk.slice(j, wEnd), false)
            j = wEnd
            continue
          }
          if (c === '=' || c === '/' || c === '>') {
            pushTextWithTemplate(lines, 'punct', c, false)
            j++
            continue
          }
          pushTextWithTemplate(lines, 'plain', c, false)
          j++
        }
        i = end
        continue
      }
    }
    pushTextWithTemplate(lines, 'plain', ch, true)
    i++
  }
}

function highlightCss(code: string, lines: CodeToken[][]) {
  let i = 0
  const len = code.length
  let inBlock = 0
  while (i < len) {
    const ch = code[i]!
    const next = code[i + 1] ?? ''
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2)
      const sliceEnd = end === -1 ? len : end + 2
      pushTextWithTemplate(lines, 'comment', code.slice(i, sliceEnd), false)
      i = sliceEnd
      continue
    }
    if (ch === '"' || ch === "'") {
      const end = readQuoted(code, i, ch)
      pushTextWithTemplate(lines, 'string', code.slice(i, end), true)
      i = end
      continue
    }
    if (ch === '{') {
      inBlock++
      pushTextWithTemplate(lines, 'punct', ch, false)
      i++
      continue
    }
    if (ch === '}') {
      inBlock = Math.max(0, inBlock - 1)
      pushTextWithTemplate(lines, 'punct', ch, false)
      i++
      continue
    }
    if (ch === '@') {
      let end = i + 1
      while (end < len && /[a-zA-Z-]/.test(code[end]!)) end++
      pushTextWithTemplate(lines, 'keyword', code.slice(i, end), false)
      i = end
      continue
    }
    if (ch === '#' && /[0-9a-fA-F]/.test(next) && inBlock > 0) {
      let end = i + 1
      while (end < len && /[0-9a-fA-F]/.test(code[end]!)) end++
      pushTextWithTemplate(lines, 'number', code.slice(i, end), false)
      i = end
      continue
    }
    if (inBlock > 0 && isIdentStart(ch)) {
      let end = i + 1
      while (end < len && /[A-Za-z0-9_-]/.test(code[end]!)) end++
      const word = code.slice(i, end)
      const after = code[skipWs(code, end)]
      pushTextWithTemplate(lines, after === ':' ? 'prop' : after === '(' ? 'fn' : 'plain', word, false)
      i = end
      continue
    }
    if (inBlock === 0 && (ch === '.' || ch === '#' || isIdentStart(ch))) {
      let end = i + 1
      while (end < len && /[A-Za-z0-9_-]/.test(code[end]!)) end++
      pushTextWithTemplate(lines, 'tag', code.slice(i, end), false)
      i = end
      continue
    }
    if (isDigit(ch)) {
      let end = i + 1
      while (end < len && /[0-9.a-zA-Z%]/.test(code[end]!)) end++
      pushTextWithTemplate(lines, 'number', code.slice(i, end), false)
      i = end
      continue
    }
    if (':;,()'.includes(ch)) {
      pushTextWithTemplate(lines, 'punct', ch, false)
      i++
      continue
    }
    pushTextWithTemplate(lines, 'plain', ch, true)
    i++
  }
}

function highlightConfigLine(line: string, kind: 'toml' | 'yaml' | 'env' | 'gitignore' | 'shell', lines: CodeToken[][]) {
  const trimmed = line.trimStart()
  if (trimmed.startsWith('#')) {
    pushTextWithTemplate(lines, 'comment', line, false)
    return
  }
  if (kind === 'gitignore') {
    if (!trimmed) return
    if (trimmed.startsWith('!')) {
      pushTextWithTemplate(lines, 'keyword', '!', false)
      pushTextWithTemplate(lines, 'string', line.slice(line.indexOf('!') + 1), false)
    } else if (trimmed.endsWith('/')) {
      pushTextWithTemplate(lines, 'tag', line, false)
    } else if (line.includes('*') || line.includes('?')) {
      pushTextWithTemplate(lines, 'prop', line, false)
    } else {
      pushTextWithTemplate(lines, 'plain', line, true)
    }
    return
  }
  if (kind === 'toml' && /^\[[^\]]+\]\s*$/.test(trimmed)) {
    pushTextWithTemplate(lines, 'heading', line, false)
    return
  }
  if (kind === 'shell') {
    let i = 0
    while (i < line.length) {
      const ch = line[i]!
      if (ch === '#') {
        pushTextWithTemplate(lines, 'comment', line.slice(i), false)
        return
      }
      if (ch === '"' || ch === "'") {
        const end = readQuoted(line, i, ch)
        pushTextWithTemplate(lines, 'string', line.slice(i, end), true)
        i = end
        continue
      }
      if (ch === '$') {
        let end = i + 1
        if (line[end] === '{') {
          const close = line.indexOf('}', end + 1)
          end = close === -1 ? line.length : close + 1
        } else {
          while (end < line.length && isIdentPart(line[end]!)) end++
        }
        pushTextWithTemplate(lines, 'prop', line.slice(i, end), false)
        i = end
        continue
      }
      if (isIdentStart(ch)) {
        let end = i + 1
        while (end < line.length && isIdentPart(line[end]!)) end++
        const word = line.slice(i, end)
        pushTextWithTemplate(lines, SHELL_KEYWORDS.has(word) ? 'keyword' : 'plain', word, false)
        i = end
        continue
      }
      pushTextWithTemplate(lines, 'plain', ch, true)
      i++
    }
    return
  }
  // Key = value (toml / env) or key: value (yaml)
  const sep = kind === 'yaml' ? /^(\s*-?\s*)([A-Za-z0-9_."'-]+)(\s*:)([\s\S]*)$/ : /^(\s*)([A-Za-z0-9_."'-]+)(\s*=)([\s\S]*)$/
  const m = sep.exec(line)
  if (!m) {
    pushTextWithTemplate(lines, 'plain', line, true)
    return
  }
  const [, indent, key, eq, rest] = m
  pushTextWithTemplate(lines, 'plain', indent!, false)
  pushTextWithTemplate(lines, 'prop', key!, false)
  pushTextWithTemplate(lines, 'punct', eq!, false)
  const valTrim = rest!.trim()
  if (/^(true|false|null|none|~)$/i.test(valTrim)) {
    pushTextWithTemplate(lines, 'bool', rest!, false)
  } else if (/^-?\d+(\.\d+)?$/.test(valTrim)) {
    pushTextWithTemplate(lines, 'number', rest!, false)
  } else if ((valTrim.startsWith('"') && valTrim.endsWith('"')) || (valTrim.startsWith("'") && valTrim.endsWith("'"))) {
    pushTextWithTemplate(lines, 'string', rest!, true)
  } else if (kind === 'env' && rest!.length > 0) {
    pushTextWithTemplate(lines, 'string', rest!, true)
  } else {
    pushTextWithTemplate(lines, 'plain', rest!, true)
  }
}

function highlightMarkdownInline(lines: CodeToken[][], text: string) {
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end !== -1) {
        pushTextWithTemplate(lines, 'string', text.slice(i, end + 1), true)
        i = end + 1
        continue
      }
    }
    if (ch === '[' && text.includes('](', i)) {
      const mid = text.indexOf('](', i + 1)
      const end = text.indexOf(')', mid + 2)
      if (mid !== -1 && end !== -1) {
        pushTextWithTemplate(lines, 'fn', text.slice(i, mid + 1), true)
        pushTextWithTemplate(lines, 'comment', text.slice(mid + 1, end + 1), false)
        i = end + 1
        continue
      }
    }
    if (text.startsWith('**', i)) {
      const end = text.indexOf('**', i + 2)
      if (end !== -1) {
        pushTextWithTemplate(lines, 'keyword', text.slice(i, end + 2), true)
        i = end + 2
        continue
      }
    }
    pushTextWithTemplate(lines, 'plain', ch, true)
    i++
  }
}

function highlightMarkdown(code: string, lines: CodeToken[][]) {
  const rawLines = code.split('\n')
  let inFence = false
  for (let idx = 0; idx < rawLines.length; idx++) {
    if (idx > 0) lines.push([])
    const line = rawLines[idx]!
    const trimmed = line.trimStart()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      pushTextWithTemplate(lines, 'comment', line, false)
      continue
    }
    if (inFence) {
      pushTextWithTemplate(lines, 'string', line, true)
      continue
    }
    if (/^#{1,6}\s/.test(trimmed)) {
      pushTextWithTemplate(lines, 'heading', line, true)
      continue
    }
    if (/^>\s/.test(trimmed)) {
      pushTextWithTemplate(lines, 'comment', line, true)
      continue
    }
    const listMatch = /^(\s*(?:[-*+]|\d+\.)\s+)([\s\S]*)$/.exec(line)
    if (listMatch) {
      pushTextWithTemplate(lines, 'punct', listMatch[1]!, false)
      highlightMarkdownInline(lines, listMatch[2]!)
      continue
    }
    highlightMarkdownInline(lines, line)
  }
}

export function highlightCode(content: string, filePath: string): HighlightedCode {
  const { lang, label } = detectCodeLanguage(filePath)
  const normalized = content.replace(/\r\n/g, '\n').replace(/\n$/, '')
  const rawLines = normalized.split('\n')
  if (lang === 'text' || normalized.length > MAX_HIGHLIGHT_CHARS || rawLines.length > MAX_HIGHLIGHT_LINES) {
    return {
      lang,
      label,
      lines: rawLines.map((line) => (line ? [{ kind: 'plain', text: line }] : [])),
      lineCount: rawLines.length,
      highlightSkipped: lang !== 'text',
    }
  }

  const lines: CodeToken[][] = [[]]
  switch (lang) {
    case 'ts':
    case 'js':
      highlightJsLike(normalized, lines, false)
      break
    case 'tsx':
    case 'jsx':
      highlightJsLike(normalized, lines, true)
      break
    case 'json':
      highlightJson(normalized, lines)
      break
    case 'rust':
      highlightRust(normalized, lines)
      break
    case 'html':
      highlightHtml(normalized, lines)
      break
    case 'css':
      highlightCss(normalized, lines)
      break
    case 'md':
      highlightMarkdown(normalized, lines)
      break
    case 'toml':
    case 'yaml':
    case 'env':
    case 'gitignore':
    case 'shell': {
      for (let idx = 0; idx < rawLines.length; idx++) {
        if (idx > 0) lines.push([])
        highlightConfigLine(rawLines[idx]!, lang, lines)
      }
      break
    }
  }

  return {
    lang,
    label,
    lines,
    lineCount: lines.length,
    highlightSkipped: false,
  }
}
