/** 发布配置与提示词共用的纯契约；本模块不执行 Git、创建 Release 或部署。 */
export interface ReleaseWorkflow {
  enabled: boolean
  developmentBranch: string
  releaseBranch: string
  versionStrategy: 'explicit' | 'patch'
  tagPattern: string
  checkCommands: string[]
  requireConfirmation: boolean
  createRelease: boolean
  createHistoryBranch: boolean
  historyBranchPattern: string
  mergeMode: 'manual' | 'pull-request'
}

/** 项目发布配置的统一 API 契约，前后端共同使用。 */
export interface ReleaseWorkflowView {
  override: ReleaseWorkflow | null
  templateId: string | null
  template: ReleaseWorkflow | null
  templateError?: string
  effective: ReleaseWorkflow
  preview: string
  revision: string
  prompt: { revision: number | null; status: 'synced' | 'outdated' | 'unavailable'; error?: string }
}

export const DEFAULT_RELEASE_WORKFLOW: ReleaseWorkflow = {
  enabled: false,
  developmentBranch: 'dev',
  releaseBranch: 'master',
  versionStrategy: 'explicit',
  tagPattern: 'v{version}',
  checkCommands: [],
  requireConfirmation: true,
  createRelease: true,
  createHistoryBranch: true,
  historyBranchPattern: 'history/{version}',
  mergeMode: 'pull-request',
}

const START = '<!-- dsh-sam:release-workflow:start -->'
const END = '<!-- dsh-sam:release-workflow:end -->'
const MAX_REF = 200
const fields = new Set(Object.keys(DEFAULT_RELEASE_WORKFLOW))

function fail(field: string, reason: string): never {
  throw new Error(`发布流程 ${field}：${reason}`)
}

function refName(value: unknown, field: string): string {
  if (typeof value !== 'string') return fail(field, '必须是字符串')
  const text = value.trim()
  if (
    !text ||
    text === 'HEAD' ||
    text.length > MAX_REF ||
    !/^[A-Za-z0-9_./-]+$/.test(text) ||
    text.startsWith('-') ||
    text.endsWith('.') ||
    text.includes('..') ||
    text.includes('//') ||
    text.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock')) ||
    text.startsWith('refs/')
  ) {
    return fail(field, `必须是合法的短 Git 引用名（最多 ${MAX_REF} 字符，不使用 refs/ 前缀）`)
  }
  return text
}

function pattern(value: unknown, field: string): string {
  if (typeof value !== 'string') return fail(field, '必须是字符串')
  const text = value.trim()
  if (
    text.length > MAX_REF ||
    text.split('{version}').length !== 2 ||
    /[{}]/.test(text.replace('{version}', ''))
  ) {
    return fail(field, `必须且只能包含一个 {version}，最多 ${MAX_REF} 字符`)
  }
  refName(text.replace('{version}', '1.2.3'), field)
  return text
}

