import type { ProfileSummary } from '@shared/types'
import type { Activity, TodoItem } from '../../app/activity'
import { projectHref } from '../../app/navigation'
import { Icon } from '../../components/Icons'
import { profileLabel } from '../../components/Sidebar'
import { SourceIcon } from '../../components/SourceIcon'
import { projectStatus } from '../OverviewPage'
import {
  type FlowTicketItem,
  type GlobalFlowSnapshot,
  type ProjectMonitorSnapshot,
  formatClock,
  formatRelativeTime,
} from './flowMapData'

export type FlowSelection =
  | { kind: 'ingress-im' }
  | { kind: 'ingress-sources' }
  | { kind: 'direct-source'; sourceId: string }
  | { kind: 'ingress-assistant' }
  | { kind: 'ingress-dispatches' }
  | { kind: 'core' }
  | { kind: 'outbox' }
  | { kind: 'project'; projectId: string }
  | { kind: 'stage'; stage: 'evaluating' | 'queued' | 'working' | 'person' | 'done' }
  | { kind: 'egress-push' }
  | { kind: 'guard-watchdog' }
  | { kind: 'guard-todos' }

const STAGE_META: Record<'evaluating' | 'queued' | 'working' | 'person' | 'done', { title: string; subtitle: string }> = {
  evaluating: { title: '评估中', subtitle: '各项目正在判定是否接单' },
  queued: { title: '排队中', subtitle: '已接单，等待执行槽位' },
  working: { title: '执行中', subtitle: 'Worker 正在运行任务' },
  person: { title: '待人工', subtitle: '待答复 / 待审查 / 阻塞 / 失败' },
  done: { title: '24h 接单', subtitle: '跨项目吞吐与近期完成概况' },
}

const DIRECT_SOURCE_LABEL: Record<string, string> = {
  feishu: '项目飞书',
  dingtalk: '项目钉钉',
  github: 'GitHub',
  gitea: 'Gitea',
}

const DISPATCH_STATUS_LABEL: Record<string, { label: string; tone: 'ok' | 'brand' | 'warn' | 'err' | 'muted' }> = {
  queued: { label: '排队投递', tone: 'brand' },
  ticket_linked: { label: '已关联工单', tone: 'brand' },
  delivered: { label: '已交付', tone: 'ok' },
  filtered: { label: '已过滤', tone: 'muted' },
  failed: { label: '投递失败', tone: 'err' },
  gone: { label: '会话已失', tone: 'warn' },
}

const NOTIFICATION_STATUS_LABEL: Record<string, { label: string; tone: 'ok' | 'brand' | 'warn' | 'err' }> = {
  pending: { label: '待发送', tone: 'brand' },
  sending: { label: '发送中', tone: 'brand' },
  sent: { label: '已送达', tone: 'ok' },
  retrying: { label: '重试中', tone: 'warn' },
  failed: { label: '已失败', tone: 'err' },
}

const ACTION_LABEL: Record<string, string> = {
  answer: '待答复',
  review: '待审查',
  blocked: '已阻塞',
  failed: '执行失败',
  delivery: '交付异常',
  queued: '排队中',
  running: '执行中',
}

const EVAL_MODE_LABEL: Record<string, string> = {
  off: '关闭',
  observe: '观察',
  auto: '自动',
}

const EVENT_LABEL: Record<string, string> = {
  received: '收到消息',
  evaluating: '开始评估',
  direct: '订阅直通',
  routed: '完成路由',
  dispatch: '派发工单',
  input: '收到输入',
  assistant: '智能体响应',
  tool: '使用工具',
  turn: '执行轮次',
  result: '提交结果',
  artifact: '交付产物',
  approval: '请求授权',
  review: '审查工单',
  waiting: '等待输入',
  reply: '回复消息',
  warning: '执行告警',
  ended: '执行结束',
}

const STATE_LABEL: Record<string, string> = {
  ready: '已就绪',
  running: '运行中',
  starting: '启动中',
  connecting: '连接中',
  idle: '空闲',
  stopping: '停止中',
  stopped: '已停止',
  down: '已停止',
  paused: '已暂停',
  disabled: '未启用',
  off: '未启用',
  unconfigured: '未配置',
  degraded: '已降级',
  error: '异常',
  missing: '缺失',
  unknown: '未知',
}

