import { posix } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import type { CheckItem, DoctorResponse } from '../../shared/types.js'
import { layout } from '../infra/config.js'
import { listDir, management, readJson } from '../infra/dsh-client.js'
import { listeningPorts, proxyEnv, run } from '../infra/exec.js'
import { RUNTIME_HOME, rtExists, rtReadBuffer, rtReadText } from '../infra/runtime.js'
import { ALL_SOURCE_STRATEGIES } from './sources/registry.js'
import { readRepositoryRef } from './repositories/profile.js'
import { repositoryKey } from './repositories/normalize.js'
import { checkRepositoryAccess } from './identity.js'
import { listLocalAgents } from './local-agents/index.js'
import { findHeadlessBrowserExecutable } from './assistant/screenshot.js'

const du = async (path: string, env: Record<string, string | undefined>): Promise<string> => {
  const result = await run('du', ['-sh', path], 30_000, env)
  return result.ok ? result.stdout.split('\t')[0] : '?'
}

function sessionCwd(file: string): string | undefined {
  try {
    const raw = rtReadBuffer(file)
    let end = raw.length
    for (let i = 4; i + 3 < raw.length; i++) {
      if (raw[i] === 0x28 && raw[i + 1] === 0xb5 && raw[i + 2] === 0x2f && raw[i + 3] === 0xfd) {
        end = i
        break
      }
    }
    const first = zstdDecompressSync(raw.subarray(0, end)).toString('utf8')
    const line = first.split('\n').find(Boolean)
    return line ? JSON.parse(line).cwd : undefined
  } catch {
    return undefined
  }
}

function danglingSessionCwds(sessionsRoot: string) {
  const dangling: { session: string; cwd: string }[] = []
  for (const project of listDir(sessionsRoot)) {
    if (!project.isDirectory()) continue
    for (const session of listDir(posix.join(sessionsRoot, project.name))) {
      if (!session.isDirectory()) continue
      const dir = posix.join(sessionsRoot, project.name, session.name)
      const marker = listDir(dir).find(entry => entry.name.startsWith('session.v4.jsonl'))
      if (!marker) continue
      const cwd = sessionCwd(posix.join(dir, marker.name))
      if (!cwd) continue
      if (!rtExists(cwd)) dangling.push({ session: session.name, cwd })
    }
  }
  return dangling
}

export async function runChecks(runtime: string): Promise<DoctorResponse> {
  return collect(runtime, { perProfile: false })
}

export async function runProfileChecks(runtime: string, profile: string): Promise<DoctorResponse> {
  return collect(runtime, { perProfile: true, only: profile })
}

