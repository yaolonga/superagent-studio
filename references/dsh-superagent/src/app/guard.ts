/**
 * Pure-function tool guard for orchestrator, worker, and worker-subagent Sessions.
 * Enforces state-directory protection, DSH credential protection, blocked commands, and orchestrator no-wait rules
 * before DSH executes a tool call.
 */
import path from 'node:path'
import { WORKER_COMMANDS } from '../infra/environment.ts'
import type { Settings } from '../policy.ts'

export type GuardRole = 'orchestrator' | 'worker'
export interface GuardCall {
  name: string
  arguments: unknown
  role: GuardRole
  cwd?: string | undefined
}
export interface GuardConfig {
  protectedPaths: readonly string[]
  allowPaths?: readonly string[]
  credentialPaths?: readonly string[]
  blockedCommands?: readonly string[]
  routed?: boolean
  env?: Record<string, string | undefined>
  pathImpl?: typeof path
}

/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
const COMMAND_POS = '(?:^|[;&|({!`\\n]|\\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\\s)\\s*(?:\\S*\\/)?'
const WRITE_OPS = /(>|\btee\b|\bsed\b[^|;&]*\s-i|\bmv\b|\bcp\b|\brm\b|\brsync\b|\btruncate\b|\bdd\b|\bsqlite3\b|\bln\b|\bchmod\b|\bchown\b|\btouch\b|\binstall\b|\bpython3?\b|\bnode\b|\bperl\b|\bruby\b|\bdeno\b|\bbun\b|\bunzip\b|\btar\b|\bpatch\b)/
const FILE_TOOLS = new Set(['write', 'edit', 'str_replace_editor', 'apply_patch'])
/** Tools that run a shell command: DSH's shells, and the host's own run_skill_command, which takes the same `command` and `workdir`. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'pwsh', 'run_skill_command'])
const RECURSIVE_BASH = /(?:^|[\s;&|(`!])(?:(?:e|f)?grep\b[^;&|\n]*\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|--dereference-recursive|--directories=recurse|-d\s*recurse)(?=[\s'"]|$)|(?:rg|ag|ack|tar|zip|7z|rsync|scp|zstd|gzip|base64|xxd|od|strings)\b|cp\b[^;&|\n]*\s-[a-zA-Z]*[rRa][a-zA-Z]*(?=\s|$)|find\b[^;&|\n]*\s-(?:exec|execdir|ok|fprint)\b|xargs\b)/
const RECURSIVE_TOOL = /grep|search|ripgrep|find_in/i
const RECURSIVE_PWSH = /\b(?:Get-ChildItem|gci|dir)\b[^;\n]*\s-(?:Recurse|r)\b/i

/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
const NO_CREDENTIAL = 'DSH credential files and Skill environment manifests cannot be read or modified by any Session. '
  + 'For repository searches, set workdir to the repository or use an explicit repository search path.'
const NO_CREDENTIAL_EXPORT = 'Repository credentials cannot be queried or exported by a Session; use normal git fetch/push or the repository API commands.'

/** Git and gh can print their credential helpers' secrets without reading a protected file directly. */
function exportsCredential(command: string): boolean {
  const words = (command.match(/(?:[^\s;&|()<>`'"\\]+|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+|[;&|()<>`\n]/g) ?? [])
    .map(word => word.replace(/['"]/g, ''))
  const takesValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix', '-R', '--repo'])
  const subcommand = (index: number) => {
    while (words[index]?.startsWith('-')) {
      const option = words[index++]!
      if (takesValue.has(option)) index++
      if (option === '--') break
    }
    return index
  }
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!
    const names = [word.split(/[\\/]/).at(-1)!, word.replace(/\\(?=[A-Za-z-])/g, '')]
    if (names.some(name => /^git-credential-[\w-]+(?:\.exe)?$/i.test(name))) return true
    if (names.some(name => /^git(?:\.exe)?$/i.test(name))) {
      const at = subcommand(index + 1)
      if (/^credential(?:-[\w-]+)?$/i.test(words[at] ?? '')) return true
    }
    if (names.some(name => /^gh(?:\.exe)?$/i.test(name))) {
      const at = subcommand(index + 1)
      if (words[at] === 'auth' && (['token', 'git-credential'].includes(words[at + 1] ?? '')
        || words[at + 1] === 'status' && words.slice(at + 2).includes('--show-token'))) return true
    }
    if (names.some(name => /^(?:[bd]a|z|fi)?sh(?:\.exe)?$/i.test(name)) && words[index + 1] === '-c'
      && exportsCredential(words[index + 2] ?? '')) return true
  }
  return false
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function under(file: string, dir: string, P: typeof path = path): boolean {
  const rel = P.relative(dir, file)
  return rel === '' || (!rel.startsWith('..') && !P.isAbsolute(rel))
}

function expandVars(command: string, env: Record<string, string | undefined>): string {
  const home = env.HOME
  let out = command.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => env[a ?? b] ?? m)
  if (home) out = out.replace(/(^|[\s=:'"(<>|;&])~(?=\/|$|[\s'"])/g, (_m, pre) => pre + home)
  return out
}

function effectiveCwd(call: GuardCall, env: Record<string, string | undefined>, P: typeof path): string | undefined {
  const wd = asRecord(call.arguments).workdir
  if (typeof wd !== 'string' || !wd.trim()) return call.cwd
  const expanded = expandVars(wd, env)
  return P.resolve(call.cwd ?? (P.sep === '\\' ? 'C:\\' : '/'), expanded)
}

function pathTokens(command: string): string[] {
  return command.split(/[\s;&|()<>`]+/)
    .map(t => t.replace(/^['"]+|['"]+$/g, ''))
    .filter(t => t && !t.startsWith('-') && !t.includes('$') && !/^[a-z]+:\/\//i.test(t) && !/^\d+$/.test(t))
}

export function fileToolTarget(call: GuardCall, env: Record<string, string | undefined>, P: typeof path): string | undefined {
  if (!FILE_TOOLS.has(call.name)) return undefined
  const args = asRecord(call.arguments)
  const raw = args.file_path ?? args.path
  if (typeof raw !== 'string' || !raw) return undefined
  const expanded = expandVars(raw, env)
  return P.resolve(call.cwd ?? (P.sep === '\\' ? 'C:\\' : '/'), expanded)
}

function globToRe(pattern: string, P: typeof path): RegExp {
  const win = P.sep === '\\'
  const sep = win ? '[\\\\/]' : '/'
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') { re += '.*'; i++ } else re += win ? '[^\\\\/]*' : '[^/]*'
      continue
    }
    if (ch === '?') { re += win ? '[^\\\\/]' : '[^/]'; continue }
    if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end > i) { re += '[' + pattern.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = end; continue }
    }
    if (win && (ch === '\\' || ch === '/')) { re += sep; continue }
    re += ch.replace(/[.+^${}()|\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, win ? 'i' : '')
}

const hasGlobChar = (token: string) => /[*?]|\[[^\]]+\]/.test(token)

function credDirs(credPath: string, P: typeof path): string[] {
  const out = [credPath]
  for (let d = P.dirname(credPath); ; d = P.dirname(d)) {
    out.push(d)
    if (P.dirname(d) === d) break
  }
  return out
}

/** Keep quoted paths intact; this is a conservative probe, not a shell interpreter. */
function credentialTokens(command: string): string[] {
  return (command.match(/(?:[^\s;&|()<>`'"=]+|"[^"]*"|'[^']*')+/g) ?? [])
    .map(token => token.replace(/['"]/g, ''))
}

/** Recognize the same recursive programs when invoked by quoted absolute paths or Windows .exe names. */
function recursiveShell(command: string): boolean {
  const normalized = command.replace(/"[^"]*"|'[^']*'|[^\s;&|()<>`]+/g, token => {
    const name = token.replace(/^['"]|['"]$/g, '').split(/[\\/]/).at(-1)!.replace(/\.exe$/i, '')
    return /^(?:rg|ag|ack|tar|zip|7z|rsync|scp|zstd|gzip|base64|xxd|od|strings|[ef]?grep|cp|find|xargs)$/i.test(name) ? name.toLowerCase() : token
  })
  return RECURSIVE_BASH.test(normalized) || RECURSIVE_PWSH.test(command)
}

/** Only ordinary standalone rg/grep commands can prove an explicit search scope narrower than cwd. */
function explicitSearchRoots(command: string): string[] | undefined {
  if (/[;&|()<>`\n$]/.test(command)) return undefined
  const words = credentialTokens(command)
  if (!/^(?:.*[\\/])?(?:rg|grep|egrep|fgrep)(?:\.exe)?$/i.test(words[0] ?? '')) return undefined
  const values = new Set(['-e', '--regexp', '-f', '--file', '-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not',
    '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context', '--encoding'])
  const flags = new Set(['--hidden', '--no-ignore', '--no-ignore-vcs', '--no-ignore-dot', '--ignore-case', '--case-sensitive',
    '--smart-case', '--line-number', '--with-filename', '--no-heading', '--heading', '--fixed-strings', '--word-regexp',
    '--count', '--files-with-matches', '--files-without-match', '--recursive', '--dereference-recursive', '--json'])
  const positionals: string[] = []
  let explicitPattern = false, literal = false
  for (let index = 1; index < words.length; index++) {
    const word = words[index]!
    if (!literal && word === '--') { literal = true; continue }
    if (!literal && word.startsWith('-')) {
      if (values.has(word)) {
        if (words[++index] === undefined) return undefined
        if (['-e', '--regexp', '-f', '--file'].includes(word)) explicitPattern = true
      } else if (!flags.has(word) && !/^-[rRinIHhulsSvwFxq]+$/.test(word)) return undefined
      continue
    }
    positionals.push(word)
  }
  const roots = explicitPattern ? positionals : positionals.slice(1)
  return roots.length ? roots : undefined
}

/** Returns default DSH credential paths (`$DSH_HOME/.credentials.yaml`, `.env`, `liveshare`) when `DSH_HOME` or `HOME` is set. */
export function defaultCredentialPaths(env: Record<string, string | undefined> = process.env, P: typeof path = path): string[] {
  const dshHome = env.DSH_HOME || (env.HOME ? P.join(env.HOME, '.dsh') : undefined)
  if (!dshHome) return []
  return [P.join(dshHome, '.credentials.yaml'), P.join(dshHome, '.env'), P.join(dshHome, 'liveshare')]
}

/** Host-generated repository credential carriers are executable helpers, never model-readable context files. */
export function repositoryCredentialPaths(stateDir: string, P: typeof path = path): string[] {
  return ['git-credential-forge', 'gitea-api'].map(name => P.join(stateDir, 'worker-bin', name))
}

/** Returns the guard allow-paths for `stateDir` (the Ticket execution root when it lives inside `stateDir`). */
export function guardAllowPaths(settings: { executor: Pick<Settings['executor'], 'directory'> }, stateDir: string, P: typeof path = path): string[] {
  const configured = settings.executor.directory.trim()
  return [configured ? P.resolve(configured) : P.join(stateDir, 'work')]
}

/** Returns true if a tool call targets any configured DSH credential path directly, via glob, or via recursive directory read. */
export function touchesCredential(call: GuardCall, creds: readonly string[], env: Record<string, string | undefined>, P: typeof path = path): boolean {
  if (!creds.length) return false
  const win = P.sep === '\\'
  const files = creds.map(c => P.resolve(c.replace(/[\\/]+$/, '')))
  const norm = (s: string) => win ? s.toLowerCase().replace(/\//g, '\\') : s
  const inCred = (p: string) => files.some(c => under(p, c, P))
  const inDirRange = (p: string) => files.some(c => under(c, p, P))
  const globHit = (abs: string, recursive: boolean) => {
    const firstGlob = abs.search(/[*?\[]/)
    const lastStaticSeparator = Math.max(abs.lastIndexOf('/', firstGlob), win ? abs.lastIndexOf('\\', firstGlob) : -1)
    if (lastStaticSeparator >= 0 && inCred(abs.slice(0, lastStaticSeparator + 1))) return true
    // A glob can select a protected directory first, then any file below it (for example .*/**/*.tmp).
    const prefixes: RegExp[] = []
    for (let index = firstGlob; index < abs.length; index++) {
      if (abs[index] === '/' || win && abs[index] === '\\') prefixes.push(globToRe(abs.slice(0, index), P))
    }
    const re = globToRe(abs, P)
    return files.some(c => re.test(c) || prefixes.some(prefix => prefix.test(c))
      || (recursive && credDirs(c, P).some(d => re.test(d))))
  }
  const named = files.map(c => P.basename(c)).filter(b => b.startsWith('.') && b.toLowerCase() !== '.env')
  const roots = [...new Set(files.map(c => norm(P.dirname(c))))]
  const args = asRecord(call.arguments)
  const cwd = call.cwd

  if (SHELL_TOOLS.has(call.name)) {
    const command = args.command
    if (typeof command !== 'string') return false
    const full = expandVars(command, env)
    const flat = norm(full.replace(/['"`]/g, '').replace(/\\ /g, ' '))
    for (const c of files) {
      const nc = norm(c)
      for (let at = flat.indexOf(nc); at >= 0; at = flat.indexOf(nc, at + 1)) {
        if (/^($|[\\/\s;|&)}\],>])/.test(flat.slice(at + nc.length))) return true
      }
    }
    const recursive = recursiveShell(full)
    const explicitRoots = recursive ? explicitSearchRoots(full) : undefined
    const bases: string[] = [cwd ?? (win ? 'C:\\' : '/')]
    for (const m of full.matchAll(/(?:^|[;&|(\n!]|\b(?:then|do|else)\s)\s*(?:cd|pushd)\s+(['"]?)([^'";&|)\s]+)\1/g)) {
      bases.push(P.resolve(bases[0]!, m[2]!))
    }
    if (typeof args.workdir === 'string' && cwd) bases.push(cwd)
    if (bases.some(b => inCred(b))) return true
    if (recursive && !explicitRoots && bases.some(b => inDirRange(b))) return true
    if (explicitRoots?.some(root => bases.some(base => {
      const resolved = P.resolve(base, root)
      return hasGlobChar(root) ? globHit(resolved, true) : inCred(resolved) || inDirRange(resolved)
    }))) return true

    const toks = credentialTokens(full)
      .filter(t => t && !t.startsWith('-') && !t.includes('$') && !/^[a-z]+:\/\//i.test(t))
    for (const t of toks) {
      for (const b of bases) {
        const resolved = P.resolve(b, t)
        if (hasGlobChar(t)) { if (globHit(resolved, recursive && !explicitRoots)) return true; continue }
        if (inCred(resolved) || (recursive && !explicitRoots && inDirRange(resolved))) return true
      }
    }
    const low = full.toLowerCase()
    return named.some(n => low.includes(n.toLowerCase())) && (/[$~%]/.test(full) || roots.some(r => flat.includes(r)))
  }

  const vals: string[] = []
  for (const k of ['file_path', 'path', 'paths', 'dir', 'directory', 'file', 'files', 'filename', 'target', 'cwd', 'workdir']) {
    const v = args[k]
    for (const item of Array.isArray(v) ? v : [v]) if (typeof item === 'string' && item) vals.push(item)
  }
  const recursive = RECURSIVE_TOOL.test(call.name)
  for (const raw of vals) {
    const expanded = expandVars(raw, env)
    const resolved = P.resolve(cwd ?? (win ? 'C:\\' : '/'), expanded)
    if (hasGlobChar(expanded)) { if (globHit(resolved, recursive)) return true; continue }
    if (inCred(resolved) || (recursive && inDirRange(resolved))) return true
  }
  return recursive && !vals.length && !!cwd && inDirRange(cwd)
}

/** Enforces orchestrator no-wait rules so steps never block new candidates or relays. */
export function noWait(call: Pick<GuardCall, 'name' | 'arguments'>, routed: boolean): string | undefined {
  const args = asRecord(call.arguments)
  if (call.name === 'bash' || call.name === 'run_skill_command') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    // run_skill_command has no background mode, and waits at most 30 seconds for the main Session whatever it passes.
    if (call.name === 'bash' && args.timeoutMs === undefined && args.run_in_background !== true && !routed) return DEFAULT_WAIT
  }
  if (call.name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed)) {
    return NO_WAIT
  }
  return undefined
}

function blockedCommandHit(command: string, blockedCommands: readonly string[]): string | undefined {
  for (const name of blockedCommands) {
    if (!name || WORKER_COMMANDS.includes(name)) continue
    const pattern = new RegExp(`${COMMAND_POS}${escapeRegex(name)}(?=$|[\\s;&|()<>])`)
    if (pattern.test(command)) return name
  }
  return undefined
}

function protectedPathHit(command: string, cwd: string | undefined, protectedPaths: readonly string[], allowPaths: readonly string[],
  P: typeof path): string | undefined {
  const writeProbe = command.replace(/\d*>>?\s*\/dev\/null\b/g, ' ').replace(/\d*>&\d+/g, ' ')
  if (!WRITE_OPS.test(writeProbe)) return undefined
  const probe = allowPaths.reduce(
    (s, a) => s.replace(new RegExp(`${escapeRegex(a.replace(/[\\/]+$/, ''))}(?=/|$|[\\s'"';&|)])`, 'g'), ' __allowed__'),
    command,
  )
  const hitAbs = protectedPaths.find(p => probe.includes(p.replace(/[\\/]+$/, '')))
  if (hitAbs) return hitAbs
  if (cwd && !allowPaths.some(a => under(cwd, a, P)) && protectedPaths.some(p => under(cwd, p, P))) return cwd
  if (!cwd) return undefined
  return pathTokens(command)
    .map(t => P.resolve(cwd, t))
    .find(resolved => !allowPaths.some(a => under(resolved, a, P)) && protectedPaths.some(p => under(resolved, p, P)))
}

/**
 * Evaluates a tool call against credential, state-directory, blocked-command, and orchestrator no-wait guards.
 * Returns a denial message string when blocked, or `undefined` when allowed.
 */
export function guardDecision(call: GuardCall, cfg: GuardConfig): string | undefined {
  const env = { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME, ...cfg.env }
  const P = cfg.pathImpl ?? path
  const cwd = effectiveCwd(call, env, P)

  if (SHELL_TOOLS.has(call.name) && typeof asRecord(call.arguments).command === 'string'
    && exportsCredential(asRecord(call.arguments).command as string)) return NO_CREDENTIAL_EXPORT

  if (cfg.credentialPaths?.length && touchesCredential({ ...call, cwd }, cfg.credentialPaths, env, P)) {
    return NO_CREDENTIAL
  }

  if (call.role === 'orchestrator') {
    const waitReason = noWait(call, cfg.routed ?? false)
    if (waitReason) return waitReason
  }

  const allow = cfg.allowPaths ?? []
  if (SHELL_TOOLS.has(call.name)) {
    const command = asRecord(call.arguments).command
    if (typeof command === 'string') {
      const expanded = expandVars(command, env)
      if (cfg.protectedPaths.length) {
        const hit = protectedPathHit(expanded, cwd, cfg.protectedPaths, allow, P)
        if (hit) return `State directory cannot be modified directly via shell commands: ${hit}`
      }
      if (call.role === 'worker' && cfg.blockedCommands?.length) {
        const blocked = blockedCommandHit(expanded, cfg.blockedCommands)
        if (blocked) return `${blocked} is blocked in this installation.`
      }
    }
  }

  const target = fileToolTarget({ ...call, cwd }, env, P)
  if (target && cfg.protectedPaths.length) {
    const hit = allow.some(a => under(target, a, P)) ? undefined : cfg.protectedPaths.find(p => under(target, p, P))
    if (hit) return `State directory cannot be modified directly: ${target}`
  }

  return undefined
}