/** 缺失字段沿用默认；旧记录不自动启用，显式错误类型与引用名拒绝保存。 */
export function normalizeReleaseWorkflow(raw: unknown, fallbackDevelopmentBranch?: string): ReleaseWorkflow {
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    return fail('配置', '必须是对象')
  }
  const input = (raw ?? {}) as Record<string, unknown>
  for (const key of Object.keys(input)) if (!fields.has(key)) fail(key, '未知字段')
  const take = (key: keyof ReleaseWorkflow): unknown =>
    Object.hasOwn(input, key) ? input[key] : DEFAULT_RELEASE_WORKFLOW[key]
  const boolean = (key: keyof ReleaseWorkflow): boolean => {
    const value = take(key)
    return typeof value === 'boolean' ? value : fail(key, '必须是布尔值')
  }
  const fallback = fallbackDevelopmentBranch?.trim()
  const developmentBranch = refName(
    Object.hasOwn(input, 'developmentBranch')
      ? input.developmentBranch
      : fallback && fallback !== 'HEAD'
        ? fallback
        : DEFAULT_RELEASE_WORKFLOW.developmentBranch,
    'developmentBranch',
  )
  const releaseBranch = refName(take('releaseBranch'), 'releaseBranch')
  const enabled = boolean('enabled')
  if (enabled && developmentBranch === releaseBranch) fail('releaseBranch', '必须与开发分支不同')
  const versionStrategy = take('versionStrategy')
  if (versionStrategy !== 'explicit' && versionStrategy !== 'patch')
    fail('versionStrategy', '仅支持 explicit 或 patch')
  const mergeMode = take('mergeMode')
  if (mergeMode !== 'manual' && mergeMode !== 'pull-request')
    fail('mergeMode', '仅支持 manual 或 pull-request')
  const commands = take('checkCommands')
  if (!Array.isArray(commands) || commands.length > 20) fail('checkCommands', '必须是最多 20 项的命令数组')
  const checkCommands = commands.map((command: unknown) => {
    if (
      typeof command !== 'string' ||
      !command.trim() ||
      command.length > 2000 ||
      Array.from(command).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    ) {
      return fail('checkCommands', '每项必须是非空单行命令，最多 2000 字符，不含控制字符')
    }
    return command.trim()
  })
  const tagPattern = pattern(take('tagPattern'), 'tagPattern')
  const historyBranchPattern = pattern(take('historyBranchPattern'), 'historyBranchPattern')
  if ([developmentBranch, releaseBranch].includes(historyBranchPattern.replace('{version}', '1.2.3'))) {
    fail('historyBranchPattern', '不能覆盖开发或发布分支')
  }
  return {
    enabled,
    developmentBranch,
    releaseBranch,
    versionStrategy,
    tagPattern,
    checkCommands,
    requireConfirmation: boolean('requireConfirmation'),
    createRelease: boolean('createRelease'),
    createHistoryBranch: boolean('createHistoryBranch'),
    historyBranchPattern,
    mergeMode,
  }
}

