import { posix } from 'node:path'
import type { SourceDescriptor } from '../../../shared/sources.js'
import { rtExists, rtReadText } from '../../infra/runtime.js'

const BUNDLE_DIR = (runtime: string) => posix.join(runtime, 'bundles', 'dsh-superagent')

function resolveExportTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const target = resolveExportTarget(candidate)
      if (target) return target
    }
    return undefined
  }
  if (!value || typeof value !== 'object') return undefined
  // Package exports may be conditional. Prefer the same conditions Node uses for
  // the runtime bundle, while still accepting a simple nested object.
  for (const key of ['node', 'import', 'default', 'require']) {
    const target = resolveExportTarget((value as Record<string, unknown>)[key])
    if (target) return target
  }
  return undefined
}

/**
 * Checks whether a source is supplied by the currently installed core bundle.
 *
 * Source overlays are not necessarily catalog plugins: Feishu and DingTalk are
 * exported by the dsh-superagent bundle itself. The package manifest is treated
 * as the source of truth and the resolved file is checked as well so a stale or
 * partial bundle cannot make Profile creation proceed.
 */
export function bundledSourceAvailable(runtime: string, descriptor: SourceDescriptor): boolean {
  const entry = descriptor.bundleEntry?.trim()
  if (!entry) return false

  const bundleDir = BUNDLE_DIR(runtime)
  const packagePath = posix.join(bundleDir, 'package.json')
  if (!rtExists(packagePath)) return false

  let pkg: any
  try {
    pkg = JSON.parse(rtReadText(packagePath))
  } catch {
    return false
  }
  const exportKey = `./${entry.replace(/^\.\//, '')}`
  const exportsMap = pkg?.exports
  if (exportsMap && typeof exportsMap === 'object' && !Array.isArray(exportsMap)) {
    if (!Object.prototype.hasOwnProperty.call(exportsMap, exportKey)) return false
    const target = resolveExportTarget(exportsMap[exportKey])
    if (!target || !target.startsWith('./') || target.includes('..')) return false
    return rtExists(posix.join(bundleDir, target.slice(2)))
  }
  // Keep the check useful for development bundles that predate package exports.
  return rtExists(posix.join(bundleDir, 'lib', `${entry.replace(/^\.\//, '')}.js`))
}
