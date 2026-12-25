/** Downloads inbound DingTalk, Feishu and Studio image/file attachments into a ticket's workspace `.dsh-attachments` folder. */
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Trigger } from '@superagent-studio/core'
import { InboundAttachmentsError, type AttachmentStatus, type InboundAttachment } from '../execution/application/attachments.ts'
import type { Commands } from '../infra/commands.ts'
import { downloadDingTalkFile, type FetchLike } from './dingtalk/client.ts'
import { EXT_FOR_MIME, detectImageMediaType, dingtalkImageKeys } from './dingtalk/image.ts'
import { admissionImageKeys } from './feishu/image.ts'
import { DEFAULT_MAX_MEDIA_BYTES } from './media.ts'

const execFileAsync = promisify(execFile)
const DINGTALK_FILE_TAG_RE = /\[dingtalk-file:([^\]|]+)\|([^\]]+)\]/g
const FEISHU_FILE_KEY_RE = /\bfile_[a-zA-Z0-9_-]+\b/g
const MAX_ATTACHMENTS_PER_KIND = 5

export type { InboundAttachment } from '../execution/application/attachments.ts'

/** Extracts `[dingtalk-file:<name>|<downloadCode>]` references from normalized DingTalk trigger text. */
export function dingtalkFileTags(text: string): Array<{ name: string; downloadCode: string }> {
  const seen = new Set<string>()
  const out: Array<{ name: string; downloadCode: string }> = []
  for (const match of text.matchAll(DINGTALK_FILE_TAG_RE)) {
    const name = match[1]?.trim() || 'file'
    const downloadCode = match[2]?.trim()
    if (!downloadCode || seen.has(downloadCode)) continue
    seen.add(downloadCode)
    out.push({ name, downloadCode })
  }
  return out
}

const RESERVED_FEISHU_KEYS = new Set(['file_key', 'file_name', 'file_type', 'file_size', 'file_token'])

/** Extracts Feishu `file_...` keys (and JSON `file_name` when present) from trigger text or raw message content. */
export function feishuFileKeys(text: string): Array<{ fileKey: string; fileName?: string }> {
  let jsonFileName: string | undefined
  let jsonFileKey: string | undefined
  try {
    const parsed = JSON.parse(text) as { file_key?: unknown; file_name?: unknown }
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.file_key === 'string' && /^file_[a-zA-Z0-9_-]+$/.test(parsed.file_key) && !RESERVED_FEISHU_KEYS.has(parsed.file_key)) {
        jsonFileKey = parsed.file_key
      }
      if (typeof parsed.file_name === 'string' && parsed.file_name.trim()) jsonFileName = parsed.file_name.trim()
    }
  } catch {
    // Plain text or non-JSON Feishu message; scan tokens below.
  }
  if (jsonFileKey) return [{ fileKey: jsonFileKey, ...(jsonFileName ? { fileName: jsonFileName } : {}) }]
  const keys = new Set<string>((text.match(FEISHU_FILE_KEY_RE) ?? []).filter(k => !RESERVED_FEISHU_KEYS.has(k)))
  return [...keys].map(fileKey => ({ fileKey }))
}

function sanitizeAttachmentName(raw: string, fallback = 'attachment'): string {
  const clean = basename(raw).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_').replace(/^\.+/, '')
  return clean.slice(0, 120) || fallback
}

async function ensureAttachmentsDir(workDir: string): Promise<string> {
  const attachDir = join(workDir, '.dsh-attachments')
  await mkdir(attachDir, { recursive: true })
  if (dirname(await realpath(attachDir)) !== await realpath(workDir)) throw new InvalidAttachment('附件目录不在工单工作区内')
  try {
    const { stdout } = await execFileAsync('git', ['-C', workDir, 'rev-parse', '--git-path', 'info/exclude'], { timeout: 3000 })
    const rel = stdout.trim()
    if (rel) {
      const excludeFile = rel.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rel) ? rel : join(workDir, rel)
      const current = existsSync(excludeFile) ? await readFile(excludeFile, 'utf8') : ''
      if (!current.split(/\r?\n/).some(line => line.trim() === '.dsh-attachments/' || line.trim() === '.dsh-attachments')) {
        await mkdir(dirname(excludeFile), { recursive: true })
        await writeFile(excludeFile, `${current.endsWith('\n') || !current ? current : `${current}\n`}.dsh-attachments/\n`, 'utf8')
      }
    }
  } catch {
    // Non-git workdirs need no git exclude entry.
  }
  return attachDir
}