async function collect(runtime: string, options: { perProfile: boolean; only?: string }): Promise<DoctorResponse> {
  const paths = layout(runtime)
  const env: Record<string, string | undefined> = {
    ...proxyEnv(),
    DSH_HOME: paths.dshHome,
    PATH: `${paths.bin}:${posix.join(paths.node, 'bin')}:${posix.join(paths.dsh, 'bin')}:/usr/local/bin:/usr/bin:/bin`,
  }
  const logs = posix.join(paths.root, 'bundles', 'dsh-superagent', '.artifacts')
  const profilesDir = posix.join(paths.dshHome, 'profiles')
  const projectsDir = paths.projects
  const usesGithub = listDir(projectsDir)
    .filter(entry => entry.isDirectory())
    .some(entry => {
      const project = readJson<any>(posix.join(projectsDir, entry.name, 'project.json')) ?? {}
      return readRepositoryRef(project)?.provider === 'github'
    })
  const checks: CheckItem[] = []
  const add = (id: string, title: string, status: 'ok' | 'warn' | 'fail', detail: string, hint?: string) =>
    checks.push({ id, title, status, detail, hint })

  /* ---------- parallel runtime & disk & identity probes ---------- */
  const larkPath = posix.join(paths.lark, 'bin', 'lark-cli')
  const pnpmCjs = posix.join(paths.dsh, 'lib', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
  const pnpmMjs = posix.join(paths.dsh, 'lib', 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
  const pnpmBin = posix.join(paths.dsh, 'bin', 'pnpm')
  const pnpmProbe = rtExists(pnpmCjs)
    ? run(posix.join(paths.node, 'bin', 'node'), [pnpmCjs, '--version'], 15_000, env)
    : rtExists(pnpmMjs)
      ? run(posix.join(paths.node, 'bin', 'node'), [pnpmMjs, '--version'], 15_000, env)
      : rtExists(pnpmBin)
        ? run(pnpmBin, ['--version'], 15_000, env)
        : Promise.resolve({ ok: false, code: 1, stdout: '', stderr: '' })
  const archiveDir = posix.join(paths.root, '_archive')
  const [pyRes, tmuxRes, nodeRes, dshRes, pnpmRes, gitRes, ghRes, larkRes, authRes, archiveSizeRes, diskRes, listening, localAgentsRes] =
    await Promise.all([
      run('python3', ['--version'], 15_000, env),
      run('tmux', ['-V'], 15_000, env),
      run(posix.join(paths.node, 'bin', 'node'), ['--version'], 15_000, env),
      run(posix.join(paths.dsh, 'bin', 'dsh'), ['--version'], 15_000, env),
      pnpmProbe,
      run('git', ['--version'], 15_000, env),
      run(posix.join(paths.gh, 'bin', 'gh'), ['--version'], 15_000, env),
      rtExists(larkPath)
        ? run(larkPath, ['--version'], 15_000, env)
        : Promise.resolve({ ok: false, code: 1, stdout: '', stderr: '' }),
      run(posix.join(paths.bin, 'gh-agent'), ['auth', 'status'], 20_000, env),
      rtExists(archiveDir)
        ? run('du', ['-sk', archiveDir], 15_000, env)
        : Promise.resolve({ ok: false, code: 1, stdout: '', stderr: '' }),
      run('df', ['-Pk', paths.root], 15_000, env),
      listeningPorts(env),
      listLocalAgents({ checkUpdates: false }).catch(() => null),
    ])

  add('runtime-root', '运行根目录', rtExists(runtime) ? 'ok' : 'fail', runtime)
  add(
    'runtime-python',
    'python3（profile 服务脚本依赖）',
    pyRes.stdout ? 'ok' : 'fail',
    pyRes.stdout || '缺少 python3：启动/停止 profile 会失败',
    'sudo apt-get install -y python3',
  )
  add(
    'runtime-tmux',
    'tmux（profile 后台会话托管）',
    tmuxRes.stdout ? 'ok' : 'fail',
    tmuxRes.stdout || '缺少 tmux：启动 profile 后台服务会失败',
    'Ubuntu/Debian: sudo apt-get install -y tmux；麒麟/RHEL: yum install -y tmux',
  )
  add('runtime-node', 'Node 运行时', nodeRes.stdout ? 'ok' : 'fail', nodeRes.stdout || 'runtime/node/bin/node 不可用')

  const dshVersion = dshRes.stdout.split('\n').pop()
  const engines = readJson<any>(posix.join(paths.root, 'bundles', 'dsh-superagent', 'package.json'))?.engines?.dsh
  let dshStatus: 'ok' | 'fail' = dshVersion ? 'ok' : 'fail'
  let dshDetail = `DSH ${dshVersion || '?'}`
  if (dshVersion && engines) {
    const installed = dshVersion.replace(/^v/, '')
    const compatible = installed.startsWith('0.2.1')
    dshStatus = compatible ? 'ok' : 'fail'
    dshDetail += ` · 原型要求 engines.dsh ${engines}`
    if (!compatible) dshDetail += '（版本墙：原型钉 0.2.1 线，升级会让它坏掉）'
  }
  add('runtime-dsh', 'DSH CLI', dshStatus, dshDetail)
  const pnpmVersion = pnpmRes.stdout.split('\n').pop()?.trim() ?? ''
  add(
    'runtime-pnpm',
    '内置 pnpm（插件安装与构建依赖）',
    pnpmVersion ? 'ok' : 'fail',
    pnpmVersion ? `v${pnpmVersion.replace(/^v/, '')}` : '缺少内置 pnpm，请运行「一键初始化运行环境」',
  )
  const bundleLib = posix.join(paths.root, 'bundles', 'dsh-superagent', 'lib', 'index.js')
  add(
    'runtime-superagent-bundle',
    'DSH SuperAgent 插件产物',
    rtExists(bundleLib) ? 'ok' : 'fail',
    rtExists(bundleLib) ? '已拉取并构建（lib/index.js 就绪）' : '尚未拉取或构建，创建 profile 会失败',
    rtExists(bundleLib) ? undefined : '在「安装引导」页点击「一键初始化运行环境」自动构建',
  )
  const browserPath = findHeadlessBrowserExecutable()
  add(
    'runtime-browser',
    '无头浏览器（可选，助手截图依赖）',
    browserPath ? 'ok' : 'warn',
    browserPath || '未检测到 Chrome / Edge / Chromium（助手无头截图工具暂不可用）',
    browserPath ? undefined : 'Linux: sudo apt install -y chromium fonts-noto-cjk；或在初始化环境勾选「无头浏览器与中文字体」',
  )
  add(
    'runtime-git',
    'git',
    gitRes.stdout ? 'ok' : 'fail',
    gitRes.stdout || 'git 不可用',
    '需要 ≥ 2.32 才能读取 DSH 写的凭据配置',
  )
  const ghVersion = ghRes.stdout.split('\n')[0]
  add(
    'runtime-gh',
    'GitHub CLI',
    ghVersion ? 'ok' : usesGithub ? 'fail' : 'warn',
    ghVersion || (usesGithub ? 'GitHub Profile 需要 gh' : '未安装（当前 Profile 不使用 GitHub）'),
  )
  const larkVersion = larkRes.stdout.split('\n').pop() ?? ''
  add(
    'runtime-lark',
    '飞书 CLI',
    larkVersion ? 'ok' : 'warn',
    larkVersion || '未安装（只在启用飞书来源时需要）',
    '缺省可用 npm --global --prefix <运行根>/toolchain/lark 安装 @larksuite/cli',
  )
  const localAgents = localAgentsRes?.agents ?? []
  const failedAgentProbes = localAgents.filter((agent) => agent.probeFailed)
  const installedAgents = localAgents.filter((agent) => agent.available)
  const catalogStatus = failedAgentProbes.length ? 'warn' : 'ok'
  const catalogDetail = failedAgentProbes.length
    ? `${installedAgents.length} 款可用，${failedAgentProbes.length} 款检测失败（${failedAgentProbes
        .map((agent) => agent.name)
        .join('、')}）`
    : `已检测 ${localAgents.length} 款智能体，其中 ${installedAgents.length} 款已安装；可在执行器页面查看与安装`
  add(
    'runtime-agent-catalog',
    '本机智能体目录',
    catalogStatus,
    catalogDetail,
    failedAgentProbes.length ? '前往「执行器 → 本机智能体」重试检测失败的条目' : '前往「执行器 → 本机智能体」管理本机 CLI',
  )

  const loggedIn = /Logged in to \S+ account (\S+)/.exec(authRes.stdout + authRes.stderr)
  add(
    'gh-agent',
    '机器人 GitHub 身份',
    loggedIn ? 'ok' : usesGithub ? 'fail' : 'warn',
    loggedIn ? `已登录：${loggedIn[1]}` : usesGithub ? 'GitHub Profile 尚未登录' : '未配置 GitHub 身份（当前 Gitea Profile 不需要）',
    usesGithub ? '登录：bin/gh-agent auth login --hostname github.com --git-protocol https --web' : undefined,
  )

  /* ---------- shared model layer ---------- */
  const modelsPath = paths.modelsFile
  if (rtExists(modelsPath)) {
    const text = rtReadText(modelsPath)
    const provider = /agent-default-model[\s\S]*?provider:\s*(\S+)/.exec(text)?.[1]
    const model = /agent-default-model[\s\S]*?model:\s*(\S+)/.exec(text)?.[1]
    const providers = [...new Set([...text.matchAll(/^ {6}([a-z0-9-]+):$/gm)].map(m => m[1]))]
    add(
      'models-default',
      '共享默认模型',
      provider && model ? 'ok' : 'fail',
      provider && model ? `${provider} / ${model}` : 'models.patch.yml 里找不到默认模型',
    )
    add(
      'models-providers',
      'provider 定义',
      providers.length ? 'ok' : 'warn',
      `${providers.length} 个：${providers.join(', ')}`,
    )
    const envFile = paths.envFile
    const envKeys = rtExists(envFile)
      ? [...rtReadText(envFile).matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/gm)].map(m => m[1])
      : []
    const defaultProviderBlock = provider
      ? (new RegExp(`\\n {6}${provider}:[\\s\\S]*?(?=\\n {6}[a-z0-9-]+:|\\n[^ ]|$)`).exec(text)?.[0] ?? '')
      : ''
    const defaultKey = /apiKeyEnv:\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(defaultProviderBlock)?.[1]
    if (!defaultKey) {
      add('models-keys', '默认 provider 密钥', 'ok', `${provider} 走账号授权，不需要环境变量`)
    } else if (envKeys.includes(defaultKey)) {
      add('models-keys', '默认 provider 密钥', 'ok', `${provider} 需要 ${defaultKey}，env.local 已提供`)
    } else {
      add(
        'models-keys',
        '默认 provider 密钥',
        'fail',
        `${provider} 需要 ${defaultKey}，但 env.local 里没有——评估与执行都会失败`,
        `在 ${envFile} 里补上 ${defaultKey}=…`,
      )
    }
    const allKeys = [...new Set([...text.matchAll(/apiKeyEnv:\s*([A-Za-z_][A-Za-z0-9_]*)/g)].map(m => m[1]))]
    const missing = allKeys.filter(key => !envKeys.includes(key) && key !== defaultKey)
    if (missing.length) {
      add(
        'models-alternates',
        '备用 provider 密钥',
        'warn',
        `${missing.length} 个备用 provider 缺密钥：${missing.join(', ')}（不影响默认模型）`,
      )
    }
  } else {
    add('models-default', '共享默认模型', 'fail', 'models.patch.yml 不存在')
  }

  /* ---------- disk ---------- */
  if (rtExists(archiveDir)) {
    const mb = Math.round(Number((archiveSizeRes.stdout || '').split(/\s+/)[0] || 0) / 1024)
    add(
      'disk-archive',
      '归档体积',
      mb > 2048 ? 'warn' : 'ok',
      `${mb} MB`,
      mb > 2048 ? '归档超过 2GB，可在 _archive/removed-profiles 里清理' : undefined,
    )
  }
  const columns = (diskRes.stdout || '').split('\n')[1]?.split(/\s+/) ?? []
  const availGb = Number(columns[3] || 0) / 1048576
  add(
    'disk-free',
    '可用磁盘',
    availGb < 2 ? 'fail' : availGb < 10 ? 'warn' : 'ok',
    `${availGb.toFixed(1)} GB 可用`,
    availGb < 2 ? '磁盘空间不足，profile 可能写不进去' : undefined,
  )

  /* ---------- per profile ---------- */
  const profiles = listDir(profilesDir)
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()

  const orphans = profiles.filter(name => !rtExists(posix.join(projectsDir, name, 'project.json')))
  add(
    'orphan-profiles',
    '半删除的 profile',
    orphans.length ? 'fail' : 'ok',
    orphans.length ? `${orphans.join('、')}：有 profile 目录但缺 project.json，删除后重建即可` : '没有残留的 profile 目录',
  )

  {
    const repos = new Map<string, string[]>()
    const clones = new Map<string, string[]>()
    const portOwners = new Map<string, string[]>()
    const sourceScopeBuckets = new Map<
      string,
      {
        strategy: (typeof ALL_SOURCE_STRATEGIES)[number]
        identityRef: string
        chats: Map<string, string[]>
        broad: string[]
        direct: string[]
      }
    >()
    const ensureBucket = (strategy: (typeof ALL_SOURCE_STRATEGIES)[number], identityRef: string) => {
      const bucketKey = `${strategy.descriptor.id}:${identityRef}`
      let bucket = sourceScopeBuckets.get(bucketKey)
      if (!bucket) {
        bucket = { strategy, identityRef, chats: new Map(), broad: [], direct: [] }
        sourceScopeBuckets.set(bucketKey, bucket)
      }
      return bucket
    }
    const push = (map: Map<string, string[]>, value: string | undefined | null, name: string) => {
      if (!value) return
      const arr = map.get(value) ?? []
      arr.push(name)
      map.set(value, arr)
    }
    for (const name of profiles) {
      const project = readJson<any>(posix.join(projectsDir, name, 'project.json')) ?? {}
      const repository = readRepositoryRef(project)
      if (repository) push(repos, repositoryKey(repository.provider, repository.baseUrl, repository.repo), name)
      push(clones, project.clone, name)
      const overlay = posix.join(projectsDir, name, 'machine.patch.yml')
      const overlayText = rtExists(overlay) ? rtReadText(overlay) : ''
      if (overlayText) {
        const port = /port:\s*(\d+)/.exec(overlayText)?.[1]
        push(portOwners, port, name)
      }
      for (const strategy of ALL_SOURCE_STRATEGIES) {
        const escaped = strategy.descriptor.overlayId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const enabled = new RegExp(`- id:\\s*${escaped}\\s*\\n\\s*disabled:\\s*false`).test(overlayText)
        if (!enabled && !project[strategy.descriptor.id]) continue
        const scope = strategy.extractConflictScope(project)
        const bucket = ensureBucket(strategy, scope.identityRef || 'default')
        for (const chatId of scope.chatIds) {
          push(bucket.chats, chatId, name)
        }
        if (scope.broad) bucket.broad.push(name)
        if (scope.directMessages) bucket.direct.push(name)
      }
    }
    const dupes: string[] = []
    for (const [value, owners] of repos) if (owners.length > 1) dupes.push(`仓库 ${value}：${owners.join('、')}`)
    for (const bucket of sourceScopeBuckets.values()) {
      const { strategy, identityRef, chats, broad, direct } = bucket
      const idSuffix = identityRef !== 'default' ? `（${identityRef}）` : ''
      for (const [value, owners] of chats) {
        if (owners.length > 1) dupes.push(`${strategy.descriptor.chatConflictLabel}${idSuffix} ${value}：${owners.join('、')}`)
      }
      if (broad.length > 1) dupes.push(`「${strategy.descriptor.broadConflictLabel}${idSuffix}」被多个 profile 同时开启：${broad.join('、')}`)
      if (direct.length > 1) dupes.push(`「${strategy.descriptor.directConflictLabel}${idSuffix}」被多个 profile 同时开启：${direct.join('、')}`)
      const chatOwners = [...new Set([...chats.values()].flat())]
      if (broad.length && chatOwners.some(o => !broad.includes(o) || broad.length > 1)) {
        const combined = [...new Set([...broad, ...chatOwners])]
        if (combined.length > 1) {
          dupes.push(`「${strategy.descriptor.broadConflictLabel}${idSuffix}」与指定群重叠：${combined.join('、')}`)
        }
      }
    }
    for (const [value, owners] of clones) if (owners.length > 1) dupes.push(`clone ${value}：${owners.join('、')}`)
    for (const [value, owners] of portOwners) if (owners.length > 1) dupes.push(`端口 ${value}：${owners.join('、')}`)
    add(
      'scope-conflicts',
      '来源作用域冲突',
      dupes.length ? 'fail' : 'ok',
      dupes.length ? `多个 profile 抢同一资源：${dupes.join('；')}` : '每个 profile 独占仓库 / 群 / clone 目录',
    )
  }

  if (!options.perProfile) {
    add('profiles', 'profile 数量', profiles.length ? 'ok' : 'warn', profiles.join(', ') || '还没有 profile')
  }

  for (const name of profiles) {
    if (options.perProfile && options.only && name !== options.only) continue
    if (!options.perProfile) break
    const projectDir = posix.join(projectsDir, name)
    const overlayPath = posix.join(projectDir, 'machine.patch.yml')
    if (!rtExists(overlayPath)) {
      add(`p:${name}:overlay`, `${name} · 机器覆盖层`, 'fail', `${overlayPath} 不存在`)
      continue
    }
    const overlay = rtReadText(overlayPath)
    const port = Number(/^\s*port:\s*(\d+)/m.exec(overlay)?.[1])
    const stateDir = /^\s*stateDir:\s*(.+)$/m.exec(overlay)?.[1]?.trim()
    const sessionsDir = /session-persistence-jsonl[\s\S]*?root:\s*(.+)$/m.exec(overlay)?.[1]?.trim()
    const storagesDir = /storage-json[\s\S]*?root:\s*(.+)$/m.exec(overlay)?.[1]?.trim()
    const enabledStrategies = ALL_SOURCE_STRATEGIES.filter(s => {
      const escaped = s.descriptor.overlayId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(`- id:\\s*${escaped}\\s*\\n\\s*disabled:\\s*false`).test(overlay)
    })

    add(`p:${name}:port`, `${name} · 端口`, port ? 'ok' : 'fail', port ? String(port) : '覆盖层里没有端口')
    add(
      `p:${name}:statedir`,
      `${name} · 状态目录`,
      stateDir && rtExists(stateDir) ? 'ok' : 'fail',
      stateDir ? `${stateDir}${rtExists(stateDir) ? '' : ' （不存在）'}` : '未配置',
    )
    for (const [label, dir] of [
      ['会话目录', sessionsDir],
      ['工作区登记目录', storagesDir],
    ] as const) {
      if (!dir) continue
      add(
        `p:${name}:${label}`,
        `${name} · ${label}`,
        rtExists(dir) ? 'ok' : 'fail',
        `${dir}${rtExists(dir) ? '' : ' （不存在）'}`,
      )
    }

    const workerBin = stateDir ? posix.join(stateDir, 'worker-bin') : undefined
    const shims = workerBin ? listDir(workerBin).filter(e => e.isFile()).map(e => e.name) : []
    const project = readJson<any>(posix.join(projectDir, 'project.json')) ?? {}
    const repository = readRepositoryRef(project)
    if (repository) {
      const expectedHelper = repository.provider === 'gitea' ? 'gitea-api' : 'gh'
      add(
        `p:${name}:shims`,
        `${name} · 命令垫片`,
        shims.includes(expectedHelper) ? 'ok' : 'warn',
        shims.length ? `${shims.join(', ')}（预期 ${expectedHelper}）` : '没有 worker-bin（首次启动后生成）',
      )
    } else {
      add(`p:${name}:repo`, `${name} · 仓库配置`, 'fail', '缺少有效的仓库平台、站点或仓库名称')
    }

    const [diskUsed, client, access] = await Promise.all([
      stateDir ? du(stateDir, env) : Promise.resolve('?'),
      port ? management(port, logs).catch(() => undefined) : Promise.resolve(undefined),
      repository
        ? checkRepositoryAccess({
            provider: repository.provider,
            baseUrl: repository.baseUrl,
            repo: repository.repo,
            identityRef: repository.identityRef,
          }).catch(error => ({ ok: false, canPush: false, detail: String(error?.message ?? error) }))
        : Promise.resolve(null),
    ])

    add(`p:${name}:disk`, `${name} · 状态库体积`, 'ok', diskUsed)

    const state = client ? await client.get('state').catch(() => undefined) : undefined
    if (!state) {
      const busy = Boolean(port && listening.has(port))
      add(
        `p:${name}:service`,
        `${name} · 服务`,
        'fail',
        `端口 ${port ?? '?'} 的管理 API 没有响应${busy ? '（端口仍被监听：可能有残留进程）' : ''}`,
        busy ? `ss -ltnp | grep :${port}` : undefined,
      )
    } else {
      const runtimeState = state.health?.runtime?.state
      const sourceSummary = enabledStrategies
        .map(s => ` · ${s.descriptor.id}=${state.health?.[s.descriptor.id]?.state ?? '—'}`)
        .join('')
      add(
        `p:${name}:service`,
        `${name} · 服务`,
        runtimeState === 'ready' ? 'ok' : 'warn',
        `runtime=${runtimeState} · setup=${state.setup?.problem?.code ?? 'ok'} · ${repository?.provider ?? '代码库'}=${state.health?.github?.state ?? '—'}${sourceSummary}`,
      )
      const errors = Object.entries(state.errors ?? {})
      if (errors.length)
        add(`p:${name}:errors`, `${name} · 组件错误`, 'fail', errors.map(([k, v]) => `${k}: ${v}`).join('; '))
      if (!state.masterId) add(`p:${name}:master`, `${name} · 主会话`, 'warn', '没有 masterId')
    }

    if (repository) {
      if (access) {
        add(
          `p:${name}:repo`,
          `${name} · 仓库写权限`,
          access.canPush ? 'ok' : 'fail',
          `${repository.provider} ${repository.baseUrl} ${repository.repo} → ${access.detail}`,
          '检查平台身份与仓库写权限',
        )
      }
      const clone = project.clone
      if (clone) {
        add(
          `p:${name}:clone`,
          `${name} · 基线 clone`,
          rtExists(posix.join(clone, '.git')) ? 'ok' : 'fail',
          `${clone}${rtExists(posix.join(clone, '.git')) ? '' : ' （不存在）'}`,
        )
      }
    }

    for (const strategy of enabledStrategies) {
      strategy.extraDoctorCheck?.({ profile: name, runtimeHome: RUNTIME_HOME, add })
    }

    if (sessionsDir && rtExists(sessionsDir)) {
      const dangling = danglingSessionCwds(sessionsDir)
      add(
        `p:${name}:sessions`,
        `${name} · 会话目录一致性`,
        dangling.length ? 'warn' : 'ok',
        dangling.length ? `${dangling.length} 个会话的 cwd 目录已不存在（搬过目录？）` : '全部可解析',
      )
    }

    if (storagesDir) {
      const registry = readJson<any>(posix.join(storagesDir, 'workspace.json'))
      const wsPaths: string[] = Object.values(registry?.tables?.workspaces ?? {}).map((ws: any) => ws.path)
      const missing = wsPaths.filter(path => !rtExists(path))
      if (wsPaths.length) {
        add(
          `p:${name}:workspaces`,
          `${name} · 工作区登记`,
          missing.length ? 'warn' : 'ok',
          missing.length ? `指向已删目录：${missing.map(p => p.replace(runtime, '~')).join(', ')}` : `${wsPaths.length} 个工作区可解析`,
        )
      }
    }
  }

  const summary = {
    ok: checks.filter(c => c.status === 'ok').length,
    warn: checks.filter(c => c.status === 'warn').length,
    fail: checks.filter(c => c.status === 'fail').length,
  }
  return { checkedAt: new Date().toISOString(), summary, checks }
}
