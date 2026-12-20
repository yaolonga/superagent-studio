import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { runProjectCommand } from './projects.js'

export async function runShutdown(scope: 'studio' | 'all', packageRoot: string): Promise<number> {
  if (scope === 'all') {
    process.stdout.write('正在停止所有项目...\n')
    const result = await runProjectCommand({ projectAction: 'stop', all: true })
    if (result !== 0) {
      process.stderr.write('有项目未能确认停止，Studio 保持运行。\n')
      return result
    }
  }

  const script = join(packageRoot, 'scripts', 'studio.mjs')
  const result = spawnSync(process.execPath, [script, 'stop'], { stdio: 'inherit', windowsHide: true })
  if (result.error) throw result.error
  return result.status ?? 1
}

