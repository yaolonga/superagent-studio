import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import {
  DEFAULT_SCAFFOLD_IGNORE,
  DEFAULT_TEXT_EXTENSIONS,
  type ScaffoldDetail,
  type ScaffoldManifest,
  type ScaffoldUpdateCheckResult,
} from '../../../shared/scaffolds.js'
import { readProject } from '../../infra/dsh-client.js'
import { PROJECTS, run } from '../../infra/exec.js'
import { rtExists, rtMkdir, rtRemoveTree, toHostPath } from '../../infra/runtime.js'
import { extractArchive } from '../archive.js'
import { getRepositoryIdentityToken, resolveRepositoryIdentity } from '../identity.js'
import { canonicalRepoName, joinBasePath, normalizeBaseUrl } from '../repositories/normalize.js'
import {
  assertSafeRelPath,
  assertValidScaffoldId,
  isBuiltinScaffold,
  listScaffolds,
  normalizeScaffoldManifest,
  readStoredScaffoldMeta,
  saveCustomScaffold,
} from './catalog.js'
import {
  buildGitAuthEnv,
  isBinaryBuffer,
  isRenderableTextPath,
  shouldIgnoreScaffoldPath,
} from './engine.js'

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
const MAX_FILES = 3000
const MAX_EXTRACT_BYTES = 120 * 1024 * 1024

function suggestId(base: string): string {
  const existing = new Set(listScaffolds().map((item) => item.id))
  const cleanBase = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 50) || 'scaffold'
  if (!existing.has(cleanBase) && !isBuiltinScaffold(cleanBase)) return cleanBase
  for (let i = 2; i < 1000; i++) {
    const candidate = `${cleanBase}-${i}`
    if (!existing.has(candidate) && !isBuiltinScaffold(candidate)) return candidate
  }
  return `${cleanBase}-${randomBytes(3).toString('hex')}`
}

function resolveIdWithConflict(
  desiredId: string,
  policy: 'error' | 'overwrite' | 'rename',
): string {
  const cleanId = assertValidScaffoldId(desiredId)
  if (isBuiltinScaffold(cleanId)) {
    if (policy === 'rename') return suggestId(cleanId)
    throw new Error(`模板 ID「${cleanId}」与内置模板重名，请更换 ID 或选择重命名导入`)
  }
  const exists = Boolean(readStoredScaffoldMeta(cleanId))
  if (!exists) return cleanId
  if (policy === 'overwrite') return cleanId
  if (policy === 'rename') return suggestId(cleanId)
  throw new Error(`已存在同名开发模板「${cleanId}」，请确认覆盖或更换 ID`)
}

function unwrapSingleTopDir(rootDir: string): string {
  const entries = readdirSync(rootDir, { withFileTypes: true }).filter(
    (entry) => entry.name !== '__MACOSX' && entry.name !== '.DS_Store',
  )
  if (entries.length === 1 && entries[0]!.isDirectory()) {
    return join(rootDir, entries[0]!.name)
  }
  return rootDir
}

function collectSafeHostFiles(
  rootDir: string,
  ignorePatterns: readonly string[],
  prefix = '',
  stats = { files: 0, bytes: 0 },
): Array<{ path: string; data: Buffer }> {
  const out: Array<{ path: string; data: Buffer }> = []
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (shouldIgnoreScaffoldPath(rel, ignorePatterns)) continue
    const full = join(rootDir, entry.name)
    let st
    try {
      st = lstatSync(full)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      out.push(...collectSafeHostFiles(full, ignorePatterns, rel, stats))
    } else if (st.isFile()) {
      const data = readFileSync(full)
      stats.files += 1
      stats.bytes += data.length
      if (stats.files > MAX_FILES) throw new Error(`模板文件数量超过上限（最多 ${MAX_FILES} 个）`)
      if (stats.bytes > MAX_EXTRACT_BYTES) throw new Error('模板解压总大小超过 120MB 上限')
      out.push({ path: rel, data })
    }
  }
  return out
}

