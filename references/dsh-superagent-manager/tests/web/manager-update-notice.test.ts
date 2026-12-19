import { describe, expect, it } from 'vitest'
import { selectManagerUpdateNotice } from '../../src/web/components/manager-updates/update-notice.js'

const release = {
  tag: 'v0.4.0',
  name: 'Manager 0.4.0',
  url: 'https://example.invalid/v0.4.0',
  publishedAt: null,
  body: '',
}

const manager = {
  repo: 'example/manager',
  currentVersion: '0.3.0',
  latest: release,
  releases: [release],
  hasUpdate: true,
  error: null,
}

const status = {
  currentVersion: '0.3.0',
  installation: {
    kind: 'npm' as const,
    packageRoot: '/manager',
    canUpdate: true,
    canRestart: true,
    reason: null,
    manualCommand: null,
  },
  job: null,
}

describe('管理台更新提示', () => {
  it('使用实际运行版本比较稳定版本，忽略过期快照和预发布', () => {
    expect(selectManagerUpdateNotice(manager, status)).toMatchObject({
      kind: 'release',
      currentVersion: '0.3.0',
      version: 'v0.4.0',
    })
    expect(selectManagerUpdateNotice(manager, { ...status, currentVersion: '0.4.0' })).toBeNull()
    expect(selectManagerUpdateNotice(manager, { ...status, currentVersion: '0.5.0' })).toBeNull()
    expect(selectManagerUpdateNotice(manager, { ...status, currentVersion: '0.3.0-beta.1' })).toMatchObject({
      version: 'v0.4.0',
    })
    expect(
      selectManagerUpdateNotice({ ...manager, latest: { ...release, prerelease: true } }, status),
    ).toBeNull()
    expect(
      selectManagerUpdateNotice({ ...manager, latest: { ...release, tag: 'nightly' } }, status),
    ).toBeNull()
    expect(selectManagerUpdateNotice({ ...manager, error: '检查失败' }, status)).toBeNull()
  })

  it.each(['v00.4.0', 'v0.04.0', 'v0.4.00'])('不提示安装器不接受的前导零标签 %s', (tag) => {
    expect(selectManagerUpdateNotice({ ...manager, latest: { ...release, tag } }, status)).toBeNull()
  })

  it('已有活动任务时提示查看进度，避免重复启动更新', () => {
    const job = {
      id: 'job-1',
      phase: 'ready' as const,
      from: '0.3.0',
      to: 'v0.4.0',
      startedAt: '',
      endedAt: null,
      log: '',
      error: null,
    }
    expect(selectManagerUpdateNotice(manager, { ...status, job })).toMatchObject({
      kind: 'pending',
      version: 'v0.4.0',
      job,
    })
    expect(selectManagerUpdateNotice(manager, { ...status, job: { ...job, to: '0.2.0' } })).toBeNull()
  })
})