const shortHash = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16)

export interface DownloadTriggerAttachmentsInput {
  trigger: Trigger
  text: string
  workDir: string
  dingtalk?: { clientId: string; clientSecret: string }
  commands?: Commands
  readStudioAttachment?: (id: string) => Promise<Buffer>
  signal?: AbortSignal
  fetchImpl?: FetchLike
  contextOnly?: boolean
  onStatus?: (items: AttachmentStatus[]) => void
}

interface Reference {
  kind: InboundAttachment['kind']
  key: string
  name: string
  required?: boolean
}

const studioAttachment = z.object({
  kind: z.enum(['image', 'file']), id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  name: z.string().min(1).max(120), required: z.boolean().optional(),
})

function references(trigger: Trigger, text: string): Reference[] {
  if (trigger.source === 'studio' && trigger.meta.attachments !== undefined) {
    const entries = Array.isArray(trigger.meta.attachments) ? trigger.meta.attachments : [null]
    return entries.map(entry => {
      const parsed = studioAttachment.safeParse(entry)
      if (!parsed.success) return { kind: 'file', key: '', name: 'Studio 附件' }
      return { kind: parsed.data.kind, key: parsed.data.id, name: parsed.data.name, required: parsed.data.required }
    })
  }
  if (trigger.source === 'dingtalk') {
    const items: Reference[] = [
      ...dingtalkImageKeys(text).map((key, index) => ({ kind: 'image' as const, key, name: `钉钉图片 ${index + 1}` })),
      ...dingtalkFileTags(text).map(file => ({ kind: 'file' as const, key: file.downloadCode, name: file.name })),
    ]
    if (trigger.meta.missingImage === true) items.push({ kind: 'image', key: '', name: '钉钉图片' })
    if (typeof trigger.meta.missingFile === 'string') items.push({ kind: 'file', key: '', name: trigger.meta.missingFile })
    return items
  }
  if (trigger.source === 'feishu') {
    // Only treat explicit attachment references as material. Common code symbols such as file_path are ordinary text.
    const explicit = (key: string) => /^(?:file|img)_v\d+_/.test(key) || text.trim() === key
      || text.includes(`(${key})`) || text.includes(`"${key}"`) || text.includes(`'${key}'`)
    return [
      ...admissionImageKeys(text).filter(explicit).map(key => ({ kind: 'image' as const, key, name: `${key}.png` })),
      ...feishuFileKeys(text).filter(file => explicit(file.fileKey)).map(file => ({ kind: 'file' as const, key: file.fileKey, name: file.fileName ?? file.fileKey })),
    ]
  }
  return []
}

/** Permanent errors are safe for the Ticket. Never expose arbitrary CLI output, URLs or provider messages. */
class InvalidAttachment extends Error {}

function validateBytes(size: number) {
  if (!size) throw new InvalidAttachment('文件为空')
  if (size > DEFAULT_MAX_MEDIA_BYTES) throw new InvalidAttachment('超过单个附件 20 MB 上限')
}

