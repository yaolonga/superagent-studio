import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import {
  DEFAULT_SCAFFOLD_IGNORE,
  DEFAULT_TEXT_EXTENSIONS,
  SKIP_RENDER_FILENAMES,
  type ScaffoldInitializeResult,
  type ScaffoldManifest,
  type ScaffoldPreviewFile,
  type ScaffoldPreviewResult,
  type ScaffoldToolCheck,
} from '../../../shared/scaffolds.js'
import { run } from '../../infra/exec.js'
import { rtMkdir, rtRemoveTree, rtWriteText, toHostPath } from '../../infra/runtime.js'
import { getRepositoryIdentityToken, resolveRepositoryIdentity } from '../identity.js'
import { canonicalRepoName, joinBasePath, normalizeBaseUrl } from '../repositories/normalize.js'
import { readAllScaffoldFiles } from './catalog.js'

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g
const ALLOWED_TOOL_RE = /^[A-Za-z0-9._-]+$/
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
  return new RegExp(`^${escaped}$`, 'i')
}

export function shouldIgnoreScaffoldPath(relPath: string, patterns: readonly string[] = DEFAULT_SCAFFOLD_IGNORE): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const segments = normalized.split('/').filter(Boolean)
  const fileName = segments[segments.length - 1] ?? ''
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().replace(/\\/g, '/')
    if (!pattern) continue
    const re = globToRegExp(pattern)
    if (re.test(normalized) || re.test(fileName)) return true
    if (segments.some((seg) => re.test(seg))) return true
  }
  return false
}

export function isRenderableTextPath(relPath: string, textExtensions: readonly string[] = DEFAULT_TEXT_EXTENSIONS): boolean {
  const base = posix.basename(relPath).toLowerCase()
  if (SKIP_RENDER_FILENAMES.has(base)) return false
  if (base === '.gitignore' || base === '.env.example' || base === 'dockerfile' || base === 'makefile') return true
  const ext = posix.extname(base).toLowerCase()
  return ext.length > 0 && textExtensions.map((item) => item.toLowerCase()).includes(ext)
}

export function isBinaryBuffer(buf: Buffer): boolean {
  return buf.subarray(0, Math.min(buf.length, 4096)).includes(0)
}

export function resolveScaffoldVariables(
  manifest: ScaffoldManifest,
  provided: Record<string, unknown> = {},
): { values: Record<string, string>; warnings: string[] } {
  const values: Record<string, string> = {}
  const warnings: string[] = []
  for (const def of manifest.variables) {
    const raw = provided[def.key]
    const value = raw !== undefined && raw !== null && String(raw).trim() !== ''
      ? String(raw).trim()
      : (def.default ?? '')
    if (def.required && !value) {
      throw new Error(`缺少必填变量：${def.label}（${def.key}）`)
    }
    if (value && def.pattern) {
      try {
        if (!new RegExp(def.pattern).test(value)) {
          throw new Error(`变量「${def.label}」格式不合法（期望匹配 ${def.pattern}）`)
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('变量「')) throw err
        warnings.push(`变量 ${def.key} 的校验正则无效，已跳过正则校验`)
      }
    }
    values[def.key] = value
  }
  for (const [key, raw] of Object.entries(provided)) {
    if (!(key in values) && raw !== undefined && raw !== null) {
      values[key] = String(raw)
    }
  }
  return { values, warnings }
}

export function renderScaffoldContent(
  text: string,
  variables: Record<string, string>,
): { rendered: string; replacements: number } {
  let replacements = 0
  const rendered = text.replace(PLACEHOLDER_RE, (full, key: string) => {
    if (Object.hasOwn(variables, key)) {
      replacements += 1
      return variables[key] ?? ''
    }
    return full
  })
  return { rendered, replacements }
}

