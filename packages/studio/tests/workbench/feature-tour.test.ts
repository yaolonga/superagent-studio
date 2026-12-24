import { describe, expect, it } from 'vitest'
import { parseHash } from '../../src/web/app/navigation'
import { STUDIO_TOUR_STEPS, buildSuperAgentTourSteps } from '../../src/web/components/FeatureTour'

describe('Studio 双场景功能引导步骤', () => {
  it('Studio 导览步骤 ID 唯一、标题与说明完整，路由可解析', () => {
    const ids = new Set<string>()
    expect(STUDIO_TOUR_STEPS.length).toBeGreaterThanOrEqual(5)
    for (const step of STUDIO_TOUR_STEPS) {
      expect(step.id.trim().length).toBeGreaterThan(0)
      expect(ids.has(step.id)).toBe(false)
      ids.add(step.id)
      expect(step.title.trim().length).toBeGreaterThan(0)
      expect(step.description.trim().length).toBeGreaterThan(0)
      if (step.route) {
        expect(step.route.startsWith('#/g/')).toBe(true)
        const parsed = parseHash(step.route)
        expect(parsed.kind).toBe('g')
        expect(step.route).toBe(`#/g/${parsed.page}`)
      }
    }
    expect(STUDIO_TOUR_STEPS.some((step) => step.route === '#/g/server-settings')).toBe(true)
  })

  it('SuperAgent 使用引导在有项目时生成合法的项目路由，且步骤 ID 唯一', () => {
    const steps = buildSuperAgentTourSteps('demo-project')
    const ids = new Set<string>()
    expect(steps.length).toBe(10)
    for (const step of steps) {
      expect(step.id.trim().length).toBeGreaterThan(0)
      expect(ids.has(step.id)).toBe(false)
      ids.add(step.id)
      expect(step.title.trim().length).toBeGreaterThan(0)
      expect(step.description.trim().length).toBeGreaterThan(0)
      if (step.route) {
        const parsed = parseHash(step.route)
        expect(parsed.kind).toBe('p')
        if (parsed.kind === 'p') {
          expect(parsed.name).toBe('demo-project')
        }
      }
    }
    expect(steps.some((step) => step.route === '#/p/demo-project/workspaces')).toBe(true)
    expect(steps.some((step) => step.route === '#/p/demo-project/execution-settings')).toBe(true)
  })

  it('SuperAgent 使用引导在无项目时不生成失效跳转路由', () => {
    const steps = buildSuperAgentTourSteps(undefined)
    expect(steps.every((step) => step.route === undefined)).toBe(true)
    expect(steps[0]?.tip).toContain('新建一个项目')
  })
})
