import { posix } from 'node:path'
import type { LocalAgentRuntimeDeps } from '../types.js'
import { type CliDefinition, cliEnvKey } from './cli.js'

export interface CliInventory {
  system?: string
  managed?: string
  version?: string
  broken?: boolean
  missingCompanion?: string
  companionPath?: string
}

const scan = String.raw`
import json, os, re, sys
from pathlib import Path
base, home, wsl, entries = sys.argv[1:]
base = Path(base)
home = Path(home)
entries = json.loads(entries)
folders = [home / item for item in ('.local/bin','.npm-global/bin','.local/share/pnpm','.volta/bin','.bun/bin','.asdf/shims')]
folders.extend(home / entry['homeBin'] for entry in entries if entry.get('homeBin'))
folders.extend(Path(item) for item in os.get_exec_path() if item.startswith('/'))
folders.extend([Path('/opt/homebrew/bin'),Path('/home/linuxbrew/.linuxbrew/bin'),Path('/snap/bin')])
folders.extend((home / '.nvm/versions/node').glob('*/bin'))
def executable(path, owner=None):
    actual = Path(os.path.realpath(path))
    if wsl == '1' and any(re.match(r'^/mnt/[a-zA-Z](/|$)',str(entry)) for entry in (path,actual)):
        return False
    if owner is not None and owner not in actual.parents:
        return False
    if owner is None and (base in path.parents or base in actual.parents):
        return False
    return path.is_absolute() and path.is_file() and os.access(path, os.X_OK)
def system(names):
    return next((str(directory/name) for name in names for directory in folders if executable(directory/name)),None)
def inspect(entry):
    result = {}
    override = os.getenv(entry['key'])
    if override:
        if executable(Path(override)):
            result['system'] = override
    elif not entry.get('explicitOnly'):
        result['system'] = system([entry['command']] + entry.get('aliases',[]))
    companion = entry.get('companion',{}).get('command')
    if result.get('system') and companion:
        companion_path = system([companion])
        if companion_path:
            result['companionPath'] = companion_path
        else:
            result['missingCompanion'] = companion
    directory = base / entry['id'] / 'cli'
    if not os.path.lexists(directory):
        return result
    result['broken'] = True
    try:
        if directory.is_symlink() or directory.parent.is_symlink() or base.is_symlink():
            return result
        marker = directory / '.manager-cli.json'
        if marker.is_symlink() or marker.stat().st_size > 4096:
            return result
        info = json.loads(marker.read_text(encoding='utf-8'))
        relative = Path(info['bin'])
        if info['id'] != entry['id'] or relative.is_absolute() or '..' in relative.parts or not isinstance(info['version'],str):
            return result
        program = directory / relative
        if executable(program,directory.resolve()) and (not companion or executable(directory/'bin'/companion,directory.resolve())):
            result.update(managed=str(program),version=info['version'],broken=False)
    except (OSError,ValueError,TypeError,KeyError):
        pass
    return result
print(json.dumps({entry['id']:inspect(entry) for entry in entries}))
`

export function createInventory(deps: LocalAgentRuntimeDeps, catalog: readonly CliDefinition[]) {
  let pending: Promise<Record<string, CliInventory>> | undefined
  const entries = catalog.map(({ id, command, aliases, homeBin, explicitOnly, companion }) => ({
    id,
    command,
    aliases,
    homeBin,
    explicitOnly,
    companion,
    key: cliEnvKey(id),
  }))

  async function read() {
    const nativePath =
      !deps.usesWsl && process.platform !== 'win32' ? (process.env.PATH ?? '').split(':') : []
    const scanPath = [
      ...nativePath,
      posix.join(deps.paths.bin, ''),
      posix.join(deps.paths.node, 'bin'),
      '/usr/local/sbin',
      '/usr/local/bin',
      '/usr/sbin',
      '/usr/bin',
      '/sbin',
      '/bin',
    ].filter((entry, index, all) => entry.startsWith('/') && all.indexOf(entry) === index)
    const result = await deps.run(
      'python3',
      [
        '-I',
        '-c',
        scan,
        deps.paths.agentsDir,
        deps.runtimeHome,
        deps.usesWsl ? '1' : '0',
        JSON.stringify(entries),
      ],
      15_000,
      { PATH: scanPath.join(':') },
    )
    if (!result.ok) throw new Error('无法检测 CLI，请检查运行环境和 Python 3')
    return JSON.parse(result.stdout) as Record<string, CliInventory>
  }

  return async (id: string, refresh = false) => {
    if (refresh || !pending) {
      const current = read().finally(() => {
        if (pending === current) pending = undefined
      })
      pending = current
    }
    const record = (await pending)[id]
    if (!record) throw new Error('未收到智能体检测结果')
    return record
  }
}

export async function verifyProgram(deps: LocalAgentRuntimeDeps, directory: string, relative: string) {
  const target = posix.join(directory, relative)
  if (!relative || posix.isAbsolute(relative) || posix.relative(directory, target).startsWith('..')) {
    throw new Error('安装包的程序路径不合法')
  }
  const result = await deps.run(
    'python3',
    [
      '-I',
      '-c',
      'import os,sys; root,entry=map(os.path.realpath,sys.argv[1:]); sys.exit(0 if entry.startswith(root+os.sep) and os.path.isfile(entry) and os.access(entry,os.X_OK) else 1)',
      directory,
      target,
    ],
    5000,
  )
  if (!result.ok) throw new Error(`安装包缺少可执行入口 ${relative}`)
}

export async function assertSafeManagedPath(deps: LocalAgentRuntimeDeps, root: string) {
  const result = await deps.run(
    'python3',
    [
      '-I',
      '-c',
      String.raw`import os,sys
base=os.path.abspath(sys.argv[1]); target=os.path.abspath(sys.argv[2])
if os.path.commonpath((base,target)) != base or target == base: sys.exit(24)
parts=[]; current=target
while current != os.path.dirname(current):
 parts.append(current); current=os.path.dirname(current)
if os.path.islink(base): sys.exit(24)
for path in reversed(parts):
 if path == base: continue
 if os.path.islink(path): sys.exit(24)`,
      deps.paths.agentsDir,
      root,
    ],
    5000,
  )
  if (!result.ok) throw new Error('托管目录包含符号链接或越界路径，已拒绝修改')
}
