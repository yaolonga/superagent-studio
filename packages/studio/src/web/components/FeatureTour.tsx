import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { projectHref } from '../app/navigation'
import { Icon } from './Icons'

export type TourMode = 'studio' | 'superagent'

export const TOUR_COMPLETED_KEYS: Record<TourMode, string> = {
  studio: 'studio-tour-completed-v1',
  superagent: 'superagent-tour-completed-v1',
}

export interface TourStep {
  id: string
  title: string
  description: string
  tip?: string
  /** 单个 CSS 选择器或选择器数组；匹配到的所有可见元素会计算联合包围盒。 */
  selector?: string | readonly string[]
  /** 主选择器无可见元素时使用的回退选择器。 */
  fallbackSelector?: string
  /** 进入该步骤时可选跳转的 hash 路由。 */
  route?: string
  /** 进入步骤后可选执行的额外动作（例如切换页面标签）。 */
  onEnter?: () => void
}

export const STUDIO_TOUR_STEPS: readonly TourStep[] = [
  {
    id: 'welcome',
    title: '欢迎使用 SuperAgent Studio',
    description:
      '这里是你管理多个 SuperAgent 项目、执行器、模型提供商、插件与渠道凭据的统一本地工作台。接下来用 1 分钟带你熟悉核心布局与管理入口。',
    tip: '你也可以随时切换上方「SuperAgent 引导」了解单个项目内的工作流；引导结束后会自动回到进入前的页面。',
  },
  {
    id: 'rail',
    title: '固定四大全局分区',
    selector: '[data-tour="section-rail"] > a',
    route: '#/g/overview',
    description:
      '最左侧图标轨始终保持固定，包含「工作台」「项目」「资源」「管理」四个分区，在全局配置和单个项目之间切换也不会迷失位置。',
  },
  {
    id: 'workspace',
    title: '工作台：总览与待办',
    selector: '[data-tour="rail-workspace"]',
    route: '#/g/overview',
    description:
      '「总览」汇总全部项目的在线状态与近期动态；「全部待办」集中展示需要处理的工单、来源异常和待重启变更，方便每天第一时间巡检。',
  },
  {
    id: 'projects',
    title: '项目：列表与项目工作台',
    selector: '[data-tour="project-scope"]',
    fallbackSelector: '[data-tour="rail-projects"]',
    route: '#/g/projects',
    description:
      '在「全部项目」中新建、启停或监控所有项目。点击任意项目进入项目工作台后，可通过顶部「当前项目 / 全部项目」切换器快速往返。',
  },
  {
    id: 'resources',
    title: '资源：全局共享与复用',
    selector: '[data-tour="rail-resources"]',
    route: '#/g/models',
    description:
      '集中维护执行器（本机智能体 / 远程执行器 Hub）、模型提供商、DSH 插件、技能、MCP 服务与工作流模板。一次配置，多个项目按需同步复用。',
  },
  {
    id: 'identity',
    title: '身份与渠道凭据',
    selector: '[data-tour="rail-management"]',
    route: '#/g/identity',
    description:
      '在「管理 → 身份与渠道」中配置 GitHub / Gitea 代码库机器人身份，以及飞书、钉钉等消息来源应用凭据，创建或配置项目时可直接选用。',
  },
  {
    id: 'server-security',
    title: '服务器配置与访问密钥',
    selector: '#server-tab-token',
    fallbackSelector: '[data-tour="rail-management"]',
    route: '#/g/server-settings',
    description:
      '在「服务器配置」可调整 Studio 监听地址与端口、WSL 端口转发以及管理台登录访问密钥。首次启动默认自动生成随机密钥，你可在「访问密钥」标签页查看、复制、改为自定义密钥或重新生成。',
    onEnter: () => {
      window.setTimeout(() => {
        const tab = document.getElementById('server-tab-token')
        if (tab instanceof HTMLButtonElement && tab.getAttribute('aria-selected') !== 'true') {
          tab.click()
        }
      }, 160)
    },
  },
  {
    id: 'header-tools',
    title: '顶栏快捷工具与帮助',
    selector: ['[data-tour="guide-button"]', '[data-tour="help-button"]', '[data-tour="refresh-button"]'],
    description:
      '右上角集成了「引导」「帮助」（包含远程 OAuth 登录与飞书排查等常见问题）、主题切换和状态刷新；检测到新版本时，这里还会弹出更新提醒。',
    tip: '想了解单个项目里怎么接入来源、派单和排查任务？可点上方「SuperAgent 引导」。',
  },
]

