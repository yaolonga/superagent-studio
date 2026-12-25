import type {
  BootstrapJobState,
  CatalogResponse,
  DoctorResponse,
  IdentityResponse,
  OverviewResponse,
  PlatformInfoResponse,
  ProxyConfigResponse,
  ProxyTestResponse,
  UpdatesResponse,
} from '@shared/types'
import { useEffect, useRef, useState } from 'react'
import { client, copyToClipboard } from '../api/client'
import { EnvUpdates } from './env-updates/EnvUpdates'
import { EnvDoctor } from './environment/EnvDoctor'

interface EnvPageProps {
  initialTab: 'doctor' | 'bootstrap' | 'updates'
  doctor: DoctorResponse | null
  platform: PlatformInfoResponse | null
  overview: OverviewResponse | null
  catalog: CatalogResponse | null
  identities: IdentityResponse | null
  updates: UpdatesResponse | null
  onDoctorLoaded: (d: DoctorResponse) => void
  onPlatformLoaded: (p: PlatformInfoResponse) => void
  onIdentityLoaded: (i: IdentityResponse) => void
  onUpdatesLoaded: (u: UpdatesResponse) => void
  onRemoveProfile: (name: string) => void
  onToast: (msg: string, err?: boolean) => void
  onConfirm: (opts: {
    title: string
    message: string
    confirmLabel?: string
    danger?: boolean
  }) => Promise<boolean>
}

