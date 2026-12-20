import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join, posix } from 'node:path'
import { IS_WIN_HOST, WSL_INFO, rtExecSync, rtExists, rtIsSymlink, rtReadText } from '../../../infra/runtime.js'

export type BundleOperation = 'ensure' | 'prepare' | 'activate' | 'commit' | 'rollback' | 'check' | 'idle' | 'verify'
export interface BundleContext {
  packageRoot: string
  runtimeRoot: string
}
export type BundleTransactionPhase = 'preparing' | 'prepared' | 'activated' | 'committing' | 'restoring'
export interface BundleJournal {
  schema: number
  id: string
  phase: BundleTransactionPhase
  oldExists: boolean
  target: unknown
}

const JOURNAL = '.dsh-superagent-bundle.transaction.json'

function toRuntimePath(hostPath: string): string {
  if (!IS_WIN_HOST) return hostPath
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(hostPath)
  if (drive) return `/mnt/${drive[1]!.toLowerCase()}/${drive[2]!.replace(/\\/g, '/')}`
  return hostPath.replace(/\\/g, '/')
}

export function hasBundledRuntime(packageRoot: string): boolean {
  const archive = join(packageRoot, 'runtime', 'dsh-superagent.tar.gz')
  const manifest = join(packageRoot, 'runtime', 'dsh-superagent.manifest.json')
  const installer = join(packageRoot, 'scripts', 'install-bundled-superagent.sh')
  return [archive, manifest, installer].every((path) => existsSync(path) && lstatSync(path).isFile())
}

function installerPath(context: BundleContext, toolRoot = context.packageRoot): string {
  const path = join(toolRoot, 'scripts', 'install-bundled-superagent.sh')
  if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error('当前启动包缺少 SuperAgent 随包事务安装器')
  return toRuntimePath(path)
}

export function runBundleOperation(
  context: BundleContext,
  packageRoot: string | undefined,
  transaction: string | undefined,
  operation: BundleOperation,
  toolRoot = context.packageRoot,
): void {
  if (!context.runtimeRoot) throw new Error('缺少 Studio 运行根，不能安全切换随包 SuperAgent')
  const args = [installerPath(context, toolRoot), '--root', toRuntimePath(context.runtimeRoot)]
  if (packageRoot) args.push('--package', toRuntimePath(packageRoot))
  const requiresTransaction = ['prepare', 'activate', 'commit', 'rollback'].includes(operation)
  if (requiresTransaction && (!transaction || !/^[a-zA-Z0-9-]{1,80}$/.test(transaction))) {
    throw new Error('Studio 随包事务标识无效')
  }
  if (transaction) {
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(transaction)) throw new Error('Studio 随包事务标识无效')
    args.push('--transaction', transaction)
  }
  if (operation !== 'ensure') args.push(`--${operation}`)
  try {
    rtExecSync('bash', args, { timeout: 180_000, maxBuffer: 2 * 1024 * 1024 })
  } catch (error: any) {
    const detail = String(error?.stderr || error?.message || error).replace(/\s+/g, ' ').trim()
    throw new Error(`Studio 内置 SuperAgent ${operation} 失败：${detail.slice(-1000)}`)
  }
}

export function readBundleTransaction(context: BundleContext): BundleJournal | null {
  if (!context.runtimeRoot) return null
  const path = posix.join(toRuntimePath(context.runtimeRoot), 'state', JOURNAL)
  if (rtIsSymlink(path)) throw new Error('Studio 内置 SuperAgent 事务记录不能是符号链接')
  if (!rtExists(path)) return null
  let value: BundleJournal
  try {
    value = JSON.parse(rtReadText(path)) as BundleJournal
  } catch {
    throw new Error('Studio 内置 SuperAgent 事务记录损坏，拒绝启动并保留现场')
  }
  if (!value || value.schema !== 1 || !/^[a-zA-Z0-9-]{1,80}$/.test(value.id) ||
      !['preparing', 'prepared', 'activated', 'committing', 'restoring'].includes(value.phase) ||
      typeof value.oldExists !== 'boolean' || !value.target || typeof value.target !== 'object') {
    throw new Error('Studio 内置 SuperAgent 事务记录损坏，拒绝启动并保留现场')
  }
  return value
}

