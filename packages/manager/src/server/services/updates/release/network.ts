import { posix } from 'node:path'
import { PATHS, getProxyConfig, proxyEnv, run } from '../../../infra/exec.js'
import { rtExists, rtReadBuffer, rtStat } from '../../../infra/runtime.js'
import { checked } from '../io.js'
import { cleanupUpdatePath, temporaryUpdatePath } from '../paths.js'
import { downloadPrebuiltBundle } from './package.js'

/** 延用 gh-agent 的仓库访问身份；认证下载只落在本轮隔离目录，校验仍由共用下载器完成。 */
export async function fetchPrebuiltBundle(bundleDir: string, repo: string, tag: string) {
  const io = { exists: rtExists, run }
  return downloadPrebuiltBundle(repo, tag, getProxyConfig().effective ?? undefined, async () => {
    const result = await run(posix.join(PATHS.bin, 'gh-agent'),
      ['api', `repos/${repo}/releases/tags/${encodeURIComponent(tag)}`], 15_000, proxyEnv())
    if (!result.ok) throw new Error(`无法读取插件 Release ${tag} 的发布包信息`)
    try { return JSON.parse(result.stdout) } catch { throw new Error('插件 Release 元数据无效') }
  }, async (filename, maxBytes) => {
    if (!/^dsh-superagent-\d+\.\d+\.\d+\.tgz$|^SHA256SUMS\.txt$/.test(filename))
      throw new Error('插件发布资产名称不合法')
    const directory = temporaryUpdatePath(bundleDir, 'stage')
    await checked(io, 'mkdir', ['-m', '700', '--', directory], '创建发布包下载目录失败')
    // 文件名来自已验证的 Release 元数据，数组参数不会经过 shell 展开。
    const result = await run(posix.join(PATHS.bin, 'gh-agent'),
      ['release', 'download', tag, '--repo', repo, '--pattern', filename, '--dir', directory],
      125_000, proxyEnv())
    if (!result.ok) throw new Error(`无法下载插件 Release 资产 ${filename}；隔离目录保留在 ${directory}`)
    try {
      const file = posix.join(directory, filename)
      const stat = rtStat(file)
      if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) throw new Error('Release 资产大小不合法或超过上限')
      return rtReadBuffer(file)
    } finally {
      await cleanupUpdatePath(io, bundleDir, directory)
    }
  })
}