export function buildSuperAgentTourSteps(projectName?: string): readonly TourStep[] {
  const href = (page: string) => (projectName ? projectHref(projectName, page) : undefined)
  return [
    {
      id: 'sa-welcome',
      title: 'SuperAgent 使用流程',
      description:
        '每个项目都是一个独立的 SuperAgent 运行实例，核心闭环为：消息来源接收事件 → 触发与线程聚合 → 主会话研判 / 评估 → 工单与路由派单 → 工作区执行 → 交付与巡检。',
      tip: projectName
        ? '接下来会沿着左侧项目菜单带你快速了解每个环节。'
        : '当前还没有可用项目，先新建一个项目后即可配合左侧菜单体验完整高亮引导。',
    },
    {
      id: 'sa-overview',
      title: '项目概览：全局流转与快捷入口',
      selector: '[data-tour="proj-overview"]',
      route: href('overview'),
      description:
        '一屏查看来源连接、主会话研判、工单与执行器的实时流转图以及待处理提醒；顶部快捷栏可直达主会话、工作区、派单与路由、运行诊断和项目配置。',
    },
    {
      id: 'sa-session',
      title: '主会话：理解需求与协作干预',
      selector: '[data-tour="proj-session"]',
      route: href('session'),
      description:
        '主会话是 SuperAgent 的决策中枢，负责阅读消息上下文、调用工具评估并派发工单。你也可以直接在这里对话、补充说明或手动下达任务。',
    },
    {
      id: 'sa-workspaces',
      title: '工作区：实时任务与执行记录',
      selector: '[data-tour="proj-workspaces"]',
      route: href('workspaces'),
      description:
        '集中查看各执行器正在或曾经运行的任务工作区与完整执行记录。有任务正在执行时，菜单右侧会直接显示绿色数字角标，无需点进去就能掌握进度。',
    },
    {
      id: 'sa-panel',
      title: 'DSH运行面板',
      selector: '[data-tour="proj-panel"]',
      route: href('panel'),
      description:
        '内嵌完整的 DeepSeek Harness 面板，方便查看原始会话或做账号登录。顶栏提供「代理 / 直连」切换：远程访问保持反代，本机调试或首次 OAuth 登录可切直连。',
    },
    {
      id: 'sa-watch',
      title: '监控、运行诊断与日志',
      selector: ['[data-tour="proj-operations"]', '[data-tour="proj-health"]', '[data-tour="proj-logs"]'],
      route: href('health'),
      description:
        '「编排概况」看整体状态；「运行诊断」动态展示全部来源健康、运行中工单与守护巡检结果；启动变慢或服务异常时，打开「运行日志」查看完整启停过程。',
    },
    {
      id: 'sa-work',
      title: '来源状态、触发、评估与工单',
      selector: [
        '[data-tour="proj-sources"]',
        '[data-tour="proj-threads"]',
        '[data-tour="proj-evaluations"]',
        '[data-tour="proj-tickets"]',
      ],
      route: href('tickets'),
      description:
        '「来源状态」确认轮询/长连接是否就绪；「触发与线程」查看收到的消息和会话线程；「评估记录」留存接单或忽略依据；「工单列表」跟踪每项任务的阶段与交付结果。',
    },
    {
      id: 'sa-source-eval',
      title: '运行时设置：来源与评估规则',
      selector: ['[data-tour="proj-source-settings"]', '[data-tour="proj-eval-settings"]'],
      route: href('source-settings'),
      description:
        '先在「来源设置」启用并配置仓库与群聊监听范围；再到「接单与评估」决定哪些请求直接转工单、哪些交给主会话研判评估。',
    },
    {
      id: 'sa-execution',
      title: '运行时设置：执行路由与环境',
      selector: [
        '[data-tour="proj-execution-settings"]',
        '[data-tour="proj-prompt-settings"]',
        '[data-tour="proj-environment-settings"]',
      ],
      route: href('execution-settings'),
      description:
        '在「执行设置」挑选默认执行器（内置 DSH / 本机 / 远程节点），并配置 AI 智能匹配或固定派单条件；如需定制行为与工具，可在「提示词」「技能与环境」调整。',
    },
    {
      id: 'sa-config',
      title: 'Studio 档案：项目配置',
      selector: '[data-tour="proj-config"]',
      route: href('config'),
      description:
        '管理 Studio 侧的项目别名、代码库、消息来源接入、默认模型覆盖、公共插件同步及发布流程。保存变更后如出现待重启提示，请确认任务空闲后重启该项目生效。',
      tip: '现在可以返回项目开始使用；随时点击右上角「引导」重新查看。',
    },
  ]
}

interface Box {
  top: number
  left: number
  width: number
  height: number
}

interface CardPosition {
  top: number
  left: number
  centered: boolean
}

const VIEWPORT_MARGIN = 16
const SPOTLIGHT_PAD = 4
const CARD_GAP = 14
const CARD_WIDTH = 368