/** 渲染给现有编排器与 Worker 的交付规则；规则不构成新的执行器或独立授权。 */
export function renderReleaseWorkflow(config: ReleaseWorkflow): string {
  const workflow = normalizeReleaseWorkflow(config)
  if (!workflow.enabled) return ''
  const checks = workflow.checkCommands.length
    ? `依次在目标仓库运行下列检查，记录命令、退出码及结果：\n${workflow.checkCommands.map((command) => `    ${command}`).join('\n')}`
    : '未配置检查命令不代表跳过质量验证；根据项目现有要求执行必要检查并记录结果。'
  const version =
    workflow.versionStrategy === 'explicit'
      ? '版本号必须由原始请求明确给出；缺失时先询问，不猜测版本。'
      : '仅在请求未明确版本时，依据同一仓库最新正式远端版本提出补丁号递增候选；先核实版本来源，无法确定时询问，不根据本地过期 tag 猜测。'
  const confirm = workflow.requireConfirmation
    ? '任何合并、推送发布引用或创建 Release 前，展示版本号、开发源 SHA、发布候选 SHA、目标分支、tag、检查结果和待执行动作；取得明确人类确认。确认必须绑定该版本与这些 SHA，SHA 或版本变化后重新检查并重新确认。'
    : '不额外要求本规则的确认步骤，但原请求、项目策略或平台审批要求的确认仍必须满足；配置本身不授权合并或推送。'
  const merge =
    workflow.mergeMode === 'pull-request'
      ? `发布通过从 ${workflow.developmentBranch} 到 ${workflow.releaseBranch} 的独立发布 PR 推进；这是日常开发 PR 以开发分支为 base 之外的显式发布路径。先检查平台、权限及运行时 base 限制；若限制阻止创建发布 PR，停止并交由人类处理，不绕过 shim、不修改配置来提权。不得省略 base 将创建到开发分支的 PR 当成发布 PR，不得直接推送发布分支、更换原生 API 或临时修改 source/环境变量绕过限制。通过 IM 报告待人工合并的源、目标、确定 SHA 与检查结果；核实远端发布分支前不得 tag 或创建 Release。创建 PR 不等于允许合并，合并仍需已有明确授权及所有审查门禁。`
      : `准备 ${workflow.developmentBranch} 到 ${workflow.releaseBranch} 的候选差异、固定 SHA 与手工合并说明，等待人类执行合并；不自行合并。合并后核对远端实际 SHA，再继续已获授权的步骤。`
  return [
    '发布流程规则（独立于日常开发规则）：仅在明确的发布请求与既有授权范围内适用；平常仍按开发分支规则工作。未明确请求发布时不得自行进入本流程。总管负责协调，工单主 Worker 负责核验与最终发布步骤；子 agent 可委派准备和检查，但不能假定继承此规则，不得凭转述扩大授权。',
    `1. 重新读取原始 IM/来源消息及其后续回复，核对用户、仓库、版本、发布范围与停止要求；转述或模型推测不构成发布授权。${version}`,
    `2. 核对唯一仓库 origin 和当前远端 ${workflow.developmentBranch}、${workflow.releaseBranch}，基于明确完整提交 SHA 准备候选。记录开发源 SHA、发布候选 SHA 以及检查对应 SHA；不把浮动分支名或进程成功当作验收结果。`,
    `3. ${checks}\n任一检查失败、结果缺失或候选 SHA 变化都停止发布；修复后重新验证，不忽略失败继续。`,
    `4. ${confirm}`,
    `5. ${merge} 合并后的发布 SHA 必须与已检查、已确认的候选一致；不一致时停止并重新检查和确认。不得擅自扩大权限、绕过 Review Gate、强推或修改受保护分支。`,
    `6. 按 ${workflow.tagPattern} 将 {version} 替换为已确定版本，在核实后的发布 SHA 上创建 tag；先查询远端同名 tag（核对其最终提交）。已存在且相同则记录已完成，指向不同 SHA 时停止，绝不覆盖、删除或强推已有 tag。推送只限明确获准的引用。`,
    workflow.createRelease
      ? '7. 在 tag 已存在于远端且指向正确 SHA 后，按仓库实际平台创建 Release，关联该 tag 并填写已验证变更与检查结果。Release 是平台发布记录，创建 tag 本身不等于创建 Release；已存在 Release 时先核对，不重复创建。'
      : '7. 本流程不创建平台 Release；完成 tag 不代表已经创建 Release，在回报中明确区分。',
    workflow.createHistoryBranch
      ? `8. 发布完成后按 ${workflow.historyBranchPattern} 创建历史版本分支，将 {version} 替换为该版本，指向同一已发布 SHA；先核对远端，同名不同 SHA 时停止，不覆盖已有分支。`
      : '8. 本流程不创建历史版本分支。',
    '9. 中断或重试先向远端对账 PR 状态、合并 SHA、tag、Release 与历史分支，记录每项已完成事实，只续做缺失且仍获授权的步骤；不得凭本地缓存重复合并或发布。',
    '10. 最后回读远端并报告版本、发布 SHA、tag、Release/PR 链接及检查和历史分支状态。tag 与平台 Release 均不等于部署：未明确授权的部署、生产切换、安装升级或迁移不执行，也不报告为已部署。',
  ].join('\n\n')
}

function managedRange(current: string): { start: number; end: number } | null {
  const start = current.indexOf(START)
  const end = current.indexOf(END)
  if (start < 0 && end < 0) return null
  if (
    start < 0 ||
    end < start ||
    current.indexOf(START, start + START.length) >= 0 ||
    current.indexOf(END, end + END.length) >= 0
  ) {
    throw new Error('发布规则标记不完整或重复，请先修正后再保存')
  }
  return { start, end: end + END.length }
}

/** 只提取发布 managed 段；无标记返回 null，保留其它提示词原文。 */
export function extractManagedReleaseSection(current: string): string | null {
  const range = managedRange(current)
  return range ? current.slice(range.start + START.length, range.end - END.length).trim() : null
}

/** 替换或移除独立发布段；其它手工、开发和 template-delivery 段逐字保留。 */
export function applyManagedReleaseSection(current: string, managedText: string): string {
  const range = managedRange(current)
  const text = managedText.trim()
  if (text.includes(START) || text.includes(END)) throw new Error('发布正文不能包含 managed 标记')
  const block = text ? `${START}\n${text}\n${END}` : ''
  if (range) return current.slice(0, range.start) + block + current.slice(range.end)
  if (!block) return current
  return current
    ? `${current}${current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n'}${block}`
    : block
}
