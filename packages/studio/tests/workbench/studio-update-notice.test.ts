import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { useStudioNotice as UseStudioNotice } from '@web/components/studio-updates/use-studio-notice'

const mockUseStudioNotice = vi.fn<typeof UseStudioNotice>()

vi.mock('@web/components/studio-updates/use-studio-notice', () => ({
  useStudioNotice: () => mockUseStudioNotice(),
}))

import { StudioUpdateNotice } from '@web/components/studio-updates/StudioUpdateNotice'

describe('StudioUpdateNotice', () => {
  beforeEach(() => {
    mockUseStudioNotice.mockReset()
  })

  it('无可用更新时不渲染顶栏按钮', () => {
    mockUseStudioNotice.mockReturnValue({ studio: null, status: null, notice: null })
    expect(renderToStaticMarkup(createElement(StudioUpdateNotice, { suspended: false, onOpen: vi.fn() }))).toBe('')
  })

  it('处于 suspended 状态时隐藏更新按钮', () => {
    mockUseStudioNotice.mockReturnValue({
      studio: null,
      status: null,
      notice: {
        kind: 'release',
        currentVersion: '0.4.0',
        version: 'v0.5.0',
        release: {
          tag: 'v0.5.0',
          name: 'v0.5.0',
          url: 'https://github.com/example/repo/releases/tag/v0.5.0',
          body: '',
          publishedAt: '2026-12-24T00:00:00Z',
          prerelease: false,
        },
      },
    })
    expect(renderToStaticMarkup(createElement(StudioUpdateNotice, { suspended: true, onOpen: vi.fn() }))).toBe('')
  })

  it('有新版本时展示更新胶囊与版本号', () => {
    mockUseStudioNotice.mockReturnValue({
      studio: null,
      status: null,
      notice: {
        kind: 'release',
        currentVersion: '0.4.0',
        version: 'v0.5.0',
        release: {
          tag: 'v0.5.0',
          name: 'v0.5.0',
          url: 'https://github.com/example/repo/releases/tag/v0.5.0',
          body: '',
          publishedAt: '2026-12-24T00:00:00Z',
          prerelease: false,
        },
      },
    })
    const html = renderToStaticMarkup(createElement(StudioUpdateNotice, { suspended: false, onOpen: vi.fn() }))
    expect(html).toContain('studio-header-update has-update')
    expect(html).toContain('更新')
    expect(html).toContain('v0.5.0')
    expect(html).toContain('前往更新')
  })

  it('有待完成更新任务时展示应用更新胶囊', () => {
    mockUseStudioNotice.mockReturnValue({
      studio: null,
      status: null,
      notice: {
        kind: 'pending',
        currentVersion: '0.4.0',
        version: 'v0.5.0',
        job: {
          id: 'job-1',
          from: '0.4.0',
          to: '0.5.0',
          phase: 'ready',
          startedAt: '2026-12-24T00:00:00Z',
          endedAt: null,
          log: '',
          error: null,
        },
      },
    })
    const html = renderToStaticMarkup(createElement(StudioUpdateNotice, { suspended: false, onOpen: vi.fn() }))
    expect(html).toContain('studio-header-update has-update pending')
    expect(html).toContain('应用更新')
    expect(html).toContain('v0.5.0')
    expect(html).toContain('查看更新进度')
  })

  it('更新后存在待恢复项目时展示恢复项目胶囊', () => {
    mockUseStudioNotice.mockReturnValue({
      studio: null,
      status: null,
      notice: {
        kind: 'restore-needed',
        currentVersion: '0.5.0',
        version: 'v0.5.0',
        job: {
          id: 'job-2',
          from: '0.4.0',
          to: '0.5.0',
          phase: 'done',
          startedAt: '2026-12-24T00:00:00Z',
          endedAt: '2026-12-24T00:01:00Z',
          log: '',
          error: null,
          restoreProfiles: ['alpha', 'beta'],
          restoreState: 'partial',
          restoreFailures: [{ name: 'alpha', error: 'port in use' }],
        },
      },
    })
    const html = renderToStaticMarkup(createElement(StudioUpdateNotice, { suspended: false, onOpen: vi.fn() }))
    expect(html).toContain('studio-header-update has-update pending')
    expect(html).toContain('恢复项目 1')
  })
})