function isVisible(element: Element): boolean {
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  const style = window.getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
}

function collectVisible(selector?: string | readonly string[]): Element[] {
  if (!selector) return []
  const list = typeof selector === 'string' ? [selector] : selector
  const matched: Element[] = []
  for (const item of list) {
    for (const node of document.querySelectorAll(item)) {
      if (isVisible(node)) matched.push(node)
    }
  }
  return matched
}

function scrollTargetIntoView(step: TourStep): void {
  const nodes = collectVisible(step.selector)
  const target = nodes[0] ?? collectVisible(step.fallbackSelector)[0]
  if (target instanceof HTMLElement) {
    target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }
}

function measureTarget(step: TourStep): Box | null {
  let nodes = collectVisible(step.selector)
  if (!nodes.length && step.fallbackSelector) {
    nodes = collectVisible(step.fallbackSelector)
  }
  if (!nodes.length) return null

  let top = Number.POSITIVE_INFINITY
  let left = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY

  for (const node of nodes) {
    const rect = node.getBoundingClientRect()
    top = Math.min(top, rect.top)
    left = Math.min(left, rect.left)
    right = Math.max(right, rect.right)
    bottom = Math.max(bottom, rect.bottom)
  }

  if (!Number.isFinite(top)) return null
  const clampedTop = Math.max(0, top - SPOTLIGHT_PAD)
  const clampedLeft = Math.max(0, left - SPOTLIGHT_PAD)
  const clampedRight = Math.min(window.innerWidth, right + SPOTLIGHT_PAD)
  const clampedBottom = Math.min(window.innerHeight, bottom + SPOTLIGHT_PAD)
  return {
    top: clampedTop,
    left: clampedLeft,
    width: Math.max(0, clampedRight - clampedLeft),
    height: Math.max(0, clampedBottom - clampedTop),
  }
}

function computeCardPosition(target: Box | null, cardHeight: number): CardPosition {
  if (!target) {
    return { top: 0, left: 0, centered: true }
  }
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(CARD_WIDTH, vw - VIEWPORT_MARGIN * 2)
  const height = Math.max(cardHeight, 190)
  const clampX = (x: number) => Math.max(VIEWPORT_MARGIN, Math.min(vw - width - VIEWPORT_MARGIN, x))
  const clampY = (y: number) => Math.max(VIEWPORT_MARGIN, Math.min(vh - height - VIEWPORT_MARGIN, y))

  const spaceRight = vw - (target.left + target.width)
  const spaceBottom = vh - (target.top + target.height)
  const spaceTop = target.top
  const spaceLeft = target.left
  const isLeftRailTarget = target.left + target.width <= Math.min(300, vw * 0.34)

  if (isLeftRailTarget && spaceRight >= width + CARD_GAP + VIEWPORT_MARGIN) {
    return {
      top: clampY(target.top),
      left: target.left + target.width + CARD_GAP,
      centered: false,
    }
  }
  if (spaceBottom >= height + CARD_GAP + VIEWPORT_MARGIN) {
    return {
      top: target.top + target.height + CARD_GAP,
      left: clampX(target.left),
      centered: false,
    }
  }
  if (spaceRight >= width + CARD_GAP + VIEWPORT_MARGIN) {
    return {
      top: clampY(target.top),
      left: target.left + target.width + CARD_GAP,
      centered: false,
    }
  }
  if (spaceTop >= height + CARD_GAP + VIEWPORT_MARGIN) {
    return {
      top: target.top - height - CARD_GAP,
      left: clampX(target.left),
      centered: false,
    }
  }
  if (spaceLeft >= width + CARD_GAP + VIEWPORT_MARGIN) {
    return {
      top: clampY(target.top),
      left: target.left - width - CARD_GAP,
      centered: false,
    }
  }
  return { top: 0, left: 0, centered: true }
}

interface FeatureTourProps {
  open: boolean
  defaultMode?: TourMode
  projectName?: string
  onNavigate(hash: string): void
  onFinish(completed: boolean, mode: TourMode): void
}

