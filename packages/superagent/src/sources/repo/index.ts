/** Unified repository source kind (`provider: 'github' | 'gitea' | ...`), strategy dispatch, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { GithubAccountsSchema } from '../../deployment.ts'
import { resolveBaseBranch } from '../../infra/base-branch.ts'
import { sameName } from '../../infra/text.ts'
import { FORGE_OPTIONS, normalizeForgeBaseUrl } from './provider.ts'
import { pollGiteaRound } from './gitea/index.ts'
import { pollGithubRound } from './github/index.ts'
import { githubLink, sendGithub } from './github/channel.ts'
import { githubThreadContext } from './github/read.ts'
import { repoThreadId, SOURCE } from './github/trigger.ts'
import { health, sourceContext, type Health, type SourceContext } from '../host.ts'
import type { Localized, SourceKind } from '../kind.ts'
import { pause } from '../poll.ts'
import { repoOriginOf, sameRepoOrigin, triggerOriginOf } from './identity.ts'

export const RepositoryConfigSchema = GithubAccountsSchema.extend({
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false),
  observePulls: z.boolean().default(false),
  observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false),
}).strict()

export type RepositoryConfig = z.infer<typeof RepositoryConfigSchema>

const OBSERVED = {
  issues: 'observeIssues',
  pulls: 'observePulls',
  comments: 'observeComments',
  ci: 'observeCi',
} as const
type Scope = keyof typeof OBSERVED

function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'pull') return 'pulls'
  return meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review' ? 'comments' : undefined
}

export const repositoryKind: SourceKind<RepositoryConfig> = {
  kind: SOURCE,
  title: { zh: '代码库', en: 'Repository' },
  description: {
    zh: '主代码托管平台（支持 GitHub / Gitea 等单选切换）；接收仓库通知、已订阅 Issue 与 PR 的讨论、CI 状态变化和 PR 合并关闭。',
    en: 'Primary Git hosting platform (GitHub / Gitea); receives notifications, discussion on subscribed Issues and PRs, CI changes, and PR merge or close.',
  },
  schema: RepositoryConfigSchema,
  fields: [
    {
      key: 'provider',
      type: 'select',
      label: { zh: '托管平台', en: 'Platform' },
      options: FORGE_OPTIONS.map(opt => ({ value: opt.value, label: opt.label })),
      hint: {
        zh: '单选当前仓库的代码托管平台（GitHub 或 Gitea）。切换并保存后重启 dsh-superagent。',
        en: 'Choose the Git hosting platform (GitHub or Gitea). Saving restarts dsh-superagent.',
      },
    },
    {
      key: 'repository',
      type: 'text',
      pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+',
      label: { zh: '监听的仓库', en: 'Repository' },
      hint: {
        zh: '写作 owner/name。这个来源接收这个仓库的通知和讨论；保存时检查智能体账号能否推送到它，然后重启 dsh-superagent。',
        en: 'Written owner/name. This Source receives the repository\'s notifications and discussion; saving checks that the agent account can push to it, then restarts dsh-superagent.',
      },
    },
    {
      key: 'cli',
      type: 'text',
      visibleWhen: { field: 'provider', equals: 'github' },
      label: { zh: 'GitHub CLI', en: 'GitHub CLI' },
      hint: {
        zh: '命令名或绝对路径（通常是用 GH_CONFIG_DIR 登录的 gh 包装脚本）。',
        en: 'Command name or absolute path to gh (usually a wrapper script with GH_CONFIG_DIR).',
      },
    },
    {
      key: 'baseUrl',
      type: 'text',
      visibleWhen: { field: 'provider', equals: 'gitea' },
      label: { zh: '平台地址', en: 'Host URL' },
      placeholder: { zh: 'https://git.example.com', en: 'https://git.example.com' },
      hint: { zh: 'Gitea 实例地址，例如 https://git.example.com。', en: 'Gitea instance URL, e.g. https://git.example.com.' },
    },
    {
      key: 'token',
      type: 'secret',
      visibleWhen: { field: 'provider', equals: 'gitea' },
      label: { zh: '访问令牌', en: 'Access Token' },
      placeholder: { zh: '输入具备仓库读写权限的 Personal Access Token', en: 'Enter Personal Access Token with repository read/write access' },
      hint: {
        zh: '具备仓库读写权限的 Personal Access Token。',
        en: 'Personal Access Token with repository read/write access.',
      },
    },
    {
      key: 'baseBranch',
      type: 'text',
      advanced: true,
      label: { zh: '基准分支', en: 'Base branch' },
      placeholder: { zh: '留空则沿用仓库默认分支（例如 dev）', en: 'Leave blank for repository default branch (e.g. dev)' },
      hint: {
        zh: 'PR 与分支 CI 检查的目标基准分支；也可以通过环境变量 DSH_SUPERAGENT_BASE_BRANCH 传入。留空则沿用仓库默认分支。',
        en: 'Target base branch for PRs and branch CI checks (can also be set via DSH_SUPERAGENT_BASE_BRANCH). Leave blank to use the repository default branch.',
      },
    },
    {
      key: 'pollSeconds',
      type: 'number',
      advanced: true,
      min: 60,
      max: 3600,
      label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' },
      hint: { zh: '平台要求更长间隔时以平台为准。', en: 'A longer interval requested by the platform wins.' },
    },
    {
      key: 'failuresBeforeError',
      type: 'number',
      advanced: true,
      min: 1,
      max: 20,
      label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' },
      hint: {
        zh: '单次网络中断会在下一次轮询时自动重试，不必报告。',
        en: 'A single network interruption is retried on the next poll and need not be reported.',
      },
    },
    {
      key: 'observeIssues',
      type: 'switch',
      label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: {
        zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。',
        en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.',
      },
    },
    {
      key: 'observePulls',
      type: 'switch',
      label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: {
        zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。',
        en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.',
      },
    },
    {
      key: 'observeComments',
      type: 'switch',
      label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: {
        zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选。',
        en: 'Comments and review comments on Issues and PRs that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.',
      },
    },
    {
      key: 'observeCi',
      type: 'switch',
      label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: {
        zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。',
        en: 'Failures of the default branch\'s CI, and its recovery, are received, and the Policy\'s admission table decides whether they become candidates.',
      },
    },
  ],
  scope: (trigger, config) => {
    const row = scopeOf(trigger.meta)
    const current = repoOriginOf(config)
    const incoming = triggerOriginOf({ ...trigger, source: trigger.source ?? SOURCE })
    // Legacy events need retained URL evidence; a source label alone never identifies a repository.
    const listened = incoming && sameRepoOrigin(incoming, current)
    if (!listened) return { listened: false, reason: 'repositoryOriginMismatch' }
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...(row ? { row } : {}) }
  },
  health: ['github'],
  channel: {
    allowed: (address, config) => {
      if (address.provider && address.provider !== config.provider) return false
      if (address.repository && config.repository && !sameName(address.repository, config.repository)) return false
      if (config.provider === 'gitea') {
        const origin = config.baseUrl ? normalizeForgeBaseUrl(config.baseUrl) : ''
        if (address.baseUrl && normalizeForgeBaseUrl(address.baseUrl) !== origin) return false
        if (!address.provider && (!address.url || !origin || !address.url.startsWith(origin))) return false
      }
      return true
    },
    send: sendGithub,
    link: githubLink,
  },
  threadContext: githubThreadContext,
  find: (query, config) => {
    const trimmed = query.trim()
    const numeric = /^#?(\d+)$/.exec(trimmed)?.[1]
    const urlMatch = /^(https?:\/\/[^\s)\]>]+)$/i.exec(trimmed)
    if (urlMatch) {
      try {
        const url = new URL(urlMatch[1]!)
        const origin = repoOriginOf(config ?? {})
        let pathname = url.pathname
        if (origin.provider === 'gitea') {
          const base = origin.baseUrl ? new URL(origin.baseUrl) : undefined
          const prefix = base?.pathname.replace(/\/$/, '') ?? ''
          if (!base || url.origin !== base.origin || !url.pathname.startsWith(`${prefix}/`)) return { threads: [], terms: [] }
          pathname = url.pathname.slice(prefix.length)
        } else if (url.origin !== 'https://github.com') return { threads: [], terms: [] }
        const number = /\/(?:pull|pulls|issues)\/(\d+)\/?$/i.exec(pathname)?.[1]
        const repoMatch = /^\/([^/]+\/[^/]+)\/(?:pull|pulls|issues)\/\d+\/?$/i.exec(pathname)
        const repoMatches = origin.provider === 'github' && !origin.repository
          ? true
          : sameName(repoMatch?.[1] ?? '', origin.repository ?? '')
        if (!number || !repoMatch || !repoMatches) return { threads: [], terms: [] }
        return { threads: [`${SOURCE}:${repoThreadId(Number(number), origin)}`], terms: [] }
      } catch { return { threads: [], terms: [] } }
    }
    return { threads: numeric ? [`${SOURCE}:${repoThreadId(Number(numeric), repoOriginOf(config ?? {}))}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9._-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9._-]+(\[bot\])?$/) }).strict()).optional(),
    }).strict(),
    fields: [
      {
        key: 'allowed',
        type: 'rows',
        label: { zh: '能发起工作的代码库账号', en: 'Repository accounts that may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9._\\-]+' }],
      },
      {
        key: 'bots',
        type: 'rows',
        label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
        hint: {
          zh: '名单里的机器人账号（例如 dependabot[bot]）的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收仓库里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。',
          en: 'A comment of a bot account on this list, such as dependabot[bot], becomes an inferred candidate for an assessment when the Source receives it: when it mentions the agent, or with Receive comments in the repository on. Such a comment never makes an explicit request or stops a ticket; other bots\' comments are not admitted.',
        },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9._\\-]+(\\[bot\\])?' }],
      },
    ],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = RepositoryConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({
        id,
        label,
        note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] },
      })
      return [
        row('issues', { zh: '新 Issue', en: 'New Issues' }),
        row('pulls', { zh: '新 PR', en: 'New pull requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        {
          id: 'ci',
          label: { zh: '默认分支的 CI', en: 'Default branch CI' },
          note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi },
        },
      ]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '智能体工作的仓库，写作 owner/name', en: 'The repository the agent works on, written owner/name' } },
      { key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', description: { zh: '智能体的仓库账号', en: 'The agent\'s repository account' } },
      { key: 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', description: { zh: '代码库提交邮箱', en: 'The commit email for repository commits' } },
      { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', description: { zh: '工单来源的 Issue 或 PR 编号；不是从代码库来时为空', en: 'Issue or PR number that started the ticket; empty otherwise' } },
      { key: 'DSH_SUPERAGENT_GITHUB_PR_HEAD', description: { zh: '工单来源 PR 的引用，写作 refs/pull/<n>/head', en: 'Pull request ref when started from a PR' } },
      { key: 'DSH_SUPERAGENT_GITEA_URL', description: { zh: 'Gitea 平台地址；仅在使用 Gitea 时有值', en: 'Gitea base URL when the repository platform is Gitea; empty otherwise' } },
      { key: 'DSH_SUPERAGENT_BASE_BRANCH', description: { zh: 'PR 与分支 CI 的目标基准分支；为空时沿用仓库默认分支', en: 'Target base branch for PRs and branch CI; empty means repository default branch' } },
    ],
    values: ({ deployment, trigger }) => {
      const number = trigger?.threads[0]?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      return {
        DSH_SUPERAGENT_GITHUB_REPOSITORY: deployment.repository,
        DSH_SUPERAGENT_GITHUB_ACCOUNT: deployment.github.login,
        DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: deployment.github.noreply,
        DSH_SUPERAGENT_GITHUB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITHUB_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/pull/${number}/head` : '',
        DSH_SUPERAGENT_GITEA_URL: deployment.provider === 'gitea' && deployment.gitea ? deployment.gitea.baseUrl : '',
        DSH_SUPERAGENT_BASE_BRANCH: resolveBaseBranch(deployment.baseBranch),
      }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment ? {
    cli: { zh: `当前账号 @${deployment.github.login}`, en: `Current account @${deployment.github.login}` },
  } : {},
}

export const name = 'dsh-superagent-github'
export const inject = ['orchestrator']

export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}

async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let interval = 60
  let failures = 0
  await ctx.ready
  if (!ctx.configured()) { ctx.report('github', health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<RepositoryConfig>(SOURCE)
    try {
      if (config) {
        interval = ctx.deployment.provider === 'gitea' && ctx.deployment.gitea
          ? await pollGiteaRound(ctx, signal)
          : await pollGithubRound(ctx, signal)
      } else {
        ctx.report('github', health('paused', 'sourceOff'))
      }
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('github', failed)
    }
    await pause(Math.max(interval, ctx.config<RepositoryConfig>(SOURCE)?.pollSeconds ?? 60) * 1000, signal)
  }
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(repositoryKind), 'github: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, repositoryKind)
    const controller = new AbortController()
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('github', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}

export {
  repositoryKind as githubKind,
  RepositoryConfigSchema as GithubConfigSchema,
  type RepositoryConfig as GithubConfig,
}
export { pollGithubRound, pollRound, pollTicketPulls, pollThreads, type Retry } from './github/index.ts'
export { commentTrigger, type GithubComment } from './github/trigger.ts'