export function previewScaffold(
  scaffoldId: string,
  providedVars: Record<string, unknown> = {},
): ScaffoldPreviewResult {
  const loaded = readAllScaffoldFiles(scaffoldId)
  const { values, warnings } = resolveScaffoldVariables(loaded.manifest, providedVars)
  const files: ScaffoldPreviewFile[] = []
  let ignoredCount = 0
  let replacedFileCount = 0

  for (const file of loaded.files) {
    if (shouldIgnoreScaffoldPath(file.path, loaded.manifest.ignore)) {
      ignoredCount += 1
      continue
    }
    const binary = isBinaryBuffer(file.data)
    if (!binary && isRenderableTextPath(file.path, loaded.manifest.textExtensions)) {
      const { rendered, replacements } = renderScaffoldContent(file.data.toString('utf8'), values)
      if (replacements > 0) replacedFileCount += 1
      files.push({
        path: file.path,
        replacements,
        binary: false,
        ...(replacements > 0 || ['README.md', 'AGENTS.md', 'package.json', 'Cargo.toml'].includes(posix.basename(file.path))
          ? { sample: rendered.slice(0, 1200) }
          : {}),
      })
    } else {
      files.push({ path: file.path, replacements: 0, binary })
    }
  }

  return {
    scaffoldId: loaded.manifest.id,
    variables: values,
    totalFiles: files.length,
    replacedFileCount,
    ignoredCount,
    warnings,
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
  }
}

export async function checkScaffoldTools(tools: readonly string[]): Promise<ScaffoldToolCheck[]> {
  const results: ScaffoldToolCheck[] = []
  for (const tool of tools) {
    const clean = tool.trim()
    if (!ALLOWED_TOOL_RE.test(clean)) {
      results.push({ tool: clean, available: false, error: '非法工具名' })
      continue
    }
    try {
      const res = await run(clean, ['--version'], 10_000)
      if (res.code === 0) {
        const line = (res.stdout || res.stderr || '').replace(/\0/g, '').split(/\r?\n/)[0]?.trim() || 'ok'
        results.push({ tool: clean, available: true, version: line.slice(0, 120) })
      } else {
        results.push({ tool: clean, available: false, error: (res.stderr || `退出码 ${res.code}`).replace(/\0/g, '').trim().slice(0, 160) })
      }
    } catch (error) {
      results.push({
        tool: clean,
        available: false,
        error: error instanceof Error ? error.message.slice(0, 160) : String(error),
      })
    }
  }
  return results
}

export function buildGitAuthEnv(token?: string | null): {
  env: Record<string, string | undefined>
  cleanup: () => void
} {
  if (!token) {
    return { env: { GIT_TERMINAL_PROMPT: '0' }, cleanup: () => {} }
  }
  const askpassDir = `/tmp/studio-git-ask-${randomUUID()}`
  const askpassPath = posix.join(askpassDir, 'askpass.sh')
  rtMkdir(askpassDir)
  rtWriteText(
    askpassPath,
    '#!/bin/sh\ncase "$1" in\n  *Username*) printf "x-access-token\\n" ;;\n  *) printf "%s\\n" "$STUDIO_GIT_TOKEN" ;;\nesac\n',
    0o700,
  )
  return {
    env: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: askpassPath,
      STUDIO_GIT_TOKEN: token,
    },
    cleanup: () => {
      void rtRemoveTree(askpassDir).catch(() => {})
    },
  }
}

export interface InitializeRepoInput {
  scaffoldId: string
  variables?: Record<string, unknown>
  provider: 'github' | 'gitea'
  baseUrl?: string
  repo: string
  identityRef?: string
  defaultBranch?: string
  createDevBranch?: boolean
  commitMessage?: string
  targetLocalDir?: string
}

