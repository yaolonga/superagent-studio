import type { LocalAgentRuntimeDeps, LocalAgentStrategy } from '../types.js'
import type { BinarySource } from './binary.js'

export type CliDefinition = {
  id: string
  name: string
  command: string
  aliases?: readonly string[]
  homeBin?: string
  explicitOnly?: boolean
  probe?: { versionArgs?: readonly string[]; help?: { pattern: RegExp; label: string } }
  extend?: (deps: LocalAgentRuntimeDeps, base: LocalAgentStrategy) => LocalAgentStrategy
} & (
  | { npm: string; binary?: never; minNode?: readonly [number, number]; companion?: { npm: string; command: string } }
  | { binary: BinarySource; npm?: never; minNode?: never; companion?: never }
)

export function cliEnvKey(id: string): string {
  return `DSH_SUPERAGENT_${id.toUpperCase().replace(/-/g, '_')}_BIN`
}

export async function checkCliProgram(
  deps: LocalAgentRuntimeDeps,
  { name, probe }: CliDefinition,
  entry: string,
  source: 'system' | 'staging',
): Promise<{ version?: string; error?: string }> {
  if (!probe) return {}
  const system = source === 'system'
  const result = await deps.run(entry, [...(probe.versionArgs ?? ['--version'])], system ? 5000 : 20_000)
  if (!result.ok || !result.stdout.trim()) {
    return { error: system ? `系统版 ${name} 未通过插件版本探针` : '安装包的版本检测失败，请检查运行环境' }
  }
  if (probe.help) {
    const help = await deps.run(entry, ['--help'], system ? 5000 : 15_000)
    if (!help.ok || !help.stdout.match(probe.help.pattern)) {
      return { error: system ? `系统版 ${name} 未通过插件 ${probe.help.label}检查` : `当前 ${name} 未提供插件所需的 ${probe.help.label}` }
    }
  }
  return { version: result.stdout.trim().split(/\r?\n/)[0]?.slice(0, 160) }
}
