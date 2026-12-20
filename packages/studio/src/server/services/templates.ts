import { posix } from 'node:path'
import type { ProfileWorkspaceLayout, WorkflowTemplate } from '../../shared/types.js'
import { normalizeReleaseWorkflow } from '../../shared/release-workflow.js'
import { PATHS } from '../infra/exec.js'
import { rtExists, rtListDir, rtMkdir, rtReadJson, rtRemoveFileSync, rtWriteText } from '../infra/runtime.js'

const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const DELIVERY_START = '<!-- dsh-sam:template-delivery:start -->'
const DELIVERY_END = '<!-- dsh-sam:template-delivery:end -->'

export function shellQuote(value: string): string {
  const s = String(value ?? '')
  if (/[\0\r\n]/.test(s)) {
    throw new Error('路径或命令参数包含非法控制字符')
  }
  return `'${s.replace(/'/g, `'\\''`)}'`
}

export function assertSafeClonePath(raw: string): string {
  const clean = String(raw ?? '').trim()
  if (/[\0\r\n]/.test(clean)) {
    throw new Error('本地仓库目录包含非法控制字符')
  }
  if (!clean.startsWith('/') || clean.split('/').includes('..')) {
    throw new Error('本地仓库目录必须是以 / 开头的绝对路径且不能包含 ..')
  }
  return clean
}

export const BUILTIN_TEMPLATES: WorkflowTemplate[] = [
  {
    id: 'github-flow',
    name: 'GitHub Flow 默认主干流',
    description: '基于仓库默认分支创建 agent/<name> 特性分支，完成后直接提 PR 合回默认分支。',
    builtin: true,
    releaseWorkflow: normalizeReleaseWorkflow(undefined),
    workflow: {
      baseBranch: '',
      branchPrefix: 'agent',
      linkNodeModules: false,
    },
    executorDefaults: {
      reviewGate: false,
    },
    promptOverrides: {
      delivery: '',
    },
    skills: [],
    mcps: [],
  },
  {
    id: 'gitflow-dev',
    name: 'Gitflow 双分支研发流',
    description: '基于 dev 分支拉取 feature 分支，日常开发与修复 PR 合入 dev；显式发布另按独立发布规则。',
    builtin: true,
    releaseWorkflow: normalizeReleaseWorkflow(undefined, 'dev'),
    workflow: {
      baseBranch: 'dev',
      branchPrefix: 'feature',
      linkNodeModules: false,
    },
    executorDefaults: {
      reviewGate: false,
    },
    promptOverrides: {
      delivery:
        '日常开发分支约束（优先级高于下文通用示例）：日常功能与修复分支基于 origin/{{baseBranch}} 创建（分支前缀 {{branchPrefix}}），日常开发 PR 的 base 必须为 {{baseBranch}}（由运行时 DSH_SUPERAGENT_BASE_BRANCH / source:github.config.baseBranch 约束），不得直接向 main/master 开发或合并。显式发布仅按独立 release-workflow 段及人类授权推进；缺失该段不授权向发布分支合并，发布规则也不豁免运行时限制。',
    },
    skills: [],
    mcps: [],
  },
  {
    id: 'gitflow-strict',
    name: 'Gitflow 严格验收流（含 Review Gate）',
    description:
      '基于 dev 分支开发且默认开启总管前置验收（reviewGate: true），适合对发布与合并质量要求高的仓库。',
    builtin: true,
    releaseWorkflow: normalizeReleaseWorkflow(undefined, 'dev'),
    workflow: {
      baseBranch: 'dev',
      branchPrefix: 'feature',
      linkNodeModules: false,
    },
    executorDefaults: {
      reviewGate: true,
    },
    promptOverrides: {
      delivery:
        '日常开发分支约束（优先级高于下文通用示例）：日常功能与修复分支基于 origin/{{baseBranch}} 创建（分支前缀 {{branchPrefix}}），日常开发 PR 的 base 必须为 {{baseBranch}}（由运行时 DSH_SUPERAGENT_BASE_BRANCH / source:github.config.baseBranch 约束），不得直接向 main/master 开发或合并；完成自测并附清晰变更说明后等待 Review Gate 验收。显式发布仅按独立 release-workflow 段及人类授权推进；缺失该段不授权向发布分支合并，发布规则也不豁免运行时限制。',
    },
    skills: [],
    mcps: [],
  },
]

const BUILTIN_MAP = new Map(BUILTIN_TEMPLATES.map((t) => [t.id, t]))

export function assertValidTemplateId(raw: string): string {
  const clean = String(raw ?? '').trim()
  if (!TEMPLATE_ID_RE.test(clean)) {
    throw new Error('模板 ID 仅支持小写字母、数字、- 和 _，且以小写字母或数字开头（最多 64 位）')
  }
  return clean
}

function normalizeTemplate(raw: Partial<WorkflowTemplate> & { id: string }): WorkflowTemplate {
  const id = assertValidTemplateId(raw.id)
  const name = String(raw.name ?? '').trim() || id
  const description = String(raw.description ?? '').trim()
  const baseBranch = String(raw.workflow?.baseBranch ?? '').trim()
  const branchPrefix = String(raw.workflow?.branchPrefix ?? 'agent').trim() || 'agent'
  if (!/^[A-Za-z0-9._/-]+$/.test(branchPrefix) || branchPrefix.includes('..')) {
    throw new Error('分支前缀格式不合法（支持字母、数字、.、_、-、/）')
  }
  if (baseBranch && (!/^[A-Za-z0-9._/-]+$/.test(baseBranch) || baseBranch.includes('..'))) {
    throw new Error('基准分支格式不合法')
  }
  return {
    id,
    name,
    description,
    builtin: BUILTIN_MAP.has(id) ? true : Boolean(raw.builtin),
    releaseWorkflow: normalizeReleaseWorkflow(raw.releaseWorkflow, baseBranch),
    workflow: {
      baseBranch,
      branchPrefix: branchPrefix.replace(/\/+$/, ''),
      linkNodeModules: Boolean(raw.workflow?.linkNodeModules),
    },
    executorDefaults: {
      reviewGate: Boolean(raw.executorDefaults?.reviewGate),
    },
    promptOverrides: {
      delivery: String(raw.promptOverrides?.delivery ?? '').trim(),
    },
    skills: Array.isArray(raw.skills)
      ? [...new Set(raw.skills.map((s) => String(s).trim()).filter(Boolean))]
      : [],
    mcps: Array.isArray(raw.mcps) ? [...new Set(raw.mcps.map((m) => String(m).trim()).filter(Boolean))] : [],
  }
}

export function listTemplates(): WorkflowTemplate[] {
  rtMkdir(PATHS.templatesDir)
  const customMap = new Map<string, WorkflowTemplate>()
  for (const entry of rtListDir(PATHS.templatesDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const data = rtReadJson<WorkflowTemplate>(posix.join(PATHS.templatesDir, entry.name))
    if (!data?.id) continue
    try {
      const normalized = normalizeTemplate(data)
      customMap.set(normalized.id, { ...normalized, builtin: BUILTIN_MAP.has(normalized.id) })
    } catch {
      /* ignore malformed custom template */
    }
  }
  const result: WorkflowTemplate[] = []
  for (const builtin of BUILTIN_TEMPLATES) {
    result.push(customMap.get(builtin.id) ?? builtin)
    customMap.delete(builtin.id)
  }
  for (const custom of [...customMap.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    result.push(custom)
  }
  return result
}

export function getTemplate(id: string): WorkflowTemplate {
  const clean = assertValidTemplateId(id)
  const found = listTemplates().find((t) => t.id === clean)
  if (!found) throw new Error(`工作流模板 ${clean} 不存在`)
  return found
}

export function saveTemplate(
  input: Partial<WorkflowTemplate> & { id: string },
  options: { knownSkillIds?: Iterable<string>; knownMcpIds?: Iterable<string> } = {},
): WorkflowTemplate {
  const normalized = normalizeTemplate(input)
  if (BUILTIN_MAP.has(normalized.id)) {
    throw new Error(`「${normalized.id}」为系统内置预置模板，不允许修改或覆盖；请使用「复制」创建自定义模板`)
  }
  if (options.knownSkillIds && normalized.skills.length) {
    const known = new Set(options.knownSkillIds)
    const missing = normalized.skills.filter((id) => !known.has(id))
    if (missing.length) {
      throw new Error(`模板引用的技能不存在：${missing.join('、')}，请先在「技能库」中添加`)
    }
  }
  if (options.knownMcpIds && normalized.mcps?.length) {
    const knownMcps = new Set(options.knownMcpIds)
    const missingMcps = normalized.mcps.filter((id) => !knownMcps.has(id))
    if (missingMcps.length) {
      throw new Error(`模板引用的 MCP 服务不存在：${missingMcps.join('、')}，请先在「MCP 服务」中添加`)
    }
  }
  rtMkdir(PATHS.templatesDir)
  rtWriteText(
    posix.join(PATHS.templatesDir, `${normalized.id}.json`),
    `${JSON.stringify({ ...normalized, builtin: false }, null, 2)}\n`,
  )
  return getTemplate(normalized.id)
}

export function deleteTemplate(id: string): { deleted: string } {
  const clean = assertValidTemplateId(id)
  if (BUILTIN_MAP.has(clean)) {
    throw new Error('内置预置模板不可删除（可复制新建自定义模板）')
  }
  const file = posix.join(PATHS.templatesDir, `${clean}.json`)
  if (!rtExists(file)) throw new Error(`工作流模板 ${clean} 不存在`)
  rtRemoveFileSync(file)
  return { deleted: clean }
}

export function batchDeleteTemplates(ids: string[]): { deleted: string[]; skippedBuiltins: string[] } {
  const cleanIds = [...new Set(ids.map((id) => assertValidTemplateId(id)))]
  const deleted: string[] = []
  const skippedBuiltins: string[] = []
  for (const id of cleanIds) {
    if (BUILTIN_MAP.has(id)) {
      skippedBuiltins.push(id)
      continue
    }
    const file = posix.join(PATHS.templatesDir, `${id}.json`)
    if (rtExists(file)) {
      rtRemoveFileSync(file)
      deleted.push(id)
    }
  }
  return { deleted, skippedBuiltins }
}

export function renderDeliveryPrompt(
  templateText: string | undefined,
  vars: { baseBranch: string; branchPrefix: string },
): string {
  const text = String(templateText ?? '').trim()
  if (!text) return ''
  const resolvedBase = vars.baseBranch.trim() || 'HEAD'
  return text
    .replace(/\{\{\s*baseBranch\s*\}\}/g, resolvedBase)
    .replace(/\{\{\s*branchPrefix\s*\}\}/g, vars.branchPrefix.trim() || 'agent')
}

export function applyManagedDeliverySection(currentDelivery: string, managedText: string): string {
  const raw = String(currentDelivery ?? '')
  const trimmedManaged = String(managedText ?? '').trim()
  const blockRe = new RegExp(
    `${DELIVERY_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${DELIVERY_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
    'g',
  )
  const stripped = raw
    .replace(blockRe, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!trimmedManaged) return stripped
  const managedBlock = `${DELIVERY_START}\n${trimmedManaged}\n${DELIVERY_END}`
  return stripped ? `${managedBlock}\n\n${stripped}` : managedBlock
}

export function buildPrepareCommand(options: {
  profileName: string
  cloneDir: string
  repoUrl: string
  baseBranch: string
  branchPrefix: string
  linkNodeModules: boolean
  workspace: ProfileWorkspaceLayout
}): string {
  const branchExpr = options.baseBranch.trim() || 'HEAD'
  if (/[\0\r\n]/.test(branchExpr)) throw new Error('基准分支包含非法字符')
  const prefix = options.branchPrefix.trim().replace(/\/+$/, '') || 'agent'
  if (/[\0\r\n]/.test(prefix)) throw new Error('分支前缀包含非法字符')
  const clone = assertSafeClonePath(options.cloneDir)
  const fetchUrl = options.repoUrl.trim()
  const linkFlag = options.linkNodeModules ? ' --link-node-modules' : ''
  const workspaceFlags = ` --skill-dir ${shellQuote(options.workspace.skillDirectory)} --mcp-layout ${shellQuote(options.workspace.mcp)}`
  const helper =
    `${shellQuote(`${PATHS.bin}/prepare-profile-workspace`)} ` +
    `--profile ${shellQuote(options.profileName)} --dir "$DSH_SUPERAGENT_DIR"${workspaceFlags}${linkFlag}`
  return `git -C ${shellQuote(clone)} fetch --no-tags ${shellQuote(fetchUrl)} "\${DSH_SUPERAGENT_GITHUB_PR_HEAD:-${branchExpr}}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" && git -C ${shellQuote(clone)} worktree add -b "${prefix}/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" && ${helper}`
}