async function download(input: DownloadTriggerAttachmentsInput, ref: Reference, dir: string): Promise<InboundAttachment> {
  const { trigger, dingtalk, commands, signal, fetchImpl = fetch } = input
  const { key, kind } = ref
  const name = sanitizeAttachmentName(ref.name, kind)
  const prefix = shortHash(`${trigger.id}:${kind}:${key}`)
  let data: Buffer
  if (trigger.source === 'feishu') {
    const message = trigger.meta.messageId
    if (!commands || typeof message !== 'string' || !/^om_[a-zA-Z0-9_-]+$/.test(message)) {
      throw new InvalidAttachment('飞书消息标识或下载工具不可用')
    }
    const cmd = signal ? commands.withSignal(signal) : commands
    const temp = await mkdtemp(join(dir, 'feishu-'))
    try {
      const result = z.object({ saved_path: z.string() }).parse(await cmd.lark([
        'im', '+messages-resources-download', '--message-id', message, '--file-key', key,
        '--type', kind, '--output', `./${name}`,
      ], temp))
      const path = await realpath(result.saved_path)
      if (dirname(path) !== await realpath(temp)) throw new InvalidAttachment('下载位置无效')
      const info = await stat(path)
      if (!info.isFile()) throw new InvalidAttachment('未返回常规文件')
      validateBytes(info.size)
      data = await readFile(path, { signal })
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  } else if (trigger.source === 'studio') {
    if (!input.readStudioAttachment) throw new InvalidAttachment('Studio 附件存储不可用')
    data = await input.readStudioAttachment(key)
  } else {
    if (!dingtalk?.clientId || !dingtalk.clientSecret) throw new InvalidAttachment('钉钉机器人未配置')
    const request: FetchLike = signal ? (url, init) => fetchImpl(url, { ...init,
      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }) : fetchImpl
    data = (await downloadDingTalkFile(dingtalk.clientId, dingtalk.clientSecret, key, request)).data
  }
  signal?.throwIfAborted()
  validateBytes(data.byteLength)
  const mime = kind === 'image' ? detectImageMediaType(data) : undefined
  if (kind === 'image' && !mime) throw new InvalidAttachment('图片损坏或格式不受支持')
  const display = mime && trigger.source === 'dingtalk' ? `dingtalk-${prefix}${EXT_FOR_MIME[mime]}` : name
  const filename = mime ? `${prefix}${EXT_FOR_MIME[mime]}` : `${prefix}-${name}`
  const path = join(dir, filename)
  // Replace an earlier staged file atomically. A failed retry leaves no truncated file in a frozen command.
  const temp = join(dir, `.${randomUUID()}.part`)
  try {
    await writeFile(temp, data, { flag: 'wx', mode: 0o600, signal })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
  return { kind, name: display, path }
}

/** Resolve each item independently. Retry transient failures only, and report the entire receipt before blocking. */
export async function downloadTriggerAttachments(input: DownloadTriggerAttachmentsInput): Promise<InboundAttachment[]> {
  const { trigger, text, workDir, signal } = input
  const results: InboundAttachment[] = []
  const items: AttachmentStatus[] = []
  const counts = { image: 0, file: 0 }
  let dir: string | undefined
  for (const ref of references(trigger, text)) {
    signal?.throwIfAborted()
    const item: AttachmentStatus = { triggerId: trigger.id, kind: ref.kind, name: sanitizeAttachmentName(ref.name, ref.kind),
      attempts: 0, status: 'missing', required: ref.required ?? !input.contextOnly }
    items.push(item)
    if (++counts[ref.kind] > MAX_ATTACHMENTS_PER_KIND) item.reason = `同一种类最多接收 ${MAX_ATTACHMENTS_PER_KIND} 项，请拆分发送`
    else if (!ref.key) item.reason = '缺少有效附件标识，请重新上传'
    else if (!workDir) item.reason = '工单工作区不可用'
    else for (const delay of [0, 150, 450]) {
      if (delay) await wait(delay, undefined, { signal })
      item.attempts++
      try {
        dir ??= await ensureAttachmentsDir(workDir)
        const attached = await download(input, ref, dir)
        results.push(attached)
        item.name = attached.name
        item.status = 'staged'
        break
      } catch (error) {
        signal?.throwIfAborted()
        if (error instanceof InvalidAttachment) { item.reason = error.message; break }
        if (error instanceof Error && /HTTP (401|403)\b/.test(error.message)) { item.reason = '来源拒绝读取，请检查机器人权限'; break }
        if (item.attempts === 3) item.reason = '读取或写入失败，请检查原文件和工作区'
      }
    }
  }
  if (items.length) input.onStatus?.(items)
  if (items.some(item => item.required && item.status === 'missing')) throw new InboundAttachmentsError(items)
  return results
}
