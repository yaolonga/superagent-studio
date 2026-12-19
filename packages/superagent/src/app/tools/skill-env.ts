/**
 * Controlled Skill environment: a manifest the operator writes lists, per skill, the variables its commands need.
 * `skill_env` shows what is configured, never a secret's value; `run_skill_command` runs a shell command with those variables
 * set for that one call and removes every injected secret from what it returns.
 */
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { lockSync } from 'proper-lockfile'
import type { SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import { agentVariables, withoutDirectory, workerBin } from '../../infra/environment.ts'
import type { Tool } from './tool.ts'
const skillTool = <S extends z.ZodType>(definition: Tool<S>): Tool => definition as unknown as Tool

/** What the model is told, in the prompt and in the tool descriptions, about commands that need a skill's variables. */
export const SKILL_ENV_GUIDANCE = 'Skill environment: a command that needs the configured variables of a skill, above all a token, key or secret, '
  + 'runs through run_skill_command, which sets them for that call only; check what is configured with skill_env, which never shows a secret\'s value. '
  + 'Never print, echo, write down or otherwise reveal a secret, and do not look for one in files or the environment; run_skill_command removes it from what it returns.'

const REDACTED = '[REDACTED]'
/** Characters of each stream a call returns to the model, from its end. */
const MAX_OUTPUT_CHARS = 30_000
/** Names the host owns: the git and shim isolation of `agentVariables`, the shim PATH, and DSH's own facts. */
const RESERVED = new Set([...Object.keys(agentVariables('/')), 'PATH', 'HOME'])
const reserved = (key: string): boolean => RESERVED.has(key) || key.startsWith('DSH_')

const VariableSchema = z.looseObject({
  key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).refine(key => !reserved(key), 'reserved name'),
  label: z.string().default(''),
  type: z.enum(['text', 'secret', 'number', 'boolean']),
  value: z.union([z.string(), z.number(), z.boolean()]).nullish(),
}).superRefine((variable, context) => {
  const { type, value } = variable
  if (value === undefined || value === null || value === '') return
  if (type === 'number' && !Number.isFinite(Number(value))) context.addIssue({ code: 'custom', path: ['value'], message: 'not a number' })
  if (type === 'boolean' && typeof value !== 'boolean' && value !== 'true' && value !== 'false') context.addIssue({ code: 'custom', path: ['value'], message: 'not a boolean' })
})
const ManifestSchema = z.looseObject({ skills: z.record(z.string(), z.array(VariableSchema)) })
export type SkillVariable = z.infer<typeof VariableSchema>
export type SkillManifest = Record<string, SkillVariable[]>

/** Reads the manifest on every use, so an edit applies at once. Missing files return `{}`; errors name where the file is wrong, never what it holds. */
function readManifestText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('The Skill environment manifest cannot be read')
  }
}

function parseManifest(raw: string | undefined): SkillManifest {
  if (raw === undefined) return {}
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new Error('The Skill environment manifest cannot be read as JSON') }
  const result = ManifestSchema.safeParse(parsed)
  if (!result.success) throw new Error(`The Skill environment manifest is invalid at ${[...new Set(result.error.issues.map(issue => issue.path.join('.')))].join(', ')}`)
  return result.data.skills
}

export function readSkillManifest(file: string): SkillManifest {
  return parseManifest(readManifestText(file))
}

const revisionOf = (raw: string | undefined): string => createHash('sha256').update(raw === undefined ? 'missing' : `content:${raw}`).digest('hex')

const present = (variable: SkillVariable): boolean => variable.value !== undefined && variable.value !== null && variable.value !== ''
/** The text a variable has in a command's environment. */
function envText(variable: SkillVariable): string {
  if (variable.type === 'boolean') return String(variable.value === true || variable.value === 'true')
  return variable.type === 'number' ? String(Number(variable.value)) : String(variable.value)
}
export interface SkillEnvDisplayItem {
  key: string
  label: string
  type: 'text' | 'secret' | 'number' | 'boolean'
  value?: string | number | boolean | null
  configured?: boolean
}

/** Reads the skill environment manifest for panel display, masking all secret values. */
export function readSkillEnvView(file: string): { file: string; revision: string; skills: Record<string, SkillEnvDisplayItem[]>; error?: string } {
  let revision = ''
  try {
    const raw = readManifestText(file)
    revision = revisionOf(raw)
    const manifest = parseManifest(raw)
    return {
      file, revision,
      skills: Object.fromEntries(Object.entries(manifest).map(([name, vars]) => [name, vars.map(shown)])),
    }
  } catch (error) {
    return { file, revision, skills: {}, error: error instanceof Error ? error.message : String(error) }
  }
}

const SaveVariableSchema = VariableSchema.extend({ keepSecret: z.boolean().optional(), previousKey: z.string().min(1).optional() })
const SaveManifestSchema = z.object({ baseRevision: z.string().min(1), skills: z.record(z.string().trim().min(1), z.array(SaveVariableSchema)) }).strict()
export type SkillEnvSaveItem = z.infer<typeof SaveVariableSchema>
/** Thrown when saving skill-env manifest conflicts with a newer on-disk revision. */
export class SkillEnvConflict extends Error {}

