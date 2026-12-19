/** Downloads inbound DingTalk and Feishu image/file attachments into a ticket's workspace `.dsh-attachments` folder. */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Trigger } from '@superagent-studio/core'
import type { Commands } from '../infra/commands.ts'
import { downloadDingTalkFile, type FetchLike } from './dingtalk/client.ts'
import { EXT_FOR_MIME, detectImageMediaType, dingtalkImageKeys } from './dingtalk/image.ts'
import { admissionImageKeys } from './feishu/image.ts'
import { DEFAULT_MAX_MEDIA_BYTES } from './media.ts'

const execFileAsync = promisify(execFile)
const DINGTALK_FILE_TAG_RE = /\[dingtalk-file:([^\]|]+)\|([^\]]+)\]/g
const FEISHU_FILE_KEY_RE = /\bfile_[a-zA-Z0-9_-]+\b/g
const MAX_ATTACHMENTS_PER_KIND = 5

export interface InboundAttachment {
  kind: 'image' | 'file'
  path: string
  name: string
}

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

const shortHash = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 8)

export interface DownloadTriggerAttachmentsInput {
  trigger: Trigger
  text: string
  workDir: string
  dingtalk?: { clientId: string; clientSecret: string }
  commands?: Commands
  signal?: AbortSignal
  fetchImpl?: FetchLike
}

/** Downloads inbound image and file attachments referenced in a trigger into `<workDir>/.dsh-attachments`. */
export async function downloadTriggerAttachments(input: DownloadTriggerAttachmentsInput): Promise<InboundAttachment[]> {
  const { trigger, text, workDir, dingtalk, commands, signal, fetchImpl = fetch } = input
  if (!workDir) return []

  const dtImages = trigger.source === 'dingtalk' ? dingtalkImageKeys(text).slice(0, MAX_ATTACHMENTS_PER_KIND) : []
  const dtFiles = trigger.source === 'dingtalk' ? dingtalkFileTags(text).slice(0, MAX_ATTACHMENTS_PER_KIND) : []
  const fsImages = trigger.source === 'feishu' ? admissionImageKeys(text).slice(0, MAX_ATTACHMENTS_PER_KIND) : []
  const fsFiles = trigger.source === 'feishu' ? feishuFileKeys(text).slice(0, MAX_ATTACHMENTS_PER_KIND) : []

  if (!dtImages.length && !dtFiles.length && !fsImages.length && !fsFiles.length) return []

  const results: InboundAttachment[] = []
  let attachDir: string | undefined
  const ensureDir = async () => attachDir ?? (attachDir = await ensureAttachmentsDir(workDir))

  if (dingtalk?.clientId && dingtalk?.clientSecret) {
    for (const code of dtImages) {
      try {
        const { data, contentType } = await downloadDingTalkFile(dingtalk.clientId, dingtalk.clientSecret, code, fetchImpl)
        const mediaType = detectImageMediaType(data, contentType)
        if (!mediaType || data.byteLength === 0 || data.byteLength > DEFAULT_MAX_MEDIA_BYTES) continue
        const dir = await ensureDir()
        const fileName = `dingtalk-${shortHash(code)}${EXT_FOR_MIME[mediaType]}`
        const target = join(dir, fileName)
        await writeFile(target, data, { flag: 'w' })
        results.push({ kind: 'image', path: target, name: fileName })
      } catch {
        // Best-effort attachment download; never fail the turn if one attachment cannot be retrieved.
      }
    }
    for (const file of dtFiles) {
      try {
        const { data } = await downloadDingTalkFile(dingtalk.clientId, dingtalk.clientSecret, file.downloadCode, fetchImpl)
        if (data.byteLength === 0 || data.byteLength > DEFAULT_MAX_MEDIA_BYTES) continue
        const dir = await ensureDir()
        const safeName = `${shortHash(file.downloadCode)}-${sanitizeAttachmentName(file.name)}`
        const target = join(dir, safeName)
        await writeFile(target, data, { flag: 'w' })
        results.push({ kind: 'file', path: target, name: sanitizeAttachmentName(file.name) })
      } catch {
        // Best-effort file download.
      }
    }
  }

  const feishuMessageId = trigger.source === 'feishu' && typeof trigger.meta.messageId === 'string' ? trigger.meta.messageId : undefined
  if (commands && feishuMessageId && /^om_[a-zA-Z0-9_-]+$/.test(feishuMessageId)) {
    const cmd = signal ? commands.withSignal(signal) : commands
    const downloadFeishu = async (fileKey: string, type: 'image' | 'file', preferredName: string) => {
      try {
        const dir = await ensureDir()
        const outRel = `./${shortHash(fileKey)}-${sanitizeAttachmentName(preferredName, type)}`
        const downloaded = z.object({ saved_path: z.string() }).parse(
          await cmd.lark(['im', '+messages-resources-download', '--message-id', feishuMessageId, '--file-key', fileKey, '--type', type, '--output', outRel], dir),
        )
        const resolved = await realpath(downloaded.saved_path)
        if (dirname(resolved) !== await realpath(dir)) return
        const resolvedName = basename(resolved)
        if (type === 'image' && !['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(extname(resolvedName).toLowerCase())) return
        results.push({ kind: type, path: resolved, name: preferredName })
      } catch {
        // Best-effort Feishu attachment download.
      }
    }
    for (const imageKey of fsImages) await downloadFeishu(imageKey, 'image', `${imageKey}.png`)
    for (const file of fsFiles) await downloadFeishu(file.fileKey, 'file', file.fileName ?? file.fileKey)
  }

  return results
}