export function FeatureTour({
  open,
  defaultMode = 'studio',
  projectName,
  onNavigate,
  onFinish,
}: FeatureTourProps) {
  const [mode, setMode] = useState<TourMode>(defaultMode)
  const [index, setIndex] = useState(0)
  const [target, setTarget] = useState<Box | null>(null)
  const [cardPos, setCardPos] = useState<CardPosition>({ top: 0, left: 0, centered: true })
  const cardRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const onNavigateRef = useRef(onNavigate)
  onNavigateRef.current = onNavigate

  const steps = useMemo(
    () => (mode === 'superagent' ? buildSuperAgentTourSteps(projectName) : STUDIO_TOUR_STEPS),
    [mode, projectName],
  )
  const step = steps[index] ?? steps[0]!
  const isFirst = index === 0
  const isLast = index >= steps.length - 1

  useEffect(() => {
    if (!open) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setMode(defaultMode)
    setIndex(0)
    return () => {
      previousFocusRef.current?.focus()
    }
  }, [open, defaultMode])

  const switchMode = useCallback((nextMode: TourMode) => {
    setMode(nextMode)
    setIndex(0)
  }, [])

  const syncPosition = useCallback(() => {
    if (!open) return
    const nextBox = measureTarget(step)
    setTarget(nextBox)
    const measuredHeight = cardRef.current?.getBoundingClientRect().height ?? 230
    setCardPos(computeCardPosition(nextBox, measuredHeight))
  }, [open, step])

  useEffect(() => {
    if (!open) return
    if (step.route) onNavigateRef.current(step.route)
    step.onEnter?.()

    const scrollTimer = window.setTimeout(() => scrollTargetIntoView(step), 60)
    const timers = [0, 90, 220, 420, 720].map((delay) => window.setTimeout(syncPosition, delay))
    const onViewportChange = () => syncPosition()
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
    return () => {
      clearTimeout(scrollTimer)
      for (const id of timers) clearTimeout(id)
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
    }
  }, [open, step, syncPosition])

  useLayoutEffect(() => {
    if (!open) return
    syncPosition()
    cardRef.current?.focus({ preventScroll: true })
  }, [open, mode, index, syncPosition])

  const closeTour = useCallback(
    (completed: boolean) => {
      if (completed) {
        try {
          localStorage.setItem(TOUR_COMPLETED_KEYS[mode], '1')
        } catch {
          /* ignore storage errors */
        }
      }
      onFinish(completed, mode)
    },
    [mode, onFinish],
  )

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeTour(false)
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        if (isLast) closeTour(true)
        else setIndex((prev) => Math.min(steps.length - 1, prev + 1))
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        setIndex((prev) => Math.max(0, prev - 1))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, isLast, steps.length, closeTour])

  if (!open) return null

  const progressPct = Math.round(((index + 1) / steps.length) * 100)
  const modeLabel = mode === 'superagent' ? 'SuperAgent 引导' : 'Studio 导览'

  return createPortal(
    <div className="studio-tour-root" role="dialog" aria-modal="true" aria-labelledby="studio-tour-title">
      <div
        className={`studio-tour-backdrop${target ? ' has-spot' : ''}`}
        onClick={() => closeTour(false)}
        aria-hidden="true"
      />
      {target ? (
        <div
          className="studio-tour-spotlight"
          style={{
            top: target.top,
            left: target.left,
            width: target.width,
            height: target.height,
          }}
          aria-hidden="true"
        />
      ) : null}

      <div
        ref={cardRef}
        tabIndex={-1}
        className={`studio-tour-card${cardPos.centered ? ' is-centered' : ''}`}
        style={cardPos.centered ? undefined : { top: cardPos.top, left: cardPos.left }}
      >
        <div className="studio-tour-head">
          <span className="studio-tour-step">
            {modeLabel} · {index + 1} / {steps.length}
          </span>
          <button
            type="button"
            className="studio-icon-action"
            title="退出引导"
            aria-label="退出引导"
            onClick={() => closeTour(false)}
          >
            <Icon name="close" size={15} />
          </button>
        </div>

        <div className="studio-segments studio-tour-modes" role="tablist" aria-label="切换引导内容">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'studio'}
            aria-pressed={mode === 'studio'}
            onClick={() => switchMode('studio')}
          >
            Studio 导览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'superagent'}
            aria-pressed={mode === 'superagent'}
            onClick={() => switchMode('superagent')}
          >
            SuperAgent 引导
          </button>
        </div>

        <div className="studio-tour-progress" aria-hidden="true">
          <span style={{ width: `${progressPct}%` }} />
        </div>

        <h2 id="studio-tour-title">{step.title}</h2>
        <p className="studio-tour-desc">{step.description}</p>
        {step.tip ? <p className="studio-tour-tip">{step.tip}</p> : null}

        <div className="studio-tour-foot">
          <button type="button" className="studio-tour-skip" onClick={() => closeTour(false)}>
            跳过
          </button>
          <div className="studio-tour-actions">
            {!isFirst ? (
              <button type="button" className="sm" onClick={() => setIndex((prev) => Math.max(0, prev - 1))}>
                上一步
              </button>
            ) : null}
            <button
              type="button"
              className="sm primary"
              onClick={() => {
                if (isLast) closeTour(true)
                else setIndex((prev) => Math.min(steps.length - 1, prev + 1))
              }}
            >
              {isLast ? '完成' : '下一步'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