export function materializeScaffoldToDir(
  scaffoldId: string,
  destDir: string,
  providedVars: Record<string, unknown> = {},
): { manifest: ScaffoldManifest; fileCount: number; replacedFileCount: number; warnings: string[] } {
  const loaded = readAllScaffoldFiles(scaffoldId)
  const { values, warnings } = resolveScaffoldVariables(loaded.manifest, providedVars)
  let fileCount = 0
  let replacedFileCount = 0

  for (const file of loaded.files) {
    if (shouldIgnoreScaffoldPath(file.path, loaded.manifest.ignore)) continue
    const target = join(destDir, ...file.path.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    if (!isBinaryBuffer(file.data) && isRenderableTextPath(file.path, loaded.manifest.textExtensions)) {
      const { rendered, replacements } = renderScaffoldContent(file.data.toString('utf8'), values)
      if (replacements > 0) replacedFileCount += 1
      writeFileSync(target, rendered, 'utf8')
    } else {
      writeFileSync(target, file.data)
    }
    fileCount += 1
  }

  return { manifest: loaded.manifest, fileCount, replacedFileCount, warnings }
}

/**
 * 仅允许初始化「完全空的远程仓库」：通过 `git ls-remote` 确认无任何分支提交后再推送首提交，
 * 绝不覆盖已有代码仓，也绝不自动执行模板内任意 shell 脚本。
 */
export async function initializeEmptyRepoFromScaffold(input: InitializeRepoInput): Promise<ScaffoldInitializeResult> {
  const repo = canonicalRepoName(input.repo)
  const fallbackBase = input.provider === 'github' ? 'https://github.com' : ''
  if (!fallbackBase && !input.baseUrl) throw new Error('Gitea 仓库需要提供站点地址 baseUrl')
  const baseUrl = normalizeBaseUrl(input.baseUrl, fallbackBase)
  const branch = (input.defaultBranch?.trim() || 'main')
  if (!BRANCH_RE.test(branch) || branch.includes('..')) {
    throw new Error(`非法默认分支名：${branch}`)
  }

  const identity = resolveRepositoryIdentity(input.provider, baseUrl, input.identityRef)
  const token = getRepositoryIdentityToken(identity?.id ?? input.identityRef)
  const remoteUrl = joinBasePath(baseUrl, `${repo}.git`)
  const auth = buildGitAuthEnv(token)
  const stageRt = `/tmp/studio-scaffold-init-${randomUUID()}`
  rtMkdir(stageRt)
  const stageHost = toHostPath(stageRt)

  try {
    const lsRemote = await run('git', ['ls-remote', '--heads', remoteUrl], 30_000, auth.env)
    if (lsRemote.code !== 0) {
      const detail = (lsRemote.stderr || lsRemote.stdout || '').trim().slice(0, 240)
      throw new Error(`无法访问目标仓库 ${repo}：${detail || `git 退出码 ${lsRemote.code}`}`)
    }
    if (lsRemote.stdout.trim().length > 0) {
      throw new Error(`目标仓库 ${repo} 已有提交记录，为防止覆盖代码，已拒绝使用开发模板初始化。`)
    }

    const materialized = materializeScaffoldToDir(input.scaffoldId, stageHost, input.variables ?? {})
    const msg = input.commitMessage?.trim() || `feat: initialize project from scaffold ${materialized.manifest.id}`

    const gitRun = async (args: string[], label: string) => {
      const res = await run('git', args, 45_000, auth.env, stageRt)
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout || '').trim().slice(0, 240)
        throw new Error(`${label}失败：${detail || `退出码 ${res.code}`}`)
      }
      return res.stdout.trim()
    }

    await gitRun(['init', '-b', branch], 'git init')
    await gitRun(['config', 'user.name', 'SuperAgent Studio'], 'git config user.name')
    await gitRun(['config', 'user.email', 'studio@localhost'], 'git config user.email')
    await gitRun(['add', '.'], 'git add')
    await gitRun(['commit', '-m', msg], 'git commit')
    const commitSha = await gitRun(['rev-parse', 'HEAD'], 'git rev-parse')
    await gitRun(['remote', 'add', 'origin', remoteUrl], 'git remote add')
    await gitRun(['push', '-u', 'origin', branch], `推送默认分支 ${branch}`)

    let devBranchCreated = false
    if (input.createDevBranch && branch !== 'dev') {
      await gitRun(['checkout', '-b', 'dev'], '创建 dev 分支')
      await gitRun(['push', '-u', 'origin', 'dev'], '推送 dev 分支')
      devBranchCreated = true
    }

    return {
      ok: true,
      scaffoldId: materialized.manifest.id,
      repo,
      branch,
      devBranchCreated,
      commitSha,
      fileCount: materialized.fileCount,
      replacedFileCount: materialized.replacedFileCount,
      nextCommands: materialized.manifest.commands,
      warnings: materialized.warnings,
      message: devBranchCreated
        ? `已将模板「${materialized.manifest.name}」初始化到 ${repo}（已推送 ${branch} 和 dev 分支）。`
        : `已将模板「${materialized.manifest.name}」初始化到 ${repo}（已推送 ${branch} 分支）。`,
    }
  } finally {
    auth.cleanup()
    await rtRemoveTree(stageRt).catch(() => {})
  }
}
