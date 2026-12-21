import { randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import { posix } from 'node:path'
import type { ProjectMeta } from '../../infra/dsh-client.js'
import { PROJECTS } from '../../infra/exec.js'
import { rtExists, rtRemoveFileSync, rtWriteText, toHostPath } from '../../infra/runtime.js'

/** 在同目录完成临时写入和原子替换，写入失败不会截断既有项目配置。 */
export function writeReleaseProject(profile: string, project: ProjectMeta): void {
  const target = posix.join(PROJECTS, profile, 'project.json')
  const temporary = `${target}.release-${randomUUID()}.tmp`
  try {
    rtWriteText(temporary, `${JSON.stringify(project, null, 2)}\n`, 0o600)
    renameSync(toHostPath(temporary), toHostPath(target))
  } finally {
    if (rtExists(temporary)) {
      try {
        rtRemoveFileSync(temporary)
      } catch {
        /* 不让临时文件清理错误改变已提交的结果。 */
      }
    }
  }
}
