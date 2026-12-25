/** Persist validated Studio media before a Trigger can become visible to the Engine. */
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { STUDIO_IMAGE_BYTES, type StudioHandoffAttachment } from '@superagent-studio/contracts/studio-handoff'

function digest(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

async function attachmentDirectory(stateDir: string): Promise<string> {
  const path = join(stateDir, 'studio-attachments')
  await mkdir(path, { recursive: true, mode: 0o700 })
  const dir = await realpath(path)
  if (dirname(dir) !== await realpath(stateDir) || (await lstat(path)).isSymbolicLink()) {
    throw new Error('Studio 附件存储目录无效')
  }
  return dir
}

export async function saveStudioAttachments(stateDir: string, attachments: readonly StudioHandoffAttachment[]) {
  const dir = await attachmentDirectory(stateDir)
  const refs = []
  for (const item of attachments) {
    const data = Buffer.from(item.data, item.kind === 'image' ? 'base64' : 'utf8')
    const id = digest(data)
    const temp = join(dir, randomUUID() + '.part')
    try {
      await writeFile(temp, data, { flag: 'wx', mode: 0o600 })
      await rename(temp, join(dir, id))
    } finally {
      await rm(temp, { force: true })
    }
    refs.push({ id, name: item.name, kind: item.kind === 'image' ? 'image' as const : 'file' as const, required: true })
  }
  return refs
}

export async function readStudioAttachment(stateDir: string, id: string): Promise<Buffer> {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Studio 附件引用无效')
  const path = join(await attachmentDirectory(stateDir), id)
  const info = await lstat(path)
  if (!info.isFile() || !info.size || info.size > STUDIO_IMAGE_BYTES) throw new Error('Studio 附件文件无效')
  const data = await readFile(path)
  if (digest(data) !== id) throw new Error('Studio 附件内容校验失败')
  return data
}
