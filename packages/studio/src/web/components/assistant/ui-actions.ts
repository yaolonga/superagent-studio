import { ASSISTANT_NEW_PROJECT_DRAFT_KEY, type AssistantUiAction } from '@shared/assistant'
import { projectHref } from '../../app/navigation'
import type { TourMode } from '../FeatureTour'

export interface UiActionContext {
  navigate(hash: string): void
  startTour(mode: TourMode): void
  onToast(message: string, err?: boolean): void
}

let activeFlashTimer: number | null = null
let activeFlashRoot: HTMLDivElement | null = null

function clearFlash(): void {
  if (activeFlashTimer) {
    clearTimeout(activeFlashTimer)
    activeFlashTimer = null
  }
  activeFlashRoot?.remove()
  activeFlashRoot = null
}

function showHighlightFlash(selector: string, label?: string, description?: string): boolean {
  clearFlash()
  const element = document.querySelector(selector)
  if (!(element instanceof HTMLElement)) return false
  element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false

  const pad = 4
  const top = Math.max(0, rect.top - pad)
  const left = Math.max(0, rect.left - pad)
  const right = Math.min(window.innerWidth, rect.right + pad)
  const bottom = Math.min(window.innerHeight, rect.bottom + pad)

  const root = document.createElement('div')
  root.className = 'studio-ui-flash-root'
  root.setAttribute('aria-hidden', 'true')

  const ring = document.createElement('div')
  ring.className = 'studio-ui-flash-ring'
  ring.style.top = `${top}px`
  ring.style.left = `${left}px`
  ring.style.width = `${Math.max(0, right - left)}px`
  ring.style.height = `${Math.max(0, bottom - top)}px`
  root.appendChild(ring)

  if (label || description) {
    const tip = document.createElement('div')
    tip.className = 'studio-ui-flash-tip'
    const tipTop = bottom + 10 + 70 < window.innerHeight ? bottom + 10 : Math.max(12, top - 64)
    const tipLeft = Math.max(12, Math.min(window.innerWidth - 280, left))
    tip.style.top = `${tipTop}px`
    tip.style.left = `${tipLeft}px`
    if (label) {
      const strong = document.createElement('strong')
      strong.textContent = label
      tip.appendChild(strong)
    }
    if (description) {
      const span = document.createElement('span')
      span.textContent = description
      tip.appendChild(span)
    }
    root.appendChild(tip)
  }

  document.body.appendChild(root)
  activeFlashRoot = root
  const dismiss = () => {
    clearFlash()
    window.removeEventListener('pointerdown', dismiss, true)
  }
  window.addEventListener('pointerdown', dismiss, true)
  activeFlashTimer = window.setTimeout(() => {
    clearFlash()
    window.removeEventListener('pointerdown', dismiss, true)
  }, 4500)
  return true
}

export function executeAssistantUiAction(action: AssistantUiAction, ctx: UiActionContext): void {
  switch (action.type) {
    case 'navigate':
      ctx.navigate(action.route)
      return
    case 'switch_tab':
      if (action.target === 'server-settings') {
        ctx.navigate('#/g/server-settings')
        window.setTimeout(() => {
          const btn = document.getElementById(`server-tab-${action.tab}`)
          if (btn instanceof HTMLButtonElement) btn.click()
        }, 200)
        return
      }
      if (action.projectName) {
        ctx.navigate(projectHref(action.projectName, 'config', action.tab === 'basic' ? undefined : action.tab))
      }
      return
    case 'highlight':
      window.setTimeout(() => {
        if (!showHighlightFlash(action.selector, action.label, action.description)) {
          ctx.onToast('当前页面未找到需要高亮的目标区域，可先跳转到对应页面后再试。')
        }
      }, 180)
      return
    case 'start_tour':
      ctx.startTour(action.mode)
      return
    case 'prefill_new_project':
      try {
        sessionStorage.setItem(ASSISTANT_NEW_PROJECT_DRAFT_KEY, JSON.stringify(action.draft))
      } catch {
        /* ignore storage error */
      }
      ctx.navigate('#/g/new')
      ctx.onToast('已预填新建项目草稿，请核对后手动提交创建')
      return
  }
}

export function describeUiAction(action: AssistantUiAction): string {
  switch (action.type) {
    case 'navigate':
      return `已跳转 ${action.label || action.route}`
    case 'switch_tab':
      return `已切换至 ${action.target === 'server-settings' ? '服务器配置' : '项目配置'} · ${action.tab}`
    case 'highlight':
      return `已高亮 ${action.label || action.selector}`
    case 'start_tour':
      return `已启动 ${action.mode === 'superagent' ? 'SuperAgent 引导' : 'Studio 导览'}`
    case 'prefill_new_project':
      return `已预填新建项目草稿${action.draft.repo ? `（${action.draft.repo}）` : ''}`
  }
}
