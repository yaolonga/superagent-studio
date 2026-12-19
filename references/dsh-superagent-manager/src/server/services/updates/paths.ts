import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { checked, errorMessage, isLink, type UpdateRecoveryIo } from './io.js'

export function validateUpdatePaths(bundle: string, state?: string): void {
  if (
    !posix.isAbsolute(bundle) ||
    posix.resolve(bundle) !== bundle ||
    posix.basename(bundle) !== 'dsh-superagent' ||
    posix.basename(posix.dirname(bundle)) !== 'bundles'
  )
    throw new Error('插件更新目录不符合 Manager 布局，已停止更新')
  if (state && state !== posix.join(posix.dirname(posix.dirname(bundle)), 'state', 'superagent-update.json'))
    throw new Error('更新状态文件路径不符合 Manager 布局')
}

export function temporaryUpdatePath(bundle: string, kind: 'backup' | 'stage'): string {
  validateUpdatePaths(bundle)
  return posix.join(posix.dirname(bundle), `.dsh-superagent-${kind}-${randomUUID()}`)
}

/** 清理仅允许本轮生成的、经实际路径核验的兄弟目录。 */
export async function cleanupUpdatePath(
  io: UpdateRecoveryIo,
  bundle: string,
  temporary: string,
): Promise<string | undefined> {
  try {
    validateUpdatePaths(bundle)
    if (
      posix.dirname(temporary) !== posix.dirname(bundle) ||
      !/^\.dsh-superagent-(?:backup|stage)-[\da-f-]{36}$/.test(posix.basename(temporary))
    )
      throw new Error('更新临时目录越界，未清理任何文件')
    if (await isLink(io, temporary)) throw new Error('更新临时目录是符号链接，未清理任何文件')
    if (!io.exists(temporary)) return undefined
    const parent = await checked(io, 'realpath', ['--', posix.dirname(bundle)], '核验更新目录失败')
    const actual = await checked(io, 'realpath', ['--', temporary], '核验更新临时目录失败')
    if (actual.stdout.trim() !== posix.join(parent.stdout.trim(), posix.basename(temporary)))
      throw new Error('更新临时目录实际路径越界，未清理任何文件')
    await checked(io, 'rm', ['-rf', '--', temporary], '清理更新临时目录失败', 0)
    if (io.exists(temporary)) throw new Error('更新临时目录仍存在')
  } catch (error) {
    return `${errorMessage(error)}；目录保留在 ${temporary}`
  }
}
