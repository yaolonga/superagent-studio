import { describe, expect, it, vi } from 'vitest'

const files = new Map<string, string>()

vi.mock('../../src/server/infra/exec.js', () => ({
  PATHS: { root: '/isolated/progress-root' },
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  rtExists: (path: string) => files.has(path),
  rtMkdir: () => {},
  rtReadText: (path: string) => files.get(path) ?? '',
  rtWriteText: (path: string, text: string) => {
    files.set(path, text)
  },
}))

import {
  createProfileLifecycleTracker,
  readProfileLifecycleTrace,
} from '../../src/server/services/profile/lifecycle/progress.js'

describe('Profile 启动过程日志追踪', () => {
  it('记录完整步骤耗时并自动脱敏 token', () => {
    files.clear()
    const tracker = createProfileLifecycleTracker('alpha', 'start')
    const step = tracker.beginStep('config', '同步配置')
    step.log('panel url http://127.0.0.1:3082/?token=super-secret-value&foo=bar')
    step.done('端口 3082')
    tracker.finish(true, '服务已就绪')

    const trace = readProfileLifecycleTrace('alpha')
    expect(trace).not.toBeNull()
    expect(trace?.status).toBe('done')
    expect(trace?.steps).toHaveLength(1)
    expect(trace?.steps[0]).toMatchObject({ key: 'config', label: '同步配置', state: 'done', detail: '端口 3082' })
    const joined = trace!.lines.join('\n')
    expect(joined).toContain('=== 开始启动项目 alpha ===')
    expect(joined).toContain('[步骤] 同步配置')
    expect(joined).toContain('[完成] 同步配置')
    expect(joined).toContain('token=***REDACTED***')
    expect(joined).not.toContain('super-secret-value')
    expect(joined).toContain('=== 启动完成')
  })
})
