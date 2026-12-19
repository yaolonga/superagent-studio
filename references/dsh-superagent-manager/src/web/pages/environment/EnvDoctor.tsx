import type { CheckItem, DoctorResponse, OverviewResponse } from '@shared/types'
import { useState } from 'react'
import { client, copyToClipboard } from '../../api/client'

interface Props {
  doctor: DoctorResponse | null
  overview: OverviewResponse | null
  onDoctorLoaded: (doctor: DoctorResponse) => void
  onRemoveProfile: (name: string) => void
  onToast: (message: string, error?: boolean) => void
  onBootstrap: () => void
  onConfirm: (opts: {
    title: string
    message: string
    confirmLabel?: string
    danger?: boolean
  }) => Promise<boolean>
}

export function EnvDoctor({
  doctor,
  overview,
  onDoctorLoaded,
  onRemoveProfile,
  onToast,
  onBootstrap,
  onConfirm,
}: Props) {
  const [busyDoctor, setBusyDoctor] = useState(false)

  const rerunDoctor = async () => {
    setBusyDoctor(true)
    try {
      onDoctorLoaded(await client.doctor())
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusyDoctor(false)
    }
  }

  const pruneArchive = async () => {
    const yes = await onConfirm({
      title: '清理 7 天前归档',
      message: '会永久删除 _archive/removed-profiles/ 中超过 7 天的已删除 profile 归档目录。',
      confirmLabel: '清理',
      danger: true,
    })
    if (!yes) return
    try {
      const res = await client.pruneArchive(7)
      onToast(`已清理 ${res.removed} 个旧归档，保留 ${res.kept} 个`)
      onDoctorLoaded(await client.doctor())
    } catch (error: any) {
      onToast(error.message, true)
    }
  }

  const renderDoctorAction = (check: CheckItem) => {
    if (check.status === 'ok') return null
    if (
      check.id === 'runtime-node' ||
      check.id === 'runtime-dsh' ||
      check.id === 'runtime-pnpm' ||
      check.id === 'runtime-gh' ||
      check.id === 'runtime-lark' ||
      check.id === 'runtime-superagent-bundle'
    ) {
      return (
        <button type="button" className="sm" onClick={onBootstrap}>
          去一键初始化
        </button>
      )
    }
    if (check.id === 'runtime-agent-catalog') {
      return (
        <a className="btn sm" href="#/g/agents">
          去配置本机智能体
        </a>
      )
    }
    if (check.id === 'runtime-tmux' || check.id === 'runtime-python' || check.id === 'runtime-git') {
      const pkg = check.id === 'runtime-tmux' ? 'tmux' : check.id === 'runtime-python' ? 'python3' : 'git'
      return (
        <button
          type="button"
          className="sm"
          onClick={async () => {
            await copyToClipboard(`sudo apt-get install -y ${pkg}`)
            onToast(`已复制安装命令：sudo apt-get install -y ${pkg}`)
          }}
        >
          复制安装命令
        </button>
      )
    }
    if (check.id === 'gh-agent')
      return (
        <a className="btn sm" href="#/g/identity">
          去登录
        </a>
      )
    if (check.id === 'models-keys' || check.id === 'models-default') {
      return (
        <a className="btn sm" href="#/g/models">
          去配置
        </a>
      )
    }
    if (check.id === 'disk-archive') {
      return (
        <button type="button" className="sm" onClick={pruneArchive}>
          清理 7 天前归档
        </button>
      )
    }
    if (check.id === 'orphan-profiles') {
      const orphans = (overview?.profiles ?? []).filter((p) => p.orphan)
      return orphans.map((p) => (
        <button key={p.name} type="button" className="sm danger" onClick={() => onRemoveProfile(p.name)}>
          归档清理 {p.name}
        </button>
      ))
    }
    return null
  }

  const renderDoctorBody = () => {
    if (!doctor) return <div className="skeleton">正在检查环境…</div>
    const groups: [string, (c: CheckItem) => boolean][] = [
      ['运行环境', (c) => c.id.startsWith('runtime-')],
      ['身份与模型', (c) => c.id.startsWith('gh-') || c.id.startsWith('models-')],
      [
        '磁盘与完整性',
        (c) => c.id.startsWith('disk-') || c.id === 'orphan-profiles' || c.id === 'scope-conflicts',
      ],
      ['profile', (c) => c.id.startsWith('p:') || c.id === 'profiles'],
    ]
    const matched = new Set<string>()
    const grouped: [string, CheckItem[]][] = groups.map(([title, pick]) => {
      const items = doctor.checks.filter((c) => {
        if (matched.has(c.id) || !pick(c)) return false
        matched.add(c.id)
        return true
      })
      return [title, items]
    })
    const rest = doctor.checks.filter((c) => !matched.has(c.id))
    if (rest.length) grouped.push(['其他', rest])

    return (
      <>
        <div className="tiles">
          <div className="tile">
            <div className="k">通过</div>
            <div className="v">{doctor.summary.ok}</div>
            <div className="d">ok</div>
          </div>
          <div className="tile">
            <div className="k">注意</div>
            <div className="v">{doctor.summary.warn}</div>
            <div className="d">warn</div>
          </div>
          <div className="tile">
            <div className="k">失败</div>
            <div className="v">{doctor.summary.fail}</div>
            <div className="d">fail</div>
          </div>
          <div className="tile">
            <div className="k">检查时间</div>
            <div className="v">{new Date(doctor.checkedAt).toLocaleTimeString('zh-CN')}</div>
            <div className="d">本地时间</div>
          </div>
        </div>
        <div className="card">
          <div className="row" style={{ marginBottom: 6 }}>
            <h2 style={{ margin: 0 }}>检查项</h2>
            <span style={{ flex: 1 }} />
            <button type="button" disabled={busyDoctor} onClick={rerunDoctor}>
              {busyDoctor ? '检查中…' : '重新检查'}
            </button>
          </div>
          {grouped.map(([title, items]) =>
            items.length ? (
              <div key={title}>
                <div className="section" style={{ paddingLeft: 0 }}>
                  {title}
                </div>
                {items.map((check) => {
                  const action = renderDoctorAction(check)
                  return (
                    <div key={check.id} className={`check ${check.status}`}>
                      <span className={`dot ${check.status}`} />
                      <span className="title">{check.title}</span>
                      <span className="detail">
                        {check.detail}{' '}
                        <span className={`tag ${check.status}`}>
                          {check.status === 'ok' ? '通过' : check.status === 'warn' ? '注意' : '失败'}
                        </span>
                        {action ? <span className="check-actions">{action}</span> : null}
                      </span>
                      {check.hint ? <span className="hint">{check.hint}</span> : null}
                    </div>
                  )
                })}
              </div>
            ) : null,
          )}
        </div>
      </>
    )
  }

  return renderDoctorBody()
}
