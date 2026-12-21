import { registrySource, maxBytes, validateHash, versionOf, type Artifact, type BinarySource } from '../distributions/binary.js'

export const antigravity = registrySource('antigravity-acp', (version, { system, arm, mac }) => {
  const base = 'https://storage.googleapis.com/antigravity-public/antigravity-cli'
  const file = `${system}-${arm ? 'arm' : 'x64'}/cli_${mac ? 'mac' : 'linux'}_${arm ? 'arm64' : 'x64'}`
  return { bin: 'antigravity', url: `${base}/${version}-{build}/${file}.tar.gz` }
})

export const cursor = registrySource('cursor', (version, { system, arm }) => {
  const base = `https://downloads.cursor.com/lab/${version}-{build}`
  const url = `${base}/${system}/${arm ? 'arm64' : 'x64'}/agent-cli-package.tar.gz`
  return { bin: 'dist-package/cursor-agent', url, optionalHash: true }
})

export const devin = registrySource('devin', (version, { arch, mac }) => {
  const target = `${arch}-${mac ? 'apple-darwin' : 'unknown-linux'}`
  const url = `https://static.devin.ai/cli/${version}/devin-${version}-${target}.tar.gz`
  return { bin: 'bin/devin', url, optionalHash: true }
})

export const kiro = registrySource('kiro', (version, { arch, mac }) => {
  const base = `https://prod.download.cli.kiro.dev/stable/${version}`
  const url = `${base}/kirocli-${mac ? 'universal-darwin' : `${arch}-linux`}.tar.gz`
  return { bin: 'kirocli/bin/kiro-cli', url }
})

export const goose = registrySource('goose', (version, { arch, mac }) => {
  const target = `${arch}-${mac ? 'apple-darwin' : 'unknown-linux-gnu'}`
  return { bin: 'goose', url: `https://github.com/block/goose/releases/download/v${version}/goose-${target}.tar.bz2` }
})

export const junie = registrySource('junie', (version, { mac, arm }) => {
  const release = version.replace(/\.0$/, '')
  const base = `https://github.com/JetBrains/junie-acp-release/releases/download/${release}`
  const bin = mac ? 'Applications/junie.app/Contents/MacOS/junie' : 'junie-app/bin/junie'
  const url = `${base}/junie-release-${release}-${mac ? 'macos' : 'linux'}-${arm ? 'aarch64' : 'amd64'}.zip`
  return { bin, url, optionalHash: true }
})

export const vibe = registrySource('mistral-vibe', (version, { system, arch }) => {
  const base = `https://github.com/mistralai/mistral-vibe/releases/download/v${version}`
  return { bin: 'vibe-acp', url: `${base}/vibe-acp-${system}-${arch}-${version}.tar.gz` }
})

const traeRoot = 'https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/v2'
export const trae: BinarySource = {
  label: 'TRAE 官方稳定版',
  manifestUrl: `${traeRoot}/public/stable/latest.json`,
  layout: {
    linkFrom: 'traex',
    metadata: { filename: 'trae-installation.json', values: { channel: 'public', release_channel: 'stable', auto_update: false } },
  },
  resolve(platform, data: any) {
    const key = `${platform.mac ? 'macos' : 'linux'}-${platform.arch}`
    if (data?.product !== 'traecli' || data.channel !== 'public' || data.distribution !== 'public'
      || data.release_channel !== 'stable' || !Array.isArray(data.artifacts)) {
      throw new Error('TRAE 发行清单不属于公开稳定版')
    }
    const version = versionOf(data.version)
    const main = data.artifacts.find((item: any) => item?.platform === key)
    const helper = Array.isArray(main?.sidecars) ? main.sidecars.find((item: any) => item?.name === 'code_mode_host') : undefined
    const artifact = (item: any, gzipEntry: string): Artifact => {
      const url = `${traeRoot}/releases/${version}/${gzipEntry}-${key}.gz`
      if (item?.url !== url || item.compression !== 'gzip' || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > maxBytes) {
        throw new Error(`TRAE 发行清单中 ${key} 的 ${gzipEntry} 安装包缺失或不匹配`)
      }
      return { url, sha256: validateHash(item.sha256), size: item.size, gzipEntry }
    }
    return { bin: 'traecli', version, artifacts: [artifact(main, 'traex'), artifact(helper, 'traex-code-mode-host')] }
  },
}