export function recoverBundleTransaction(
  context: BundleContext,
  packageRoot: string | undefined,
  transaction: string,
  commit: boolean,
  toolRoot = context.packageRoot,
): void {
  const journal = readBundleTransaction(context)
  if (!journal) return
  if (journal.id !== transaction) throw new Error('存在不属于当前 Studio 更新的 SuperAgent 切换事务')
  if (commit && !['activated', 'committing'].includes(journal.phase)) {
    throw new Error('Studio 内置 SuperAgent 尚未激活，不能提交事务')
  }
  if (!commit && journal.phase === 'committing') {
    throw new Error('Studio 内置 SuperAgent 事务已进入提交阶段，不能再回滚')
  }
  // 回滚或提交前再次确认 Profile 未运行且未配置自动恢复；Studio绝不代替用户停止 Profile。
  runBundleOperation(context, packageRoot, transaction, 'idle', toolRoot)
  runBundleOperation(context, packageRoot, transaction, commit ? 'commit' : 'rollback', toolRoot)
}

/** 启动时让受管运行包与当前 Studio 版本匹配；目录交换始终采用可恢复事务。 */
export function ensureStudioBundle(
  context: BundleContext,
  packageRoot = context.packageRoot,
  toolRoot = context.packageRoot,
): void {
  if (IS_WIN_HOST && !WSL_INFO.available) return
  if (!hasBundledRuntime(packageRoot)) return
  const pending = readBundleTransaction(context)
  if (pending) {
    let ownStartup = false
    if (/^startup-[0-9a-f-]{36}$/.test(pending.id)) {
      const manifest = JSON.parse(readFileSync(join(packageRoot, 'runtime', 'dsh-superagent.manifest.json'), 'utf8'))
      ownStartup = isDeepStrictEqual(pending.target, manifest)
    }
    if (!ownStartup)
      throw new Error(`Studio 内置 SuperAgent 存在未完成事务 ${pending.id}（${pending.phase}），必须由 Studio 更新恢复`)
    // 仅恢复本安装器创建且清单完全相同的启动事务；保留原 ID，不猜测其他更新的归属。
    recoverBundleTransaction(context, packageRoot, pending.id, pending.phase === 'committing', toolRoot)
  }
  try {
    runBundleOperation(context, packageRoot, undefined, 'check', toolRoot)
    return
  } catch {
    // 没有未决事务时，缺失或不匹配的受管运行包进入安全的事务路径；非受管旧目录会被拒绝覆盖。
  }
  const transaction = `startup-${randomUUID()}`
  try {
    runBundleOperation(context, packageRoot, transaction, 'prepare', toolRoot)
    runBundleOperation(context, packageRoot, transaction, 'activate', toolRoot)
    runBundleOperation(context, packageRoot, transaction, 'check', toolRoot)
    runBundleOperation(context, packageRoot, transaction, 'commit', toolRoot)
  } catch (error: any) {
    const pending = readBundleTransaction(context)
    if (!pending) {
      // commit 的 journal 已删除时只允许验证新运行包，不能再回滚到旧版本。
      runBundleOperation(context, packageRoot, undefined, 'check', toolRoot)
      return
    }
    if (pending.id === transaction && pending.phase === 'committing')
      throw new Error(`${error?.message ?? error}；事务已进入提交阶段，请用同一 Studio 入口重试启动`)
    try {
      recoverBundleTransaction(context, packageRoot, transaction, false, toolRoot)
    } catch (rollbackError: any) {
      throw new Error(`${error?.message ?? error}；运行包恢复失败：${rollbackError?.message ?? rollbackError}`)
    }
    throw error
  }
}