function readOptionalManifest(rootDir: string, fallbackId: string, fallbackName: string): ScaffoldManifest {
  const manifestPath = join(rootDir, 'template.json')
  let raw: Partial<ScaffoldManifest> = {}
  if (existsSync(manifestPath)) {
    try {
      raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<ScaffoldManifest>
    } catch (error) {
      throw new Error(`template.json 解析失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return normalizeScaffoldManifest({
    ...raw,
    id: raw.id ? String(raw.id) : fallbackId,
    name: raw.name ? String(raw.name) : fallbackName,
  })
}

export async function importScaffoldArchive(
  buffer: Buffer,
  filename: string,
  options: { conflictPolicy?: 'error' | 'overwrite' | 'rename'; newId?: string } = {},
): Promise<ScaffoldDetail> {
  if (!buffer?.length) throw new Error('上传文件为空')
  if (buffer.length > MAX_ARCHIVE_BYTES) {
    throw new Error('压缩包大小超过上限（最大 50MB）')
  }
  const lower = filename.toLowerCase()
  if (!lower.endsWith('.zip') && !lower.endsWith('.tar.gz') && !lower.endsWith('.tgz')) {
    throw new Error('仅支持上传 .zip、.tar.gz 或 .tgz 格式的模板包')
  }

  const stage = mkdtempSync(join(tmpdir(), 'studio-scaffold-zip-'))
  try {
    extractArchive(buffer, filename, stage)
    const contentRoot = unwrapSingleTopDir(stage)
    const stem = filename.replace(/\.(tar\.gz|tgz|zip)$/i, '')
    const fallbackId = options.newId?.trim() || suggestId(stem)
    const manifest = readOptionalManifest(contentRoot, fallbackId, stem || fallbackId)
    const finalId = resolveIdWithConflict(options.newId?.trim() || manifest.id, options.conflictPolicy ?? 'error')
    const finalManifest = { ...manifest, id: finalId }
    const files = collectSafeHostFiles(contentRoot, finalManifest.ignore)
    if (!files.length) throw new Error('过滤忽略项后模板中没有可用文件')

    return await saveCustomScaffold({
      manifest: finalManifest,
      source: { kind: 'zip', filename },
      files,
    })
  } finally {
    try {
      rmSync(stage, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

export interface GitImportInput {
  provider: 'github' | 'gitea'
  baseUrl?: string
  repo: string
  ref?: string
  subpath?: string
  identityRef?: string
  id?: string
  name?: string
  conflictPolicy?: 'error' | 'overwrite' | 'rename'
}

export async function importScaffoldFromGit(input: GitImportInput): Promise<ScaffoldDetail> {
  const repo = canonicalRepoName(input.repo)
  const fallbackBase = input.provider === 'github' ? 'https://github.com' : ''
  if (!fallbackBase && !input.baseUrl) throw new Error('Gitea 模板仓库需要填写 baseUrl')
  const baseUrl = normalizeBaseUrl(input.baseUrl, fallbackBase)
  const ref = input.ref?.trim() || ''
  if (ref && (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.includes('..'))) {
    throw new Error(`非法的分支或标签名：${ref}`)
  }
  const subpath = input.subpath?.trim() ? assertSafeRelPath(input.subpath) : ''
  const identity = resolveRepositoryIdentity(input.provider, baseUrl, input.identityRef)
  const token = getRepositoryIdentityToken(identity?.id ?? input.identityRef)
  const remoteUrl = joinBasePath(baseUrl, `${repo}.git`)
  const auth = buildGitAuthEnv(token)
  const stageRt = `/tmp/studio-scaffold-git-${randomUUID()}`
  rtMkdir(stageRt)

  try {
    const args = ['clone', '--depth', '1']
    if (ref) args.push('--branch', ref)
    args.push(remoteUrl, stageRt)
    const cloned = await run('git', args, 90_000, auth.env)
    if (cloned.code !== 0) {
      const detail = (cloned.stderr || cloned.stdout || '').trim().slice(0, 260)
      throw new Error(`拉取模板仓库失败：${detail || `git 退出码 ${cloned.code}`}`)
    }
    const shaRes = await run('git', ['rev-parse', 'HEAD'], 10_000, auth.env, stageRt)
    const commitSha = shaRes.code === 0 ? shaRes.stdout.trim() : undefined

    const branchRes = ref ? null : await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], 10_000, auth.env, stageRt)
    const resolvedRef = ref || (branchRes?.code === 0 ? branchRes.stdout.trim() : 'HEAD')

    const stageHost = toHostPath(stageRt)
    const contentRoot = subpath ? join(stageHost, ...subpath.split('/')) : stageHost
    if (!existsSync(contentRoot)) {
      throw new Error(`模板子目录不存在：${subpath}`)
    }

    const repoShort = repo.split('/')[1] || repo
    const fallbackName = input.name?.trim() || (subpath ? posix.basename(subpath) : repoShort)
    const fallbackId = input.id?.trim() || suggestId(fallbackName)
    const manifest = readOptionalManifest(contentRoot, fallbackId, fallbackName)
    const finalId = resolveIdWithConflict(input.id?.trim() || manifest.id, input.conflictPolicy ?? 'error')
    const finalManifest = {
      ...manifest,
      id: finalId,
      ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    }
    const files = collectSafeHostFiles(contentRoot, finalManifest.ignore)
    if (!files.length) throw new Error('过滤忽略项后模板目录为空')

    return await saveCustomScaffold({
      manifest: finalManifest,
      source: {
        kind: 'git',
        provider: input.provider,
        baseUrl,
        repo,
        ref: resolvedRef,
        ...(subpath ? { subpath } : {}),
        ...(identity?.id ? { identityRef: identity.id } : {}),
        ...(commitSha ? { commitSha } : {}),
        syncedAt: new Date().toISOString(),
      },
      files,
    })
  } finally {
    auth.cleanup()
    await rtRemoveTree(stageRt).catch(() => {})
  }
}

export async function checkScaffoldGitUpdate(id: string): Promise<ScaffoldUpdateCheckResult> {
  const safeId = assertValidScaffoldId(id)
  const stored = readStoredScaffoldMeta(safeId)
  if (!stored || stored.source.kind !== 'git' || !stored.source.repo || !stored.source.provider || !stored.source.baseUrl) {
    return {
      scaffoldId: safeId,
      supported: false,
      hasUpdate: false,
      message: '仅从 Git 仓库导入的开发模板支持检测更新。',
    }
  }
  const identity = resolveRepositoryIdentity(stored.source.provider, stored.source.baseUrl, stored.source.identityRef)
  const token = getRepositoryIdentityToken(identity?.id ?? stored.source.identityRef)
  const remoteUrl = joinBasePath(stored.source.baseUrl, `${stored.source.repo}.git`)
  const ref = stored.source.ref || 'HEAD'
  const auth = buildGitAuthEnv(token)
  try {
    const res = await run('git', ['ls-remote', remoteUrl, ref], 25_000, auth.env)
    if (res.code !== 0) {
      throw new Error((res.stderr || res.stdout || `退出码 ${res.code}`).trim().slice(0, 200))
    }
    const line = res.stdout.trim().split(/\r?\n/)[0]
    const latestCommit = line?.split(/\s+/)[0]?.trim()
    if (!latestCommit) {
      return {
        scaffoldId: safeId,
        supported: true,
        hasUpdate: false,
        currentCommit: stored.source.commitSha,
        ref,
        message: `未找到远端引用 ${ref}。`,
      }
    }
    const hasUpdate = Boolean(stored.source.commitSha && latestCommit !== stored.source.commitSha)
    return {
      scaffoldId: safeId,
      supported: true,
      hasUpdate,
      currentCommit: stored.source.commitSha,
      latestCommit,
      ref,
      message: hasUpdate
        ? `发现新提交 ${latestCommit.slice(0, 7)}（当前 ${stored.source.commitSha?.slice(0, 7) ?? '未知'}）。`
        : `已是最新版本（${latestCommit.slice(0, 7)}）。`,
    }
  } finally {
    auth.cleanup()
  }
}

export async function syncScaffoldFromGit(id: string): Promise<ScaffoldDetail> {
  const safeId = assertValidScaffoldId(id)
  const stored = readStoredScaffoldMeta(safeId)
  if (!stored || stored.source.kind !== 'git' || !stored.source.repo || !stored.source.provider || !stored.source.baseUrl) {
    throw new Error('仅从 Git 仓库导入的开发模板支持同步更新')
  }
  return importScaffoldFromGit({
    provider: stored.source.provider,
    baseUrl: stored.source.baseUrl,
    repo: stored.source.repo,
    ref: stored.source.ref,
    subpath: stored.source.subpath,
    identityRef: stored.source.identityRef,
    id: safeId,
    name: stored.manifest.name,
    conflictPolicy: 'overwrite',
  })
}

export interface ExportScaffoldInput {
  sourceType: 'project' | 'directory'
  projectId?: string
  directory?: string
  id: string
  name?: string
  description?: string
  tags?: string[]
  templatizeToken?: string
  conflictPolicy?: 'error' | 'overwrite' | 'rename'
}

export async function exportScaffoldFromSource(input: ExportScaffoldInput): Promise<ScaffoldDetail> {
  let hostRoot = ''
  let exportedFromProject: string | undefined
  let exportedFromPath: string | undefined
  let defaultName = input.name?.trim() || input.id

  if (input.sourceType === 'project') {
    if (!input.projectId) throw new Error('请选择要提炼的 Studio 项目')
    const project = readProject(input.projectId)
    const fallbackRepo = posix.join(PROJECTS, input.projectId, 'repo')
    const repoPath = project.clone?.trim() || (rtExists(fallbackRepo) ? fallbackRepo : '')
    if (!repoPath) {
      throw new Error(`项目 ${input.projectId} 未记录本地代码仓库路径，请改用「本地目录」方式提炼。`)
    }
    hostRoot = toHostPath(repoPath)
    exportedFromProject = input.projectId
    defaultName = input.name?.trim() || `${project.alias || input.projectId} 模板`
  } else {
    const dir = String(input.directory ?? '').trim()
    if (!dir) throw new Error('请填写本地目录路径')
    hostRoot = toHostPath(dir)
    exportedFromPath = dir
  }

  if (!existsSync(hostRoot) || !lstatSync(hostRoot).isDirectory()) {
    throw new Error(`来源目录不存在或不可访问：${hostRoot}`)
  }

  const finalId = resolveIdWithConflict(input.id, input.conflictPolicy ?? 'error')
  const ignore = [...DEFAULT_SCAFFOLD_IGNORE, '.superagent-studio', '*.sqlite', '*.db']
  const rawFiles = collectSafeHostFiles(hostRoot, ignore)
  if (!rawFiles.length) throw new Error('过滤构建产物与敏感文件后目录为空')

  const tokenToReplace = input.templatizeToken?.trim()
  const files = rawFiles.map((file) => {
    if (tokenToReplace && !isBinaryBuffer(file.data) && isRenderableTextPath(file.path, DEFAULT_TEXT_EXTENSIONS)) {
      const content = file.data.toString('utf8')
      if (content.includes(tokenToReplace)) {
        return { path: file.path, data: Buffer.from(content.split(tokenToReplace).join('{{projectName}}'), 'utf8') }
      }
    }
    return file
  })

  const tags = Array.isArray(input.tags) && input.tags.length ? input.tags : ['custom']
  const manifest = normalizeScaffoldManifest({
    id: finalId,
    name: defaultName,
    description: input.description?.trim() || (exportedFromProject ? `从项目 ${exportedFromProject} 脱敏提炼的开发模板` : '从本地目录脱敏提炼的开发模板'),
    version: '1.0.0',
    tags,
    variables: [
      { key: 'projectName', label: '项目名称', type: 'text', required: true, default: tokenToReplace || finalId },
    ],
    ignore,
    textExtensions: [...DEFAULT_TEXT_EXTENSIONS],
    requiredTools: ['git'],
    commands: {},
    defaults: {},
  })

  return await saveCustomScaffold({
    manifest,
    source: {
      kind: 'export',
      ...(exportedFromProject ? { exportedFromProject } : {}),
      ...(exportedFromPath ? { exportedFromPath } : {}),
      syncedAt: new Date().toISOString(),
    },
    files,
  })
}