function stateLabel(state?: string): string {
  if (!state) return '未知'
  return STATE_LABEL[state] ?? state
}

function sourceTone(state: string): 'ok' | 'warn' | 'err' | 'muted' {
  if (state === 'ready') return 'ok'
  if (state === 'error' || state === 'missing') return 'err'
  if (state === 'off') return 'muted'
  return 'warn'
}

export interface FlowMapInspectorProps {
  selection: FlowSelection
  profiles: ProfileSummary[]
  activity: Activity
  snapshot: GlobalFlowSnapshot
  projectMonitor: ProjectMonitorSnapshot | null
  projectMonitorLoading: boolean
  todos: TodoItem[]
  stageTickets: Record<'queued' | 'working' | 'person', FlowTicketItem[]>
  retryingId: string | null
  onClose(): void
  onNavigate(hash: string): void
  onOpenAssistant(conversationId?: string): void
  onRetryNotification(id: string): void
}

export function FlowMapInspector({
  selection,
  profiles,
  activity,
  snapshot,
  projectMonitor,
  projectMonitorLoading,
  todos,
  stageTickets,
  retryingId,
  onClose,
  onNavigate,
  onOpenAssistant,
  onRetryNotification,
}: FlowMapInspectorProps) {
  let title = '节点详情'
  let subtitle = ''

  if (selection.kind === 'project') {
    const profile = profiles.find((p) => p.name === selection.projectId)
    title = profile ? profileLabel(profile) : selection.projectId
    subtitle = profile ? `${profile.name}${profile.port ? ` · :${profile.port}` : ''} · ${projectStatus(profile)}` : selection.projectId
  } else if (selection.kind === 'ingress-im') {
    title = '飞书机器人（全局）'
    subtitle = '专供全局助手使用，与项目直连来源独立'
  } else if (selection.kind === 'ingress-sources') {
    title = '跨项目来源矩阵'
    subtitle = '所有项目的外部与 Studio 来源状态'
  } else if (selection.kind === 'direct-source') {
    title = DIRECT_SOURCE_LABEL[selection.sourceId] ?? selection.sourceId
    subtitle = '项目直连外部来源（不经过 Studio 总控中枢）'
  } else if (selection.kind === 'ingress-assistant') {
    title = '全局助手'
    subtitle = '跨项目会话与待确认审批'
  } else if (selection.kind === 'ingress-dispatches') {
    title = '跨项目交接'
    subtitle = `共 ${snapshot.dispatches.length} 条交接记录`
  } else if (selection.kind === 'core') {
    title = 'Studio 总控中枢'
    subtitle = '全局调度与快捷导航'
  } else if (selection.kind === 'outbox') {
    title = '回推通知 Outbox'
    subtitle = `共 ${snapshot.notifications.length} 条投递记录`
  } else if (selection.kind === 'stage') {
    title = STAGE_META[selection.stage].title
    subtitle = STAGE_META[selection.stage].subtitle
  } else if (selection.kind === 'egress-push') {
    title = 'IM 与助手回推'
    subtitle = '已送达与近期回推事件'
  } else if (selection.kind === 'guard-watchdog') {
    title = 'Watchdog 全局巡检'
    subtitle = '异常、诊断与提醒汇总'
  } else if (selection.kind === 'guard-todos') {
    title = '全局待办中心'
    subtitle = `${todos.length} 项待处理`
  }

  return (
    <aside className="fm-inspector" aria-label="流转节点检查器">
      <header className="fm-inspector-head">
        <div>
          <h3 title={title}>{title}</h3>
          <small title={subtitle}>{subtitle}</small>
        </div>
        <button type="button" className="studio-icon-action" aria-label="关闭检查器" onClick={onClose}>
          <Icon name="close" size={14} />
        </button>
      </header>
      <div className="fm-inspector-body">
        {selection.kind === 'project' && renderProject(selection.projectId)}
        {selection.kind === 'ingress-im' && renderIm()}
        {selection.kind === 'ingress-sources' && renderSources()}
        {selection.kind === 'direct-source' && renderDirectSource(selection.sourceId)}
        {selection.kind === 'ingress-assistant' && renderAssistant()}
        {selection.kind === 'ingress-dispatches' && renderDispatches()}
        {selection.kind === 'core' && renderCore()}
        {selection.kind === 'outbox' && renderOutbox()}
        {selection.kind === 'stage' && renderStage(selection.stage)}
        {selection.kind === 'egress-push' && renderEgress()}
        {selection.kind === 'guard-watchdog' && renderWatchdog()}
        {selection.kind === 'guard-todos' && renderTodos()}
      </div>
    </aside>
  )

  function renderProject(projectId: string) {
    const profile = profiles.find((p) => p.name === projectId)
    const snap = snapshot.projects[projectId]
    const act = activity.get(projectId)
    const mon = projectMonitor
    const arch = mon?.architecture
    const dispatches = snapshot.dispatches.filter((d) => d.projectId === projectId).slice(0, 6)
    return (
      <>
        <button
          type="button"
          className="fm-primary-jump"
          onClick={() => onNavigate(projectHref(projectId, 'monitor'))}
        >
          <Icon name="activity" size={14} />进入该项目完整交互流转图
        </button>

        <div className="fm-nav-row">
          <a className="fm-nav-btn" href={projectHref(projectId)}><Icon name="overview" size={12} />概览</a>
          <a className="fm-nav-btn" href={projectHref(projectId, 'tickets')}><Icon name="inbox" size={12} />工单</a>
          <a className="fm-nav-btn" href={projectHref(projectId, 'session')}><Icon name="messages" size={12} />主会话</a>
          <a className="fm-nav-btn" href={projectHref(projectId, 'logs')}><Icon name="logs" size={12} />日志</a>
          <a className="fm-nav-btn" href={projectHref(projectId, 'health')}><Icon name="doctor" size={12} />诊断</a>
        </div>

        {/* Live internal SuperAgent pipeline */}
        <div className="fm-block">
          <div className="fm-block-head">
            <h4>SuperAgent 内部流转</h4>
            <span>{mon ? `更新 ${formatClock(mon.capturedAt)}` : projectMonitorLoading ? '读取中…' : '离线'}</span>
          </div>
          {arch ? (
            <div className="fm-mini-pipe">
              <div className="fm-mini-pipe-step">
                <span><Icon name="radio" size={12} />来源接收 (24h)</span>
                <b>{mon?.sources?.reduce((sum, s) => sum + s.received24h, 0) ?? arch.threads.received24h}</b>
              </div>
              <div className="fm-mini-pipe-step">
                <span><Icon name="messages" size={12} />活跃线程 / 订阅</span>
                <b>{arch.threads.activeCount} / {arch.threads.subscribedCount}</b>
              </div>
              <div className="fm-mini-pipe-step">
                <span><Icon name="search" size={12} />评估 ({EVAL_MODE_LABEL[arch.eval.mode] ?? arch.eval.mode})</span>
                <b className={arch.eval.overdueCount > 0 ? 'is-warn' : ''}>
                  {arch.eval.judged24h} 判 · {arch.eval.accepted24h} 接
                </b>
              </div>
              <div className="fm-mini-pipe-step">
                <span><Icon name="play" size={12} />执行槽位 / 排队</span>
                <b className={mon && mon.capacity.active > 0 ? 'is-ok' : ''}>
                  {mon?.capacity.active ?? 0}/{mon?.capacity.max ?? '—'} · 排 {mon?.capacity.queued ?? 0}
                </b>
              </div>
              <div className="fm-mini-pipe-step">
                <span><Icon name="inbox" size={12} />交付 / 待审 / 待答</span>
                <b className={(arch.delivery.pendingReview + arch.delivery.pendingAnswer + arch.delivery.failingReplies) > 0 ? 'is-warn' : ''}>
                  {arch.delivery.pendingReview} / {arch.delivery.pendingAnswer} / 败 {arch.delivery.failingReplies}
                </b>
              </div>
              <div className="fm-mini-pipe-step">
                <span><Icon name="doctor" size={12} />Watchdog 巡检</span>
                <b className={(arch.watchdog?.activeCount ?? 0) > 0 ? 'is-err' : 'is-ok'}>
                  {!arch.watchdog?.enabled ? '已关闭' : (arch.watchdog.activeCount > 0 ? `${arch.watchdog.activeCount} 项异常` : '正常')}
                </b>
              </div>
            </div>
          ) : act ? (
            <dl className="fm-kv">
              <div><dt>收到消息 (24h)</dt><dd>{act.flow.received}</dd></div>
              <div><dt>触发 / 评估中</dt><dd>{act.flow.triggers} / {act.flow.evaluating}</dd></div>
              <div><dt>执行槽位</dt><dd>{act.executor.running} / {act.executor.maxWorkers}</dd></div>
              <div><dt>排队 / 待处理</dt><dd>{act.executor.queued} / {act.person.length}</dd></div>
            </dl>
          ) : profile ? (
            <div className="fm-empty">当前状态：{projectStatus(profile)}，暂无实时流转数据</div>
          ) : null}
        </div>

        {mon?.workers?.length ? (
          <div className="fm-block">
            <div className="fm-block-head"><h4>执行器 Worker</h4><span>{mon.workers.length}</span></div>
            <ul className="fm-list">
              {mon.workers.slice(0, 6).map((w) => (
                <li key={w.ticketId}>
                  <div className="fm-row-top">
                    <strong title={w.title}>{w.title}</strong>
                    <span className={`fm-row-tag tone-${w.state === 'running' ? 'ok' : w.state === 'starting' ? 'brand' : 'warn'}`}>{stateLabel(w.state)}</span>
                  </div>
                  <div className="fm-row-meta">
                    <span>{w.providerId}</span>
                    <span>{w.placement === 'embedded' ? '内置 DSH' : w.nodeName || w.placement}</span>
                  </div>
                  <div className="fm-nav-row">
                    <a className="fm-nav-btn" href={projectHref(projectId, 'tickets', w.ticketId)}>查看工单</a>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {mon?.events?.length ? (
          <div className="fm-block">
            <div className="fm-block-head"><h4>最近流转事件</h4><span>{mon.events.length}</span></div>
            <ul className="fm-list">
              {mon.events.slice(0, 6).map((ev) => (
                <li key={ev.id}>
                  <div className="fm-row-top">
                    <strong>{EVENT_LABEL[ev.kind] ?? ev.kind}{ev.tool ? ` · ${ev.tool}` : ''}</strong>
                    <span className="fm-row-tag">{formatClock(ev.at)}</span>
                  </div>
                  {ev.title ? <div className="fm-row-meta"><span>{ev.title}</span></div> : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="fm-block">
          <div className="fm-block-head"><h4>活跃工单</h4><span>{snap?.tickets.length ?? 0}</span></div>
          {snap?.tickets.length ? (
            <ul className="fm-list">
              {snap.tickets.slice(0, 8).map((ticket) => (
                <li key={ticket.id}>
                  <div className="fm-row-top">
                    <strong title={ticket.title}>{ticket.title}</strong>
                    <span className={`fm-row-tag tone-${ticket.stage === 'person' ? (ticket.action === 'failed' || ticket.action === 'blocked' ? 'err' : 'warn') : 'brand'}`}>
                      {ACTION_LABEL[ticket.action ?? ''] ?? stateLabel(ticket.stage)}
                    </span>
                  </div>
                  <div className="fm-row-meta">
                    <span>{formatRelativeTime(ticket.updatedAt)}</span>
                    {ticket.sources.map((s) => <span key={s}>{s}</span>)}
                  </div>
                  <div className="fm-nav-row">
                    <a className="fm-nav-btn" href={projectHref(projectId, 'tickets', ticket.id)}>打开工单</a>
                    {ticket.reply?.source === 'studio' && ticket.reply.conversationId ? (
                      <button type="button" className="fm-nav-btn" onClick={() => onOpenAssistant(ticket.reply?.conversationId)}>
                        去助手回答
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="fm-empty">当前没有未结工单</div>
          )}
        </div>

        {dispatches.length ? (
          <div className="fm-block">
            <div className="fm-block-head"><h4>最近助手交接</h4><span>{dispatches.length}</span></div>
            <ul className="fm-list">
              {dispatches.map((d) => {
                const meta = DISPATCH_STATUS_LABEL[d.status] ?? { label: d.status, tone: 'muted' as const }
                return (
                  <li key={d.dispatchId}>
                    <div className="fm-row-top">
                      <strong title={d.title}>{d.title}</strong>
                      <span className={`fm-row-tag tone-${meta.tone}`}>{meta.label}</span>
                    </div>
                    <div className="fm-row-meta">
                      <span>{formatRelativeTime(d.updatedAt)}</span>
                      {d.error ? <span style={{ color: 'var(--fm-err)' }}>{d.error}</span> : null}
                    </div>
                    <div className="fm-nav-row">
                      <button type="button" className="fm-nav-btn" onClick={() => onOpenAssistant(d.conversationId)}>打开原会话</button>
                      {d.ticketId ? <a className="fm-nav-btn" href={projectHref(d.projectId, 'tickets', d.ticketId)}>查看工单</a> : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}
      </>
    )
  }

  function renderDirectSource(sourceId: string) {
    const entries = profiles.flatMap((p) =>
      (snapshot.projects[p.name]?.sources ?? [])
        .filter((s) => s.id === sourceId || (sourceId === 'gitea' && s.id === 'github' && s.provider === 'gitea'))
        .map((src) => ({ project: p, src })),
    )
    return (
      <>
        <div className="fm-nav-row">
          <a className="fm-nav-btn" href="#/g/identity">身份与渠道</a>
          <a className="fm-nav-btn" href="#/g/projects">全部项目</a>
        </div>
        {entries.length ? (
          <ul className="fm-list">
            {entries.map(({ project, src }) => (
              <li key={`${project.name}:${src.id}`}>
                <div className="fm-row-top">
                  <strong>{profileLabel(project)}</strong>
                  <span className={`fm-row-tag tone-${sourceTone(src.state)}`}>{stateLabel(src.state)}</span>
                </div>
                {src.detail ? <div className="fm-row-meta"><span>{src.detail}</span></div> : null}
                <div className="fm-nav-row">
                  <a className="fm-nav-btn" href={projectHref(project.name, 'sources')}>来源状态</a>
                  <a className="fm-nav-btn" href={projectHref(project.name, 'monitor')}>项目流转</a>
                </div>
              </li>
            ))}
          </ul>
        ) : <div className="fm-empty">暂无项目绑定该外部来源</div>}
      </>
    )
  }

  function renderIm() {
    return (
      <>
        <div className="fm-nav-row">
          <a className="fm-nav-btn" href="#/g/server-settings">助手 IM 设置</a>
          <a className="fm-nav-btn" href="#/g/identity">身份与渠道</a>
        </div>
        {snapshot.imStatuses.length ? (
          <ul className="fm-list">
            {snapshot.imStatuses.map((status) => (
              <li key={status.kind}>
                <div className="fm-row-top">
                  <strong>{status.kind === 'feishu' ? '飞书长连接机器人（全局）' : status.kind}</strong>
                  <span className={`fm-row-tag tone-${status.state === 'ready' ? 'ok' : status.enabled ? 'warn' : 'muted'}`}>{stateLabel(status.state)}</span>
                </div>
                <div className="fm-row-meta">
                  <span>{status.detail}</span>
                  <span>绑定群 {status.boundChats}</span>
                </div>
              </li>
            ))}
          </ul>
        ) : <div className="fm-empty">尚未启用全局 IM 机器人</div>}
      </>
    )
  }

  function renderSources() {
    const entries = profiles.flatMap((p) =>
      (snapshot.projects[p.name]?.sources ?? []).map((src) => ({ project: p, src })),
    )
    return (
      <>
        <div className="fm-nav-row">
          <a className="fm-nav-btn" href="#/g/projects">全部项目</a>
          <a className="fm-nav-btn" href="#/g/identity">身份与渠道</a>
        </div>
        {entries.length ? (
          <ul className="fm-list">
            {entries.map(({ project, src }) => (
              <li key={`${project.name}:${src.id}`}>
                <div className="fm-row-top">
                  <strong>{profileLabel(project)} · {src.id}</strong>
                  <span className={`fm-row-tag tone-${sourceTone(src.state)}`}>{stateLabel(src.state)}</span>
                </div>
                {src.detail ? <div className="fm-row-meta"><span>{src.detail}</span></div> : null}
                <div className="fm-nav-row">
                  <a className="fm-nav-btn" href={projectHref(project.name, 'sources')}>查看来源状态</a>
                </div>
              </li>
            ))}
          </ul>
        ) : <div className="fm-empty">暂无在线项目的来源信息</div>}
      </>
    )
  }

  function renderAssistant() {
    return (
      <>
        <div className="fm-nav-row">
          <button type="button" className="fm-nav-btn" onClick={() => onOpenAssistant()}><Icon name="sparkles" size={12} />打开全局助手</button>
          <a className="fm-nav-btn" href="#/g/models">模型配置</a>
        </div>
        {snapshot.conversations.length ? (
          <ul className="fm-list">
            {snapshot.conversations.slice(0, 12).map((conv) => (
              <li key={conv.id}>
                <div className="fm-row-top">
                  <strong title={conv.title}>{conv.title || '未命名会话'}</strong>
                  {conv.pendingApprovals > 0 ? (
                    <span className="fm-row-tag tone-warn">{conv.pendingApprovals} 待审批</span>
                  ) : conv.activeRun ? (
                    <span className="fm-row-tag tone-brand">运行中</span>
                  ) : (
                    <span className="fm-row-tag">{conv.messageCount} 条</span>
                  )}
                </div>
                <div className="fm-row-meta">
                  <span>{conv.imBinding ? `${conv.imBinding.kind} · ${conv.imBinding.displayName || conv.imBinding.chatName || ''}` : 'Studio 控制台'}</span>
                  <span>{formatRelativeTime(conv.updatedAt)}</span>
                </div>
                <div className="fm-nav-row">
                  <button type="button" className="fm-nav-btn" onClick={() => onOpenAssistant(conv.id)}>切到该会话</button>
                </div>
              </li>
            ))}
          </ul>
        ) : <div className="fm-empty">暂无历史会话</div>}
      </>
    )
  }

  function renderDispatches() {
    return (
      <>
        <div className="fm-nav-row">
          <button type="button" className="fm-nav-btn" onClick={() => onOpenAssistant()}>打开全局助手</button>
          <a className="fm-nav-btn" href="#/g/project-monitor">跨项目汇总</a>
        </div>
        {snapshot.dispatches.length ? (
          <ul className="fm-list">
            {snapshot.dispatches.slice(0, 16).map((d) => {
              const meta = DISPATCH_STATUS_LABEL[d.status] ?? { label: d.status, tone: 'muted' as const }
              return (
                <li key={d.dispatchId}>
                  <div className="fm-row-top">
                    <strong title={d.title}>{d.title}</strong>
                    <span className={`fm-row-tag tone-${meta.tone}`}>{meta.label}</span>
                  </div>
                  <div className="fm-row-meta">
                    <span>{d.projectId}</span>
                    <span>{formatRelativeTime(d.updatedAt)}</span>
                    {d.error ? <span style={{ color: 'var(--fm-err)' }}>{d.error}</span> : null}
                  </div>
                  <div className="fm-nav-row">
                    <button type="button" className="fm-nav-btn" onClick={() => onOpenAssistant(d.conversationId)}>原会话</button>
                    {d.ticketId ? <a className="fm-nav-btn" href={projectHref(d.projectId, 'tickets', d.ticketId)}>查看工单</a> : null}
                  </div>
                </li>
              )
            })}
          </ul>
        ) : <div className="fm-empty">暂无任务交接记录</div>}
      </>
    )
  }

  function renderCore() {
    return (
      <>
        <div className="fm-nav-row">
          <button type="button" className="fm-nav-btn" onClick={() => onOpenAssistant()}><Icon name="sparkles" size={12} />打开全局助手</button>
          <a className="fm-nav-btn" href="#/g/overview"><Icon name="overview" size={12} />总览</a>
          <a className="fm-nav-btn" href="#/g/project-monitor"><Icon name="activity" size={12} />跨项目监控</a>
          <a className="fm-nav-btn" href="#/g/todos"><Icon name="inbox" size={12} />全部待办</a>
          <a className="fm-nav-btn" href="#/g/execution-hub"><Icon name="server" size={12} />远程执行器</a>
          <a className="fm-nav-btn" href="#/g/doctor"><Icon name="doctor" size={12} />环境与更新</a>
        </div>
        <dl className="fm-kv">
          <div><dt>项目总数</dt><dd>{profiles.length}</dd></div>
          <div><dt>交接记录</dt><dd>{snapshot.dispatches.length}</dd></div>
          <div><dt>全局会话</dt><dd>{snapshot.conversations.length}</dd></div>
          <div><dt>待办事项</dt><dd>{todos.length}</dd></div>
        </dl>
        <div className="fm-empty" style={{ textAlign: 'left', lineHeight: 1.6 }}>
          左路「Studio 总控链路」仅经 <code>studio</code> 来源派发至各项目；右路「项目直连来源」直接连向项目运行时，不经过总控中枢。点击或双击任意项目卡片可查看其内部 SuperAgent 实时流转。
        </div>
      </>
    )
  }

  function renderOutbox() {
    const items = [...snapshot.notifications].sort((a, b) => {
      const rank = (s: string) => (s === 'failed' ? 0 : s === 'retrying' ? 1 : s === 'pending' || s === 'sending' ? 2 : 3)
      return rank(a.status) - rank(b.status) || (b.updatedAt || '').localeCompare(a.updatedAt || '')
    })
    return items.length ? (
      <ul className="fm-list">
        {items.slice(0, 20).map((item) => {
          const meta = NOTIFICATION_STATUS_LABEL[item.status] ?? { label: item.status, tone: 'brand' as const }
          const canRetry = item.status === 'failed' || item.status === 'retrying'
          return (
            <li key={item.id}>
              <div className="fm-row-top">
                <strong title={item.text}>{item.projectId} · {item.category || item.eventKind}</strong>
                <span className={`fm-row-tag tone-${meta.tone}`}>{meta.label}</span>
              </div>
              <div className="fm-row-meta">
                <span>尝试 {item.attempts}/{item.maxAttempts}</span>
                <span>{formatRelativeTime(item.updatedAt)}</span>
                {item.lastError ? <span style={{ color: 'var(--fm-err)' }}>{item.lastError}</span> : null}
              </div>
              <div className="fm-nav-row">
                {canRetry ? (
                  <button
                    type="button"
                    className="fm-nav-btn"
                    disabled={retryingId === item.id}
                    onClick={() => onRetryNotification(item.id)}
                  >
                    {retryingId === item.id ? '重试中…' : '立即重试'}
                  </button>
                ) : null}
                {item.ticketId ? (
                  <a className="fm-nav-btn" href={projectHref(item.projectId, 'tickets', item.ticketId)}>查看工单</a>
                ) : null}
              </div>
            </li>
          )
        })}
      </ul>
    ) : <div className="fm-empty">通知 Outbox 暂无记录</div>
  }

  function renderStage(stage: 'evaluating' | 'queued' | 'working' | 'person' | 'done') {
    if (stage === 'evaluating') {
      const list = profiles
        .map((p) => ({ p, count: activity.get(p.name)?.flow.evaluating ?? 0 }))
        .filter((x) => x.count > 0)
      return list.length ? (
        <ul className="fm-list">
          {list.map(({ p, count }) => (
            <li key={p.name}>
              <div className="fm-row-top">
                <strong>{profileLabel(p)}</strong>
                <span className="fm-row-tag tone-brand">{count} 评估中</span>
              </div>
              <div className="fm-nav-row">
                <a className="fm-nav-btn" href={projectHref(p.name, 'evaluations')}>打开评估记录</a>
              </div>
            </li>
          ))}
        </ul>
      ) : <div className="fm-empty">当前没有正在评估的消息</div>
    }
    if (stage === 'done') {
      return (
        <ul className="fm-list">
          {profiles.map((p) => {
            const act = activity.get(p.name)
            return (
              <li key={p.name}>
                <div className="fm-row-top">
                  <strong>{profileLabel(p)}</strong>
                  <span className="fm-row-tag tone-ok">{act ? `接单 ${act.flow.accepted}` : '离线'}</span>
                </div>
                {act ? (
                  <div className="fm-row-meta">
                    <span>收到 {act.flow.received}</span>
                    <span>评估 {act.flow.judged}</span>
                    <span>丢弃 {act.flow.dropped}</span>
                  </div>
                ) : null}
                <div className="fm-nav-row">
                  <button type="button" className="fm-nav-btn" onClick={() => onNavigate(projectHref(p.name, 'tickets'))}>
                    查看工单
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )
    }
    const items = stageTickets[stage]
    return items.length ? (
      <ul className="fm-list">
        {items.map((ticket) => (
          <li key={`${ticket.projectId}:${ticket.id}`}>
            <div className="fm-row-top">
              <strong title={ticket.title}>{ticket.title}</strong>
              <span className={`fm-row-tag tone-${stage === 'person' ? (ticket.action === 'failed' || ticket.action === 'blocked' ? 'err' : 'warn') : 'brand'}`}>
                {ticket.projectLabel}
              </span>
            </div>
            <div className="fm-row-meta">
              <span>{ACTION_LABEL[ticket.action ?? ''] ?? stateLabel(stage)}</span>
              <span>{formatRelativeTime(ticket.updatedAt)}</span>
            </div>
            <div className="fm-nav-row">
              <a className="fm-nav-btn" href={projectHref(ticket.projectId, 'tickets', ticket.id)}>打开工单</a>
              {ticket.reply?.source === 'studio' && ticket.reply.conversationId ? (
                <button type="button" className="fm-nav-btn" onClick={() => onOpenAssistant(ticket.reply?.conversationId)}>
                  去助手回答
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    ) : <div className="fm-empty">当前阶段暂无活跃工单</div>
  }

  function renderEgress() {
    const sent = snapshot.notifications.filter((n) => n.status === 'sent').slice(0, 12)
    return sent.length ? (
      <ul className="fm-list">
        {sent.map((item) => (
          <li key={item.id}>
            <div className="fm-row-top">
              <strong>{item.projectId} · {item.category || item.eventKind}</strong>
              <span className="fm-row-tag tone-ok">已送达</span>
            </div>
            <div className="fm-row-meta">
              <span>{formatRelativeTime(item.updatedAt)}</span>
            </div>
          </li>
        ))}
      </ul>
    ) : <div className="fm-empty">暂无已送达的回推通知</div>
  }

  function renderWatchdog() {
    const alerts = profiles
      .map((p) => {
        const act = activity.get(p.name)
        return { p, incidents: act?.incidents ?? 0, diagnoses: act?.diagnoses ?? 0, problems: act?.problems ?? [] }
      })
      .filter((x) => x.incidents > 0 || x.diagnoses > 0 || x.problems.length > 0 || x.p.watchdog?.incident)
    return (
      <>
        <div className="fm-nav-row">
          <a className="fm-nav-btn" href="#/g/doctor">环境与更新</a>
          <a className="fm-nav-btn" href="#/g/todos">全部待办</a>
        </div>
        {alerts.length ? (
          <ul className="fm-list">
            {alerts.map(({ p, incidents, diagnoses, problems }) => (
              <li key={p.name}>
                <div className="fm-row-top">
                  <strong>{profileLabel(p)}</strong>
                  <span className={`fm-row-tag tone-${incidents > 0 || p.watchdog?.incident ? 'err' : 'warn'}`}>
                    {incidents > 0 ? `${incidents} 异常` : `${diagnoses + problems.length} 提醒`}
                  </span>
                </div>
                <div className="fm-nav-row">
                  <a className="fm-nav-btn" href={projectHref(p.name, 'operations')}>编排概况</a>
                  <a className="fm-nav-btn" href={projectHref(p.name, 'health')}>运行诊断</a>
                </div>
              </li>
            ))}
          </ul>
        ) : <div className="fm-empty">所有项目守护巡检正常</div>}
      </>
    )
  }

  function renderTodos() {
    return todos.length ? (
      <ul className="fm-list">
        {todos.slice(0, 18).map((item, idx) => (
          <li key={`${item.href}:${idx}`}>
            <div className="fm-row-top">
              <strong title={item.title}>{item.title}</strong>
              <span className={`fm-row-tag tone-${item.danger ? 'err' : 'warn'}`}>{item.label}</span>
            </div>
            <div className="fm-row-meta">
              {item.project ? <span>{item.project}</span> : null}
              <span>{item.category}</span>
            </div>
            <div className="fm-nav-row">
              <a className="fm-nav-btn" href={item.href}>前往处理</a>
            </div>
          </li>
        ))}
      </ul>
    ) : <div className="fm-empty">当前没有待办事项</div>
  }
}
