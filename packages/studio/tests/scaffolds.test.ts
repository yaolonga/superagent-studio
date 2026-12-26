import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isRenderableTextPath,
  materializeScaffoldToDir,
  previewScaffold,
  renderScaffoldContent,
  resolveScaffoldVariables,
  shouldIgnoreScaffoldPath,
} from '../src/server/services/scaffolds/engine.js'
import {
  getScaffoldDetail,
  listScaffoldTree,
  listScaffolds,
  normalizeScaffoldManifest,
  readScaffoldFile,
  searchScaffoldFiles,
} from '../src/server/services/scaffolds/catalog.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'studio-scaffold-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('scaffolds catalog & rendering engine', () => {
  it('exposes builtin Rust/Tauri and Web fullstack starters with AGENTS.md', () => {
    const list = listScaffolds()
    const ids = list.map((item) => item.id)
    expect(ids).toContain('tauri-react-client')
    expect(ids).toContain('web-fullstack')

    const rustDetail = getScaffoldDetail('tauri-react-client')
    expect(rustDetail.builtin).toBe(true)
    expect(rustDetail.manifest.requiredTools).toContain('rustc')
    expect(rustDetail.manifest.defaults.workflowTemplateId).toBe('gitflow-dev')

    const agentsMd = readScaffoldFile('tauri-react-client', 'AGENTS.md')
    expect(agentsMd.content).toContain('{{projectName}}')
    expect(agentsMd.binary).toBe(false)
  })

  it('ignores secrets and build artifacts while skipping lockfiles for substitution', () => {
    expect(shouldIgnoreScaffoldPath('node_modules/react/index.js')).toBe(true)
    expect(shouldIgnoreScaffoldPath('src-tauri/target/debug/app')).toBe(true)
    expect(shouldIgnoreScaffoldPath('.env.local')).toBe(true)
    expect(shouldIgnoreScaffoldPath('certs/server.pem')).toBe(true)
    expect(shouldIgnoreScaffoldPath('src/App.tsx')).toBe(false)

    expect(isRenderableTextPath('src/App.tsx')).toBe(true)
    expect(isRenderableTextPath('src-tauri/Cargo.toml')).toBe(true)
    expect(isRenderableTextPath('pnpm-lock.yaml')).toBe(false)
    expect(isRenderableTextPath('Cargo.lock')).toBe(false)
    expect(isRenderableTextPath('assets/icon.png')).toBe(false)
  })

  it('validates manifest variables and renders placeholders cleanly', () => {
    const manifest = normalizeScaffoldManifest({
      id: 'demo-tpl',
      name: 'Demo',
      variables: [
        { key: 'packageName', label: '包名', type: 'text', required: true, pattern: '^[a-z0-9-]+$' },
      ],
    })
    expect(() => resolveScaffoldVariables(manifest, { packageName: 'Bad Name!' })).toThrow(/格式不合法/)
    const resolved = resolveScaffoldVariables(manifest, { packageName: 'good-app' })
    expect(resolved.values.packageName).toBe('good-app')

    const out = renderScaffoldContent('name={{packageName}}, keep={{unknown}}', resolved.values)
    expect(out.rendered).toBe('name=good-app, keep={{unknown}}')
    expect(out.replacements).toBe(1)
  })

  it('previews and materializes builtin scaffold into an empty folder', () => {
    const vars = {
      projectName: 'Acme Desktop',
      packageName: 'acme-desktop',
      appId: 'com.acme.desktop',
      port: '1499',
    }
    const preview = previewScaffold('tauri-react-client', vars)
    expect(preview.totalFiles).toBeGreaterThan(8)
    expect(preview.replacedFileCount).toBeGreaterThan(4)

    const outDir = makeTempDir()
    mkdirSync(outDir, { recursive: true })
    const res = materializeScaffoldToDir('tauri-react-client', outDir, vars)
    expect(res.fileCount).toBe(preview.totalFiles)

    const cargo = readFileSync(join(outDir, 'src-tauri', 'Cargo.toml'), 'utf8')
    const conf = readFileSync(join(outDir, 'src-tauri', 'tauri.conf.json'), 'utf8')
    expect(cargo).toContain('name = "acme-desktop"')
    expect(conf).toContain('"identifier": "com.acme.desktop"')
    expect(conf).toContain('http://127.0.0.1:1499')
    // Ensure template placeholders are all resolved
    writeFileSync(join(outDir, '.done'), 'ok')
    expect(conf).not.toContain('{{')
  })

  it('supports shallow lazy directory listing and file search', () => {
    const lazyDetail = getScaffoldDetail('tauri-react-client', { lazy: true })
    expect(lazyDetail.treeLazy).toBe(true)
    expect(lazyDetail.files.some((entry) => entry.path.includes('/'))).toBe(false)
    expect(lazyDetail.files.some((entry) => entry.kind === 'dir' && entry.path === 'src-tauri')).toBe(true)

    const nested = listScaffoldTree('tauri-react-client', 'src-tauri')
    expect(nested.length).toBeGreaterThan(0)
    expect(nested.every((entry) => entry.path.startsWith('src-tauri/'))).toBe(true)

    const found = searchScaffoldFiles('tauri-react-client', 'cargo.toml', 20)
    expect(found.truncated).toBe(false)
    expect(found.entries.some((entry) => entry.path === 'src-tauri/Cargo.toml')).toBe(true)
  })
})