/** 原子保存的临时凭据目录；调用端必须与 manifest 一起纳入凭据保护。 */
export const skillEnvPendingDir = (file: string): string => join(dirname(file), `.${basename(file)}.pending`)

/** 同文件系统的专用凭据目录内完整落盘后再替换；任一步失败都不截断现有凭据。 */
function replaceManifest(file: string, content: string): void {
  const pending = skillEnvPendingDir(file)
  try { mkdirSync(pending, { mode: 0o700 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const metadata = lstatSync(pending)
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new Error('Skill environment pending path must be a real directory')
  chmodSync(pending, 0o700)
  const temporary = join(pending, `${randomUUID()}.tmp`)
  let descriptor: number | undefined
  let created = false
  try {
    descriptor = openSync(temporary, 'wx', 0o600)
    created = true
    writeFileSync(descriptor, content)
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    renameSync(temporary, file)
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
    if (created) {
      try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }
}

/** Validates and writes the skill environment manifest, preserving existing secrets when `keepSecret` is true. */
export function saveSkillManifest(file: string, raw: unknown): ReturnType<typeof readSkillEnvView> {
  const parsed = SaveManifestSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(`Invalid skill environment manifest at ${[...new Set(parsed.error.issues.map(issue => issue.path.join('.')))].join(', ')}`)
  }
  mkdirSync(dirname(file), { recursive: true })
  let release: () => void
  try { release = lockSync(file, { realpath: false }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') throw new SkillEnvConflict('Skill environment is being saved. Reload before saving.')
    throw error
  }
  try {
    const current = readManifestText(file)
    if (revisionOf(current) !== parsed.data.baseRevision) throw new SkillEnvConflict('Skill environment changed. Reload before saving.')
    let existing: SkillManifest = {}
    try { existing = parseManifest(current) } catch { /* 可按内容版本显式修复损坏文件，但不能保留无法解析的秘密。 */ }
    const normalized: SkillManifest = Object.create(null) as SkillManifest
    for (const [skillName, items] of Object.entries(parsed.data.skills)) {
      const skill = skillName.trim()
      const seen = new Set<string>()
      const prevByKey = new Map((existing[skill] ?? []).map(item => [item.key, item]))
      normalized[skill] = items.map(item => {
        if (seen.has(item.key)) throw new Error(`Duplicate variable key ${item.key} in skill ${skill}`)
        seen.add(item.key)
        let value = item.value
        if (item.type === 'secret' && item.keepSecret) {
          const previous = prevByKey.get(item.previousKey ?? item.key)
          if (previous?.type !== 'secret') throw new SkillEnvConflict(`Cannot preserve secret ${item.key} in skill ${skill}. Reload before saving.`)
          value = previous.value ?? ''
        } else if (item.type === 'number') {
          value = present(item) ? Number(item.value) : null
        } else if (item.type === 'boolean') {
          value = present(item) ? (item.value === true || item.value === 'true') : null
        } else {
          value = present(item) ? String(item.value) : ''
        }
        return { key: item.key, label: item.label.trim(), type: item.type, value }
      })
    }
    replaceManifest(file, `${JSON.stringify({ skills: normalized }, null, 2)}\n`)
    return readSkillEnvView(file)
  } finally { release() }
}

/** What skill_env shows of a variable: its value, except that of a secret, which only shows whether it is set. */
function shown(variable: SkillVariable): SkillEnvDisplayItem {
  const head = { key: variable.key, label: variable.label, type: variable.type }
  if (variable.type === 'secret') return { ...head, configured: present(variable) }
  if (variable.type === 'number') return { ...head, value: present(variable) ? Number(variable.value) : null }
  if (variable.type === 'boolean') return { ...head, value: present(variable) ? envText(variable) === 'true' : null }
  return { ...head, value: present(variable) ? String(variable.value) : '' }
}

/** Replaces every occurrence of every secret, as written and as a JSON string would spell it, longest first. */
export function redact(text: string, secrets: readonly string[]): string {
  const forms = new Set<string>()
  for (const secret of secrets) {
    if (!secret) continue
    forms.add(secret)
    const json = JSON.stringify(secret).slice(1, -1)
    if (json) forms.add(json)
  }
  let out = text
  for (const form of [...forms].sort((a, b) => b.length - a.length)) out = out.split(form).join(REDACTED)
  return out
}

/** One stream as the model sees it: redacted, without a head that a size limit may have cut through a secret, and at most MAX_OUTPUT_CHARS. */
function shapeOutput(reader: SubprocessOutputReader | undefined, secrets: readonly string[]): { text: string; truncated: boolean } {
  const read = reader?.readFrom(0)
  let text = read?.text ?? ''
  let truncated = read?.lossy === true
  if (truncated) text = text.slice(text.indexOf('\n') + 1)
  text = redact(text, secrets)
  if (text.length > MAX_OUTPUT_CHARS) { text = text.slice(-MAX_OUTPUT_CHARS); truncated = true }
  return { text, truncated }
}

export interface SkillEnvHost {
  /** Absolute path of the manifest. */
  readonly file: string
  readonly stateDir: string
  readonly subprocess: Pick<SubprocessRuntime, 'spawn'>
  /** Aborted when dsh-superagent stops, which ends a running command. */
  readonly lifetime: AbortSignal
}

/** Seconds a command may take: the main Session may not hold a step for long, a worker may. */
const TIMEOUT = { orchestrator: { default: 30_000, max: 30_000 }, worker: { default: 120_000, max: 600_000 } } as const

/** `skill_env` and `run_skill_command` for the main Session (`role` orchestrator) or a worker; `directory` is the ticket's working directory, if it has one. */
export function skillEnvTools(host: SkillEnvHost, role: 'orchestrator' | 'worker', directory: () => string | undefined): Tool[] {
  const limit = TIMEOUT[role]
  const select = (manifest: SkillManifest, names: readonly string[]): void => {
    const unknown = names.filter(name => !Object.hasOwn(manifest, name))
    if (unknown.length) throw new Error(`Unknown skill ${unknown.join(', ')}; the manifest has: ${Object.keys(manifest).join(', ') || 'no skills'}`)
  }
  return [
    skillTool({
      name: 'skill_env',
      description: `List the environment variables configured for skills: key, label, type and value; a secret shows only whether it is configured, never its value. ${SKILL_ENV_GUIDANCE}`,
      schema: z.object({ skill: z.string().min(1).optional().describe('Only this skill\'s variables; omit for every skill.') }).strict(),
      execute: async args => {
        const manifest = readSkillManifest(host.file)
        const names = args.skill === undefined ? Object.keys(manifest) : [args.skill]
        select(manifest, names)
        return { skills: Object.fromEntries(names.map(name => [name, manifest[name]!.map(shown)])) }
      },
    }),
    skillTool({
      name: 'run_skill_command',
      description: 'Run a shell command with the configured variables of skills set for this call only, including secrets, which are removed from the output. '
        + `Pipes and scripts work as in bash; it waits at most ${limit.max / 1000} seconds (${limit.default / 1000} by default). ${SKILL_ENV_GUIDANCE}`,
      schema: z.object({
        command: z.string().min(1).describe('The shell command.'),
        workdir: z.string().min(1).optional().describe('Directory to run in, absolute or relative to the working directory.'),
        skills: z.array(z.string().min(1)).optional().describe('Skills whose variables to set; omit for every skill in the manifest.'),
        timeoutMs: z.number().int().min(1).max(limit.max).optional().describe(`Milliseconds to wait, at most ${limit.max}.`),
      }).strict(),
      execute: async (args, signal) => {
        const manifest = readSkillManifest(host.file)
        const names = args.skills ?? Object.keys(manifest)
        select(manifest, names)
        const env: Record<string, string | undefined> = {}
        const secrets: string[] = []
        for (const variable of names.flatMap(name => manifest[name]!)) {
          if (!present(variable)) continue
          env[variable.key] = envText(variable)
          if (variable.type === 'secret') secrets.push(envText(variable))
        }
        const base = directory() ?? host.stateDir
        const cwd = args.workdir ? resolve(base, args.workdir) : base
        let isDirectory = false
        try { isDirectory = statSync(cwd).isDirectory() } catch { /* Reported below. */ }
        if (!isDirectory) throw new Error('workdir is not an existing directory')
        const bin = workerBin(host.stateDir)
        // The host's isolation wins over the manifest, and the shims stay first on PATH.
        const spawnEnv = { ...env, ...agentVariables(host.stateDir), PATH: [bin, withoutDirectory(process.env.PATH ?? '', bin)].join(delimiter) }
        const timeout = AbortSignal.timeout(args.timeoutMs ?? limit.default)
        try {
          // Neither stream spills to a file: a spill would keep the complete, unredacted output on disk.
          const handle = host.subprocess.spawn({ argv: ['sh', '-c', args.command], cwd, graceMs: 2000, signal: AbortSignal.any([signal, host.lifetime, timeout]),
            env: spawnEnv, stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 18 } } })
          const outcome = await handle.done
          const stdout = shapeOutput(handle.collected.stdout, secrets)
          const stderr = shapeOutput(handle.collected.stderr, secrets)
          return { exit_code: outcome.exitCode, signal: outcome.signal, timed_out: timeout.aborted, skills: names, stdout: stdout.text, stderr: stderr.text,
            ...(stdout.truncated || stderr.truncated ? { truncated: { stdout: stdout.truncated, stderr: stderr.truncated } } : {}) }
        } catch (error) {
          throw new Error(redact(error instanceof Error ? error.message : String(error), secrets))
        }
      },
    }),
  ]
}