export function EnvPage({
  initialTab,
  doctor,
  platform,
  overview,
  catalog,
  identities,
  updates,
  onDoctorLoaded,
  onPlatformLoaded,
  onIdentityLoaded,
  onUpdatesLoaded,
  onRemoveProfile,
  onToast,
  onConfirm,
}: EnvPageProps) {
  const [tab, setTab] = useState(initialTab)
  const [bootJob, setBootJob] = useState<BootstrapJobState | null>(null)
  const [bootWithLark, setBootWithLark] = useState(true)
  const [bootWithBrowser, setBootWithBrowser] = useState(false)
  const [startingBoot, setStartingBoot] = useState(false)
  const [proxyCfg, setProxyCfg] = useState<ProxyConfigResponse | null>(null)
  const [proxyInput, setProxyInput] = useState('')
  const [savingProxy, setSavingProxy] = useState(false)
  const [testingProxy, setTestingProxy] = useState(false)
  const [proxyTestRes, setProxyTestRes] = useState<ProxyTestResponse | null>(null)
  const bootLogRef = useRef<HTMLPreElement | null>(null)

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  useEffect(() => {
    if (tab === 'doctor' && !doctor) {
      client
        .doctor()
        .then(onDoctorLoaded)
        .catch((e) => onToast(e.message, true))
    }
    if (tab === 'bootstrap') {
      client
        .platform()
        .then(onPlatformLoaded)
        .catch((e) => onToast(e.message, true))
      if (!identities)
        client
          .identity()
          .then(onIdentityLoaded)
          .catch(() => {})
      client
        .latestBootstrapJob()
        .then((res) => {
          if (res.job) setBootJob(res.job)
        })
        .catch(() => {})
      client
        .proxyConfig()
        .then((res) => {
          setProxyCfg(res)
          setProxyInput(res.url || '')
        })
        .catch(() => {})
    }
  }, [tab])

  useEffect(() => {
    if (!bootJob || bootJob.status !== 'running') return
    const timer = window.setInterval(async () => {
      try {
        const next = await client.readBootstrapJob(bootJob.id)
        setBootJob(next)
        if (bootLogRef.current) {
          bootLogRef.current.scrollTop = bootLogRef.current.scrollHeight
        }
        if (next.status !== 'running') {
          clearInterval(timer)
          if (next.status === 'done') {
            onToast(next.upgradeNode ? '内置 Node 升级完成，新启动的进程将使用新版本' : '运行环境初始化完成')
            client.platform().then(onPlatformLoaded).catch(() => {})
            client.doctor().then(onDoctorLoaded).catch(() => {})
            if (!next.upgradeNode) client.updates(true).then(onUpdatesLoaded).catch(() => {})
          } else {
            onToast(`${next.upgradeNode ? '内置 Node 升级' : '初始化'}失败，请查看下方日志`, true)
          }
        }
      } catch {
        /* keep polling */
      }
    }, 1200)
    return () => clearInterval(timer)
  }, [bootJob?.id, bootJob?.status])

  const handleSaveProxy = async () => {
    setSavingProxy(true)
    try {
      const next = await client.saveProxyConfig({ url: proxyInput.trim() })
      setProxyCfg(next)
      setProxyInput(next.url || '')
      setProxyTestRes(null)
      onToast(next.url ? `代理已保存：${next.url}` : '已清除自定义代理')
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setSavingProxy(false)
    }
  }

  const handleTestProxy = async () => {
    setTestingProxy(true)
    setProxyTestRes(null)
    try {
      const res = await client.testProxy(proxyInput.trim() || undefined)
      setProxyTestRes(res)
      onToast(res.detail, !res.ok)
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setTestingProxy(false)
    }
  }

  const handleStartBootstrap = async (upgradeNode = false) => {
    if (upgradeNode) {
      const target = platform?.nodeRuntime.target
      if (!target) return
      const confirmed = await onConfirm({
        title: `升级内置 Node 至 ${target}`,
        message: '仅更新当前运行根的 Node 和 npm，保留旧版备份。已运行的服务会在下次启动时使用新版本。',
        confirmLabel: '升级内置 Node',
      })
      if (!confirmed) return
    }
    setStartingBoot(true)
    try {
      const job = await client.startBootstrap(
        upgradeNode ? { upgradeNode } : { withLark: bootWithLark, withBrowser: bootWithBrowser },
      )
      setBootJob(job)
      onToast(upgradeNode ? '正在升级内置 Node，请查看实时日志…' : '已启动环境初始化，请查看实时日志…')
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setStartingBoot(false)
    }
  }

  const renderBootstrapBody = () => {
    if (!platform) return <div className="skeleton">正在检测平台…</div>
    const shared = catalog?.providers?.default ?? overview?.models
    const modelReady = Boolean(shared?.provider && shared?.model)
    const ghReady = identities?.github.loggedIn === true
    const fsReady = identities?.feishu.botReady === true
    const profCount = (overview?.profiles ?? []).length
    const dlCount = catalog?.downloaded?.length ?? 0
    const root = platform.runtime || '~/.superagent-studio'
    const node = platform.nodeRuntime
    const running = bootJob?.status === 'running'
    const disabled = startingBoot || running || (platform.platform === 'win32' && !platform.distro)

    const guideSteps = [
      {
        done: Boolean(platform.inWsl || platform.platform === 'linux' || platform.platform === 'darwin'),
        title: platform.inWsl ? 'WSL2（Windows 底层运行环境）' : '本机运行环境（Linux / macOS）',
        detail: platform.inWsl
          ? `当前运行在 WSL（${platform.distro || 'Linux'}）`
          : `当前运行在本机 ${platform.platform}，无需 WSL`,
        action: null,
      },
      {
        done: Boolean(platform.steps.find((s) => s.id === 'node')?.done),
        title: '安装独立运行时与工具链',
        detail: (
          <span className="row" style={{ gap: 4 }}>
            {platform.binaries.map((b) => (
              <span key={b.bin} className={`tag ${b.ok ? 'ok' : 'warn'}`}>
                {b.bin} {b.ok ? '✓' : '未装'}
              </span>
            ))}
          </span>
        ),
        action: null,
      },
      {
        done: modelReady,
        title: '配置共享默认模型与 API Key',
        detail: modelReady ? `当前默认：${shared?.provider} / ${shared?.model}` : '尚未设置默认模型或密钥',
        action: (
          <a className="btn sm" href="#/g/models">
            去配置模型
          </a>
        ),
      },
      {
        done: ghReady,
        title: '登录机器人身份（GitHub 必选 / 飞书可选）',
        detail: identities
          ? `GitHub：${ghReady ? `已登录 ${identities.github.login}` : '未登录'} · 飞书：${fsReady ? '已就绪' : '未就绪（可选）'}`
          : '检查中…',
        action: (
          <a className="btn sm" href="#/g/identity">
            去配置身份
          </a>
        ),
      },
      {
        done: dlCount > 0,
        title: '准备本地插件库',
        detail: `已下载 ${dlCount} 个插件，新建项目 时可直接勾选安装`,
        action: (
          <a className="btn sm" href="#/g/plugins">
            管理插件
          </a>
        ),
      },
      {
        done: profCount > 0,
        title: '创建并启动第一个项目',
        detail: profCount ? `已有 ${profCount} 个项目` : '为每个代码仓库创建独立项目',
        action: profCount ? (
          <a className="btn sm" href="#/g/overview">
            去总览
          </a>
        ) : (
          <a className="btn sm primary" href="#/g/new">
            新建项目
          </a>
        ),
      },
    ]

    const doneCount = guideSteps.filter((s) => s.done).length
    const cmds = [
      ...(platform.inWsl
        ? [
            {
              title: '首次安装（Windows 管理员 PowerShell + WSL）',
              code: `# 1. Windows 管理员 PowerShell 安装 WSL2（如已安装可跳过）\nwsl --install -d Ubuntu-22.04\n\n# 2. 进入 WSL，初始化独立运行根与工具链\nbash scripts/init.sh`,
            },
          ]
        : [
            {
              title: '首次安装（本机终端）',
              code: `# 初始化独立运行根与工具链（幂等，可重复执行）\nbash scripts/init.sh`,
            },
          ]),
      {
        title: '日常构建与启动（宿主机）',
        code: `npm run build\nnpm start`,
      },
      {
        title: '按需补装飞书 CLI（仅启用飞书来源时需要）',
        code: `${root}/toolchain/node/bin/npm install --global --prefix ${root}/toolchain/lark @larksuite/cli`,
      },
    ]

    const dirs = [
      ['config/', '全局配置：config.json、env.local（API 密钥）、models.patch.yml（共享模型）'],
      [
        'data/projects/<name>/',
        '每个项目 的独立数据：project.json、machine.patch.yml、repo/（基线仓库）、state/',
      ],
        ['dsh-home/', '独立隔离的 DSH_HOME（项目、插件依赖与运行状态）'],
      ['logs/', '管理台日志 manager.log'],
        ['_archive/removed-profiles/', '已删除项目的自动归档目录'],
    ]

    return (
      <>
        <div className="tiles">
          <div className="tile">
            <div className="k">上手进度</div>
            <div className="v">
              {doneCount} / {guideSteps.length}
            </div>
            <div className="d">{doneCount === guideSteps.length ? '全部就绪' : '按下方清单完成'}</div>
          </div>
          <div className="tile">
            <div className="k">运行平台</div>
            <div className="v">
              {platform.inWsl ? `WSL${platform.distro ? ` · ${platform.distro}` : ''}` : platform.platform}
            </div>
            <div className="d">{platform.inWsl ? 'Windows 宿主机 + WSL 运行时' : '原生运行'}</div>
          </div>
          <div className="tile">
            <div className="k">内置 Node</div>
            <div className="v">{platform.checks.find((c) => c.id === 'node')?.value ?? '—'}</div>
            <div className="d">{node.target ? `推荐版本 ${node.target} LTS` : '缺少版本校验清单'}</div>
          </div>
          <div className="tile">
            <div className="k">解压能力</div>
            <div className="v">内置</div>
            <div className="d">纯 Node zip / tar.gz</div>
          </div>
        </div>

        <div className="card">
          <div className="row" style={{ marginBottom: 8 }}>
            <h2 style={{ margin: 0 }}>网络代理配置</h2>
            {proxyCfg ? (
              <span className={`tag ${proxyCfg.effective ? 'ok' : ''}`}>
                {proxyCfg.source === 'config'
                  ? '已配置（界面）'
                  : proxyCfg.source === 'env'
                    ? '环境变量生效中'
                    : proxyCfg.source === 'wsl-gateway'
                      ? 'WSL 自动探测'
                      : '未配置'}
              </span>
            ) : null}
            <span style={{ flex: 1 }} />
            <button type="button" className="sm" disabled={testingProxy || savingProxy} onClick={handleTestProxy}>
              {testingProxy ? '测试中…' : '测试 GitHub 连通性'}
            </button>
            <button
              type="button"
              className="primary sm"
              disabled={savingProxy || testingProxy}
              onClick={handleSaveProxy}
            >
              {savingProxy ? '保存中…' : '保存代理'}
            </button>
          </div>
          <div className="muted" style={{ fontSize: 13, marginBottom: 10 }}>
            用于一键初始化、GitHub 机器人登录、插件下载与版本更新检测（保存后立即生效，无需重启管理台；留空保存可清除）。
          </div>
          <div className="row" style={{ gap: 8 }}>
            <input
              value={proxyInput}
              onChange={(e) => setProxyInput(e.target.value)}
              placeholder="请输入代理地址（支持 http://、https://、socks5://）"
            />
          </div>
          {proxyTestRes ? (
            <div className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>
              <span className={`tag ${proxyTestRes.ok ? 'ok' : 'fail'}`} style={{ marginRight: 6 }}>
                {proxyTestRes.ok ? '连通' : '失败'}
              </span>
              {proxyTestRes.detail}
              {proxyTestRes.proxy ? `（代理：${proxyTestRes.proxy}）` : '（直连）'}
            </div>
          ) : null}
        </div>

        <div className="card">
          <div className="row" style={{ marginBottom: 8 }}>
            <h2 style={{ margin: 0 }}>运行环境与工具链</h2>
            {bootJob?.status === 'running' ? (
              <span className="tag warn">
                <span className="spinner" style={{ marginRight: 6 }} />
                执行中
              </span>
            ) : bootJob?.status === 'done' ? (
              <span className="tag ok">最近一次已完成</span>
            ) : bootJob?.status === 'failed' ? (
              <span className="tag fail">最近一次失败</span>
            ) : platform.binaries.every((b) => b.ok) ? (
              <span className="tag ok">工具链已就绪</span>
            ) : (
              <span className="tag warn">有缺失项</span>
            )}
            <span style={{ flex: 1 }} />
            {node.canUpgrade ? (
              <button type="button" className="primary" disabled={disabled} onClick={() => handleStartBootstrap(true)}>
                {running && bootJob.upgradeNode ? '升级中…' : `升级内置 Node 至 ${node.target}`}
              </button>
            ) : null}
            <button
              type="button"
              className={node.canUpgrade || platform.binaries.every((b) => b.ok) ? '' : 'primary'}
              disabled={disabled}
              onClick={() => handleStartBootstrap()}
            >
              {running && !bootJob.upgradeNode
                ? '初始化中…'
                : platform.binaries.every((b) => b.ok)
                  ? '检查并补齐运行环境（幂等）'
                  : '一键初始化运行环境'}
            </button>
          </div>
          <div className="muted" style={{ fontSize: 13, marginBottom: 10 }}>
            自动创建运行目录、安装内置 Node / DSH CLI / pnpm / GitHub CLI、拉取并构建 DSH SuperAgent
            插件、生成全部命令垫片。操作完全幂等，已装好的组件会自动跳过。
          </div>
          {platform.platform === 'win32' && !platform.distro ? (
            <div className="muted" style={{ fontSize: 13, marginBottom: 8 }}>
              尚未检测到 WSL2，请先以管理员身份打开 Windows PowerShell 执行{' '}
              <code className="mono">wsl --install -d Ubuntu-22.04</code> 并完成 Ubuntu 初始化后再点击上方按钮。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label className="row" style={{ fontSize: 13, gap: 6, cursor: 'pointer', userSelect: 'none' }}>
                <input
                  type="checkbox"
                  checked={bootWithLark}
                  disabled={bootJob?.status === 'running'}
                  onChange={(e) => setBootWithLark(e.target.checked)}
                />
                <span>同时安装飞书 CLI（@larksuite/cli，仅启用飞书来源时需要）</span>
              </label>
              <label className="row" style={{ fontSize: 13, gap: 6, cursor: 'pointer', userSelect: 'none' }}>
                <input
                  type="checkbox"
                  checked={bootWithBrowser}
                  disabled={bootJob?.status === 'running'}
                  onChange={(e) => setBootWithBrowser(e.target.checked)}
                />
                <span>同时安装无头浏览器与中文字体（Chromium + Noto CJK，供 Linux 服务器无头截图使用）</span>
              </label>
            </div>
          )}
          {bootJob ? (
            <pre
              ref={bootLogRef}
              style={{
                marginTop: 12,
                maxHeight: 280,
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
                fontSize: 12,
              }}
            >
              {bootJob.log || (bootJob.upgradeNode ? '正在准备升级内置 Node…' : '正在启动初始化脚本…')}
            </pre>
          ) : null}
        </div>

        <div className="card">
          <h2>从零到就绪（上手清单）</h2>
          <table>
            <thead>
              <tr>
                <th>状态</th>
                <th>步骤</th>
                <th>当前情况</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {guideSteps.map((step, i) => (
                <tr key={step.title}>
                  <td>
                    {step.done ? (
                      <span className="tag ok">已完成</span>
                    ) : (
                      <span className="tag">第 {i + 1} 步</span>
                    )}
                  </td>
                  <td>{step.title}</td>
                  <td className="muted">{step.detail}</td>
                  <td style={{ textAlign: 'right' }}>{step.action}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="card">
          <h2>常用命令</h2>
          {cmds.map((item) => (
            <div key={item.title} style={{ marginBottom: 12 }}>
              <div className="row" style={{ marginBottom: 6 }}>
                <span className="muted" style={{ fontSize: 12 }}>
                  {item.title}
                </span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className="sm"
                  onClick={async () => {
                    await copyToClipboard(item.code)
                    onToast('已复制')
                  }}
                >
                  复制
                </button>
              </div>
              <pre>{item.code}</pre>
            </div>
          ))}
        </div>

        <div className="card">
          <div className="card-head">
            <h2>运行目录速查</h2>
            <span className="spacer" />
            <button
              type="button"
              className="sm"
              onClick={async () => {
                await copyToClipboard(root)
                onToast('已复制根目录路径')
              }}
            >
              复制根目录路径
            </button>
          </div>
          <div className="muted mono" style={{ fontSize: 12, marginBottom: 10 }}>
            {root}
          </div>
          <dl className="kv">
            {dirs.map(([dir, desc]) => (
              <div key={dir} style={{ display: 'contents' }}>
                <dt className="mono">{dir}</dt>
                <dd style={{ fontFamily: 'var(--dsw-font-family)' }}>{desc}</dd>
              </div>
            ))}
          </dl>
        </div>
      </>
    )
  }

  return (
    <>
      <div className="tabs">
        <button type="button" className={tab === 'doctor' ? 'active' : ''} onClick={() => setTab('doctor')}>
          环境检查
        </button>
        <button
          type="button"
          className={tab === 'bootstrap' ? 'active' : ''}
          onClick={() => setTab('bootstrap')}
        >
          安装引导
        </button>
        <button type="button" className={tab === 'updates' ? 'active' : ''} onClick={() => setTab('updates')}>
          版本与更新
          {updates && updates.studio.hasUpdate ? (
            <span className="tag warn" style={{ marginLeft: 6 }}>
              有新版
            </span>
          ) : null}
        </button>
      </div>
      <div className="scroll-pane">
        {tab === 'doctor' ? (
          <EnvDoctor
            doctor={doctor}
            overview={overview}
            onDoctorLoaded={onDoctorLoaded}
            onRemoveProfile={onRemoveProfile}
            onToast={onToast}
            onBootstrap={() => setTab('bootstrap')}
            onConfirm={onConfirm}
          />
        ) : tab === 'bootstrap' ? (
          renderBootstrapBody()
        ) : (
          <EnvUpdates
            updates={updates}
            onUpdatesLoaded={onUpdatesLoaded}
            onToast={onToast}
            onConfirm={onConfirm}
          />
        )}
      </div>
    </>
  )
}
