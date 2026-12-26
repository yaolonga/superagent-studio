import { posix } from 'node:path'
import {
  DEFAULT_SCAFFOLD_IGNORE,
  DEFAULT_TEXT_EXTENSIONS,
  SCAFFOLD_ID_RE,
  type ScaffoldDetail,
  type ScaffoldFileContent,
  type ScaffoldManifest,
  type ScaffoldSourceMeta,
  type ScaffoldSummary,
  type ScaffoldTreeEntry,
} from '../../../shared/scaffolds.js'
import { PATHS } from '../../infra/exec.js'
import {
  rtExists,
  rtIsSymlink,
  rtListDir,
  rtMkdir,
  rtReadBuffer,
  rtReadJson,
  rtReadText,
  rtRemoveTree,
  rtStat,
  rtWriteBuffer,
  rtWriteTextAtomic,
} from '../../infra/runtime.js'

export interface StoredScaffoldMeta {
  source: ScaffoldSourceMeta
  createdAt: string
  updatedAt: string
  fileCount?: number
  manifest: ScaffoldManifest
}

export interface BuiltinScaffoldDef {
  manifest: ScaffoldManifest
  files: Record<string, string>
}

const SCAFFOLDS_DIR = posix.join(PATHS.state, 'scaffolds')
const META_FILENAME = '.scaffold-meta.json'
const MAX_READ_BYTES = 256 * 1024
const COVER_CANDIDATES = [
  'cover.png',
  'cover.jpg',
  'cover.jpeg',
  'cover.webp',
  'assets/cover.png',
  'assets/cover.jpg',
  'assets/cover.jpeg',
  'assets/cover.webp',
]
const COVER_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

function detectStoredCover(id: string, manifestCover?: string): string | undefined {
  const candidates = manifestCover ? [manifestCover, ...COVER_CANDIDATES] : COVER_CANDIDATES
  const root = scaffoldFilesDir(id)
  for (const rel of candidates) {
    try {
      const safe = assertSafeRelPath(rel)
      const ext = posix.extname(safe).toLowerCase()
      if (!COVER_MIME[ext]) continue
      const full = posix.join(root, safe)
      if (rtExists(full) && !rtIsSymlink(full)) return safe
    } catch {
      /* ignore invalid candidate */
    }
  }
  return undefined
}

export function readScaffoldCover(id: string): { buffer: Buffer; contentType: string } | null {
  const safeId = assertValidScaffoldId(id)
  const stored = readStoredScaffoldMeta(safeId)
  if (!stored) return null
  const coverRel = detectStoredCover(safeId, stored.manifest.cover)
  if (!coverRel) return null
  const ext = posix.extname(coverRel).toLowerCase()
  const contentType = COVER_MIME[ext]
  if (!contentType) return null
  return {
    buffer: rtReadBuffer(posix.join(scaffoldFilesDir(safeId), coverRel)),
    contentType,
  }
}

const BUILTIN_SCAFFOLDS: readonly BuiltinScaffoldDef[] = [
  {
    manifest: {
      id: 'tauri-react-client',
      name: 'Rust / Tauri 客户端外壳',
      description: '内置 React + TypeScript 基础界面、Tauri Rust 后台命令骨架与 AGENTS.md 开发规范，适合快速起步桌面客户端项目。',
      version: '1.0.0',
      tags: ['rust', 'tauri', 'desktop', 'react'],
      variables: [
        { key: 'projectName', label: '项目名称', description: '显示在窗口标题与 README 中', type: 'text', required: true, default: 'My Desktop App' },
        { key: 'packageName', label: '包名（Slug）', description: '仅含小写字母、数字和短横线', type: 'text', required: true, pattern: '^[a-z][a-z0-9-]{0,63}$', default: 'my-desktop-app' },
        { key: 'appId', label: '应用标识（Identifier）', description: '反向域名格式，用于桌面安装包', type: 'text', required: true, pattern: '^[a-z][a-z0-9.-]+$', default: 'com.example.myapp' },
        { key: 'port', label: '前端开发端口', type: 'text', default: '1420', pattern: '^[0-9]{2,5}$' },
      ],
      ignore: [...DEFAULT_SCAFFOLD_IGNORE],
      textExtensions: [...DEFAULT_TEXT_EXTENSIONS],
      requiredTools: ['rustc', 'cargo', 'node', 'pnpm', 'git'],
      commands: {
        install: 'pnpm install',
        dev: 'pnpm tauri dev',
        build: 'pnpm tauri build',
        test: 'cargo test --manifest-path src-tauri/Cargo.toml',
      },
      defaults: {
        workflowTemplateId: 'gitflow-dev',
        skills: [],
        mcps: [],
      },
    },
    files: {
      '.gitignore': 'node_modules/\ndist/\nsrc-tauri/target/\n.env\n.env.local\n',
      'README.md': `# {{projectName}}\n\n基于 Tauri + Rust + React + TypeScript 的桌面客户端脚手架。\n\n## 常用命令\n\n- 安装依赖：\`pnpm install\`\n- 本地开发：\`pnpm tauri dev\`\n- 构建打包：\`pnpm tauri build\`\n- 后端测试：\`cargo test --manifest-path src-tauri/Cargo.toml\`\n`,
      'AGENTS.md': `# AGENTS.md\n\n## 项目定位\n- 项目：{{projectName}}（\`{{packageName}}\`）\n- 架构：前端 React + Vite + TypeScript（\`src/\`），后端 Rust + Tauri（\`src-tauri/\`）\n\n## 开发与验证约定\n1. 前端改动后执行 \`pnpm build\` 与 TypeScript 类型检查。\n2. Rust 命令改动后执行 \`cargo test --manifest-path src-tauri/Cargo.toml\`。\n3. 前后端通信统一经 Tauri \`invoke\` 命令封装，不在 UI 组件散落底层文件系统操作。\n4. 严禁提交任何密钥、\`.env\` 或构建产物。\n`,
      'package.json': JSON.stringify({
        name: '{{packageName}}',
        version: '0.1.0',
        private: true,
        type: 'module',
        scripts: {
          dev: 'vite',
          build: 'tsc --noEmit && vite build',
          tauri: 'tauri',
        },
        dependencies: {
          react: '^18.3.1',
          'react-dom': '^18.3.1',
        },
        devDependencies: {
          '@types/react': '^18.3.12',
          '@types/react-dom': '^18.3.1',
          '@vitejs/plugin-react': '^4.3.4',
          typescript: '^5.7.2',
          vite: '^6.0.5',
        },
      }, null, 2) + '\n',
      'index.html': `<!doctype html>\n<html lang="zh-CN">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>{{projectName}}</title>\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.tsx"></script>\n  </body>\n</html>\n`,
      'vite.config.ts': `import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\n\nexport default defineConfig({\n  plugins: [react()],\n  server: { port: {{port}}, strictPort: true },\n  clearScreen: false,\n})\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          jsx: 'react-jsx',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src'],
      }, null, 2) + '\n',
      'src/main.tsx': `import React from 'react'\nimport { createRoot } from 'react-dom/client'\nimport { App } from './App'\nimport './styles.css'\n\ncreateRoot(document.getElementById('root')!).render(\n  <React.StrictMode>\n    <App />\n  </React.StrictMode>,\n)\n`,
      'src/App.tsx': `import { useState } from 'react'\n\nexport function App() {\n  const [status, setStatus] = useState('就绪')\n  return (\n    <div className="shell">\n      <aside className="sidebar">\n        <h1>{{projectName}}</h1>\n        <nav>\n          <button type="button" className="active">工作台</button>\n          <button type="button">设置</button>\n        </nav>\n      </aside>\n      <main className="main">\n        <header className="topbar">\n          <span>桌面外壳 · {status}</span>\n          <button type="button" onClick={() => setStatus('Rust 命令待连接')}>检查后台</button>\n        </header>\n        <section className="content">\n          <p>请在此扩展业务页面与 Tauri invoke 接口。</p>\n        </section>\n      </main>\n    </div>\n  )\n}\n`,
      'src/styles.css': `body { margin: 0; font-family: system-ui, sans-serif; background: #f6f7f9; color: #16181d; }\n.shell { display: grid; grid-template-columns: 220px 1fr; height: 100vh; }\n.sidebar { border-right: 1px solid #e5e7eb; padding: 16px; background: #fff; }\n.sidebar h1 { margin: 0 0 16px; font-size: 16px; }\n.sidebar nav { display: grid; gap: 6px; }\n.sidebar button { text-align: left; padding: 8px 10px; border: 0; border-radius: 6px; background: transparent; cursor: pointer; }\n.sidebar button.active { background: #eef2ff; color: #3730a3; font-weight: 600; }\n.main { display: flex; flex-direction: column; }\n.topbar { display: flex; justify-content: space-between; align-items: center; padding: 12px 20px; border-bottom: 1px solid #e5e7eb; background: #fff; }\n.content { padding: 20px; }\n`,
      'src-tauri/Cargo.toml': `[package]\nname = "{{packageName}}"\nversion = "0.1.0"\nedition = "2021"\n\n[build-dependencies]\ntauri-build = { version = "2", features = [] }\n\n[dependencies]\nserde = { version = "1", features = ["derive"] }\nserde_json = "1"\ntauri = { version = "2", features = [] }\n`,
      'src-tauri/tauri.conf.json': JSON.stringify({
        productName: '{{projectName}}',
        version: '0.1.0',
        identifier: '{{appId}}',
        build: {
          beforeDevCommand: 'pnpm dev',
          devUrl: 'http://127.0.0.1:{{port}}',
          beforeBuildCommand: 'pnpm build',
          frontendDist: '../dist',
        },
        app: {
          windows: [{ title: '{{projectName}}', width: 1200, height: 780 }],
        },
      }, null, 2) + '\n',
      'src-tauri/src/main.rs': `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]\n\n#[tauri::command]\nfn ping() -> &'static str {\n    "pong"\n}\n\nfn main() {\n    tauri::Builder::default()\n        .invoke_handler(tauri::generate_handler![ping])\n        .run(tauri::generate_context!())\n        .expect("error while running tauri application");\n}\n\n#[cfg(test)]\nmod tests {\n    use super::ping;\n    #[test]\n    fn ping_returns_pong() {\n        assert_eq!(ping(), "pong");\n    }\n}\n`,
    },
  },
  {
    manifest: {
      id: 'web-fullstack',
      name: 'React + Node 全栈 Web 外壳',
      description: '包含 React/Vite 前端与 Node TypeScript HTTP 后端基础骨架、健康检查接口及 AGENTS.md 开发规范。',
      version: '1.0.0',
      tags: ['web', 'fullstack', 'react', 'typescript', 'node'],
      variables: [
        { key: 'projectName', label: '项目名称', type: 'text', required: true, default: 'My Web App' },
        { key: 'packageName', label: '包名（Slug）', type: 'text', required: true, pattern: '^[a-z][a-z0-9-]{0,63}$', default: 'my-web-app' },
        { key: 'apiPort', label: '后端端口', type: 'text', default: '3100', pattern: '^[0-9]{2,5}$' },
        { key: 'webPort', label: '前端端口', type: 'text', default: '5173', pattern: '^[0-9]{2,5}$' },
      ],
      ignore: [...DEFAULT_SCAFFOLD_IGNORE],
      textExtensions: [...DEFAULT_TEXT_EXTENSIONS],
      requiredTools: ['node', 'pnpm', 'git'],
      commands: {
        install: 'pnpm install',
        dev: 'pnpm dev',
        build: 'pnpm build',
        test: 'pnpm typecheck',
      },
      defaults: {
        workflowTemplateId: 'github-flow',
        skills: [],
        mcps: [],
      },
    },
    files: {
      '.gitignore': 'node_modules/\ndist/\n.env\n.env.local\n',
      'README.md': `# {{projectName}}\n\nReact + Vite 前端与 Node TypeScript 后端全栈外壳。\n\n## 启动与验证\n\n- 安装依赖：\`pnpm install\`\n- 启动前端：\`pnpm dev\`（端口 \`{{webPort}}\`）\n- 启动后端：\`pnpm server\`（端口 \`{{apiPort}}\`）\n- 类型检查与构建：\`pnpm build\`\n`,
      'AGENTS.md': `# AGENTS.md\n\n## 目录约定\n- \`src/web/\`：React + Vite 前端界面\n- \`src/server/\`：Node TypeScript HTTP API 服务（默认端口 \`{{apiPort}}\`）\n- \`src/shared/\`：前后端共享类型\n\n## 验证要求\n1. 提交前执行 \`pnpm typecheck && pnpm build\`。\n2. 新增接口统一挂载在 \`/api/\` 前缀下并做输入校验。\n3. 禁止提交密钥和 \`.env\` 文件。\n`,
      'package.json': JSON.stringify({
        name: '{{packageName}}',
        version: '0.1.0',
        private: true,
        type: 'module',
        scripts: {
          dev: 'vite',
          build: 'tsc --noEmit && vite build',
          typecheck: 'tsc --noEmit',
          server: 'node --experimental-strip-types src/server/index.ts',
        },
        dependencies: {
          react: '^18.3.1',
          'react-dom': '^18.3.1',
        },
        devDependencies: {
          '@types/node': '^22.10.0',
          '@types/react': '^18.3.12',
          '@types/react-dom': '^18.3.1',
          '@vitejs/plugin-react': '^4.3.4',
          typescript: '^5.7.2',
          vite: '^6.0.5',
        },
      }, null, 2) + '\n',
      'index.html': `<!doctype html>\n<html lang="zh-CN">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>{{projectName}}</title>\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/web/main.tsx"></script>\n  </body>\n</html>\n`,
      'vite.config.ts': `import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\n\nexport default defineConfig({\n  plugins: [react()],\n  server: {\n    port: {{webPort}},\n    proxy: { '/api': 'http://127.0.0.1:{{apiPort}}' },\n  },\n})\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          jsx: 'react-jsx',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src'],
      }, null, 2) + '\n',
      'src/shared/types.ts': `export interface HealthResponse {\n  ok: boolean\n  service: string\n  time: string\n}\n`,
      'src/server/index.ts': `import { createServer } from 'node:http'\nimport type { HealthResponse } from '../shared/types.js'\n\nconst port = Number(process.env.PORT || {{apiPort}})\nconst server = createServer((req, res) => {\n  if (req.url === '/api/health') {\n    const body: HealthResponse = { ok: true, service: '{{packageName}}', time: new Date().toISOString() }\n    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })\n    res.end(JSON.stringify(body))\n    return\n  }\n  res.writeHead(404)\n  res.end('not found')\n})\nserver.listen(port, '127.0.0.1', () => {\n  console.log('{{projectName}} API listening on http://127.0.0.1:' + port)\n})\n`,
      'src/web/main.tsx': `import React from 'react'\nimport { createRoot } from 'react-dom/client'\nimport { App } from './App'\n\ncreateRoot(document.getElementById('root')!).render(\n  <React.StrictMode>\n    <App />\n  </React.StrictMode>,\n)\n`,
      'src/web/App.tsx': `import { useEffect, useState } from 'react'\nimport type { HealthResponse } from '../shared/types'\n\nexport function App() {\n  const [health, setHealth] = useState<HealthResponse | null>(null)\n  useEffect(() => {\n    fetch('/api/health').then((r) => r.json()).then(setHealth).catch(() => setHealth(null))\n  }, [])\n  return (\n    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 24 }}>\n      <h1>{{projectName}}</h1>\n      <p>后端健康状态：{health?.ok ? \`正常 (\${health.service})\` : '未连接'}</p>\n    </main>\n  )\n}\n`,
    },
  },
]

const BUILTIN_MAP = new Map(BUILTIN_SCAFFOLDS.map((item) => [item.manifest.id, item]))

export function assertValidScaffoldId(raw: string): string {
  const clean = String(raw ?? '').trim()
  if (!SCAFFOLD_ID_RE.test(clean)) {
    throw new Error('开发模板 ID 仅支持小写字母、数字、- 和 _，且以小写字母或数字开头（最多 64 位）')
  }
  return clean
}

export function assertSafeRelPath(raw: string): string {
  const clean = String(raw ?? '').replace(/\\/g, '/').trim().replace(/^\/+/, '')
  if (!clean || clean.includes('\0') || clean.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`非法的模板相对路径：${raw}`)
  }
  return clean
}

export function isBuiltinScaffold(id: string): boolean {
  return BUILTIN_MAP.has(id)
}

export function getBuiltinScaffold(id: string): BuiltinScaffoldDef | undefined {
  return BUILTIN_MAP.get(id)
}

export function normalizeScaffoldManifest(raw: Partial<ScaffoldManifest> & { id: string }): ScaffoldManifest {
  const id = assertValidScaffoldId(raw.id)
  const name = String(raw.name ?? '').trim() || id
  const description = String(raw.description ?? '').trim()
  const version = String(raw.version ?? '1.0.0').trim() || '1.0.0'
  const cover = typeof raw.cover === 'string' && raw.cover.trim() ? raw.cover.trim() : undefined
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map((item) => String(item).trim().toLowerCase()).filter(Boolean))].slice(0, 16)
    : []
  const variables = Array.isArray(raw.variables)
    ? raw.variables
        .filter((v): v is ScaffoldManifest['variables'][number] => Boolean(v && typeof v === 'object' && v.key))
        .map((v) => ({
          key: String(v.key).trim().replace(/[^A-Za-z0-9_]/g, ''),
          label: String(v.label ?? v.key).trim() || String(v.key),
          ...(v.description ? { description: String(v.description).trim() } : {}),
          type: (v.type === 'select' || v.type === 'boolean' ? v.type : 'text') as ScaffoldManifest['variables'][number]['type'],
          ...(v.default !== undefined ? { default: String(v.default) } : {}),
          ...(v.required ? { required: true } : {}),
          ...(v.pattern ? { pattern: String(v.pattern) } : {}),
          ...(Array.isArray(v.options) ? { options: v.options.map(String) } : {}),
        }))
        .filter((v) => v.key.length > 0)
    : []
  const ignore = Array.isArray(raw.ignore) && raw.ignore.length
    ? [...new Set([...DEFAULT_SCAFFOLD_IGNORE, ...raw.ignore.map((item) => String(item).trim()).filter(Boolean)])]
    : [...DEFAULT_SCAFFOLD_IGNORE]
  const textExtensions = Array.isArray(raw.textExtensions) && raw.textExtensions.length
    ? [...new Set(raw.textExtensions.map((item) => String(item).trim().toLowerCase()).filter((s) => s.startsWith('.')))]
    : [...DEFAULT_TEXT_EXTENSIONS]
  const requiredTools = Array.isArray(raw.requiredTools)
    ? [...new Set(raw.requiredTools.map((t) => String(t).trim()).filter((t) => /^[A-Za-z0-9._-]+$/.test(t)))]
    : []
  const commands = {
    ...(raw.commands?.install ? { install: String(raw.commands.install).trim() } : {}),
    ...(raw.commands?.dev ? { dev: String(raw.commands.dev).trim() } : {}),
    ...(raw.commands?.build ? { build: String(raw.commands.build).trim() } : {}),
    ...(raw.commands?.test ? { test: String(raw.commands.test).trim() } : {}),
  }
  const defaults = {
    ...(raw.defaults?.workflowTemplateId ? { workflowTemplateId: String(raw.defaults.workflowTemplateId).trim() } : {}),
    ...(Array.isArray(raw.defaults?.skills) ? { skills: raw.defaults.skills.map(String).filter(Boolean) } : {}),
    ...(Array.isArray(raw.defaults?.mcps) ? { mcps: raw.defaults.mcps.map(String).filter(Boolean) } : {}),
  }
  return { id, name, description, version, ...(cover ? { cover } : {}), tags, variables, ignore, textExtensions, requiredTools, commands, defaults }
}

function scaffoldDir(id: string): string {
  return posix.join(SCAFFOLDS_DIR, assertValidScaffoldId(id))
}

function scaffoldFilesDir(id: string): string {
  return posix.join(scaffoldDir(id), 'files')
}

function scaffoldMetaPath(id: string): string {
  return posix.join(scaffoldDir(id), META_FILENAME)
}

function isLikelyBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096))
  return sample.includes(0)
}

function walkStoredDir(rootDir: string, prefix = ''): ScaffoldTreeEntry[] {
  if (!rtExists(rootDir)) return []
  const entries: ScaffoldTreeEntry[] = []
  const items = rtListDir(rootDir).sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  for (const item of items) {
    const rel = prefix ? `${prefix}/${item.name}` : item.name
    const full = posix.join(rootDir, item.name)
    if (rtIsSymlink(full)) continue
    if (item.isDirectory()) {
      entries.push({ path: rel, name: item.name, kind: 'dir' })
      entries.push(...walkStoredDir(full, rel))
    } else if (item.isFile()) {
      let size = 0
      try {
        size = rtStat(full).size
      } catch {
        /* ignore */
      }
      entries.push({ path: rel, name: item.name, kind: 'file', size })
    }
  }
  return entries
}

function buildBuiltinTree(files: Record<string, string>): ScaffoldTreeEntry[] {
  const dirs = new Set<string>()
  const entries: ScaffoldTreeEntry[] = []
  for (const [path, content] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join('/'))
    }
    entries.push({
      path,
      name: parts[parts.length - 1]!,
      kind: 'file',
      size: Buffer.byteLength(content, 'utf8'),
      binary: false,
    })
  }
  const dirEntries: ScaffoldTreeEntry[] = [...dirs]
    .sort()
    .map((dir) => ({ path: dir, name: dir.split('/').pop()!, kind: 'dir' }))
  return [...dirEntries, ...entries].sort((a, b) => a.path.localeCompare(b.path))
}

function summarize(meta: StoredScaffoldMeta, fileCount: number, builtin: boolean): ScaffoldSummary {
  const cover = builtin ? undefined : detectStoredCover(meta.manifest.id, meta.manifest.cover)
  return {
    id: meta.manifest.id,
    name: meta.manifest.name,
    description: meta.manifest.description,
    version: meta.manifest.version,
    tags: meta.manifest.tags,
    ...(cover ? { cover } : {}),
    source: meta.source,
    fileCount,
    variableCount: meta.manifest.variables.length,
    requiredTools: meta.manifest.requiredTools,
    defaults: meta.manifest.defaults,
    builtin,
    updatedAt: meta.updatedAt,
  }
}

function sortTreeEntries(entries: ScaffoldTreeEntry[]): ScaffoldTreeEntry[] {
  return entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  })
}

function countStoredFiles(rootDir: string): number {
  if (!rtExists(rootDir)) return 0
  let count = 0
  for (const item of rtListDir(rootDir)) {
    if (item.isSymbolicLink()) continue
    if (item.isDirectory()) count += countStoredFiles(posix.join(rootDir, item.name))
    else if (item.isFile()) count += 1
  }
  return count
}

function getCachedFileCount(id: string, meta: StoredScaffoldMeta): number {
  if (typeof meta.fileCount === 'number' && Number.isFinite(meta.fileCount) && meta.fileCount >= 0) {
    return meta.fileCount
  }
  const computed = countStoredFiles(scaffoldFilesDir(id))
  try {
    rtWriteTextAtomic(scaffoldMetaPath(id), JSON.stringify({ ...meta, fileCount: computed }, null, 2) + '\n', 0o644)
  } catch {
    /* 回填缓存失败不影响读取 */
  }
  return computed
}

/** 仅读取单层目录，供详情页目录树按需懒加载，避免跨 WSL 9P 全量递归扫描。 */
export function listScaffoldTree(id: string, dirRel = ''): ScaffoldTreeEntry[] {
  const safeId = assertValidScaffoldId(id)
  const cleanDir = dirRel.trim().replace(/^\/+|\/+$/g, '')
  const safeDir = cleanDir ? assertSafeRelPath(cleanDir) : ''
  const stored = readStoredScaffoldMeta(safeId)
  if (stored) {
    const targetDir = safeDir ? posix.join(scaffoldFilesDir(safeId), safeDir) : scaffoldFilesDir(safeId)
    if (!rtExists(targetDir) || rtIsSymlink(targetDir)) return []
    const entries: ScaffoldTreeEntry[] = []
    for (const item of rtListDir(targetDir)) {
      if (item.isSymbolicLink()) continue
      const rel = safeDir ? `${safeDir}/${item.name}` : item.name
      if (item.isDirectory()) {
        entries.push({ path: rel, name: item.name, kind: 'dir' })
      } else if (item.isFile()) {
        let size = 0
        try {
          size = rtStat(posix.join(targetDir, item.name)).size
        } catch {
          /* ignore */
        }
        entries.push({ path: rel, name: item.name, kind: 'file', size })
      }
    }
    return sortTreeEntries(entries)
  }
  const builtin = BUILTIN_MAP.get(safeId)
  if (!builtin) throw new Error(`开发模板不存在：${safeId}`)
  const prefix = safeDir ? `${safeDir}/` : ''
  const dirs = new Set<string>()
  const files: ScaffoldTreeEntry[] = []
  for (const [path, content] of Object.entries(builtin.files)) {
    if (prefix && !path.startsWith(prefix)) continue
    const rest = prefix ? path.slice(prefix.length) : path
    const slash = rest.indexOf('/')
    if (slash >= 0) {
      dirs.add(rest.slice(0, slash))
    } else {
      files.push({
        path,
        name: rest,
        kind: 'file',
        size: Buffer.byteLength(content, 'utf8'),
        binary: false,
      })
    }
  }
  const dirEntries: ScaffoldTreeEntry[] = [...dirs].map((name) => ({
    path: safeDir ? `${safeDir}/${name}` : name,
    name,
    kind: 'dir',
  }))
  return sortTreeEntries([...dirEntries, ...files])
}

/** 按关键字搜索模板内文件（含未展开子目录），到达上限即提前终止。 */
export function searchScaffoldFiles(id: string, query: string, limit = 100): { entries: ScaffoldTreeEntry[]; truncated: boolean } {
  const safeId = assertValidScaffoldId(id)
  const q = query.trim().toLowerCase()
  if (!q) return { entries: [], truncated: false }
  const max = Math.max(1, Math.min(limit, 300))
  const stored = readStoredScaffoldMeta(safeId)
  const entries: ScaffoldTreeEntry[] = []
  let truncated = false

  if (stored) {
    const walk = (dir: string, prefix: string) => {
      if (truncated || !rtExists(dir)) return
      for (const item of rtListDir(dir)) {
        if (truncated) return
        if (item.isSymbolicLink()) continue
        const rel = prefix ? `${prefix}/${item.name}` : item.name
        const full = posix.join(dir, item.name)
        if (item.isDirectory()) {
          walk(full, rel)
        } else if (item.isFile() && rel.toLowerCase().includes(q)) {
          if (entries.length >= max) {
            truncated = true
            return
          }
          let size = 0
          try {
            size = rtStat(full).size
          } catch {
            /* ignore */
          }
          entries.push({ path: rel, name: item.name, kind: 'file', size })
        }
      }
    }
    walk(scaffoldFilesDir(safeId), '')
    return { entries: sortTreeEntries(entries), truncated }
  }

  const builtin = BUILTIN_MAP.get(safeId)
  if (!builtin) throw new Error(`开发模板不存在：${safeId}`)
  for (const [path, content] of Object.entries(builtin.files)) {
    if (!path.toLowerCase().includes(q)) continue
    if (entries.length >= max) {
      truncated = true
      break
    }
    entries.push({
      path,
      name: path.split('/').pop()!,
      kind: 'file',
      size: Buffer.byteLength(content, 'utf8'),
      binary: false,
    })
  }
  return { entries: sortTreeEntries(entries), truncated }
}

export function listScaffolds(): ScaffoldSummary[] {
  const byId = new Map<string, ScaffoldSummary>()
  for (const builtin of BUILTIN_SCAFFOLDS) {
    const now = '2026-12-26T00:00:00.000Z'
    byId.set(
      builtin.manifest.id,
      summarize(
        { source: { kind: 'builtin' }, createdAt: now, updatedAt: now, manifest: builtin.manifest },
        Object.keys(builtin.files).length,
        true,
      ),
    )
  }
  if (rtExists(SCAFFOLDS_DIR)) {
    for (const entry of rtListDir(SCAFFOLDS_DIR)) {
      if (!entry.isDirectory() || !SCAFFOLD_ID_RE.test(entry.name)) continue
      try {
        const meta = rtReadJson<StoredScaffoldMeta>(scaffoldMetaPath(entry.name))
        if (!meta?.manifest) continue
        byId.set(meta.manifest.id, summarize(meta, getCachedFileCount(entry.name, meta), false))
      } catch {
        /* 损坏条目跳过以免阻断列表 */
      }
    }
  }
  return [...byId.values()].sort((a, b) => {
    if (a.builtin !== b.builtin) return a.builtin ? -1 : 1
    return b.updatedAt.localeCompare(a.updatedAt)
  })
}

export function readStoredScaffoldMeta(id: string): StoredScaffoldMeta | null {
  const safeId = assertValidScaffoldId(id)
  if (!rtExists(scaffoldMetaPath(safeId))) return null
  return rtReadJson<StoredScaffoldMeta>(scaffoldMetaPath(safeId)) ?? null
}

export function getScaffoldDetail(id: string, options: { lazy?: boolean } = {}): ScaffoldDetail {
  const safeId = assertValidScaffoldId(id)
  const stored = readStoredScaffoldMeta(safeId)
  if (stored) {
    if (options.lazy) {
      const fileCount = getCachedFileCount(safeId, stored)
      return {
        ...summarize(stored, fileCount, false),
        manifest: stored.manifest,
        files: listScaffoldTree(safeId, ''),
        treeLazy: true,
      }
    }
    const files = walkStoredDir(scaffoldFilesDir(safeId))
    const fileCount = files.filter((item) => item.kind === 'file').length
    return { ...summarize(stored, fileCount, false), manifest: stored.manifest, files }
  }
  const builtin = BUILTIN_MAP.get(safeId)
  if (!builtin) throw new Error(`开发模板不存在：${safeId}`)
  const now = '2026-12-26T00:00:00.000Z'
  const meta: StoredScaffoldMeta = { source: { kind: 'builtin' }, createdAt: now, updatedAt: now, manifest: builtin.manifest }
  if (options.lazy) {
    return {
      ...summarize(meta, Object.keys(builtin.files).length, true),
      manifest: builtin.manifest,
      files: listScaffoldTree(safeId, ''),
      treeLazy: true,
    }
  }
  const files = buildBuiltinTree(builtin.files)
  return { ...summarize(meta, Object.keys(builtin.files).length, true), manifest: builtin.manifest, files }
}

export function readScaffoldFile(id: string, relPath: string): ScaffoldFileContent {
  const safeId = assertValidScaffoldId(id)
  const safePath = assertSafeRelPath(relPath)
  const stored = readStoredScaffoldMeta(safeId)
  if (stored) {
    const target = posix.join(scaffoldFilesDir(safeId), safePath)
    if (!rtExists(target) || rtIsSymlink(target)) throw new Error(`模板文件不存在：${safePath}`)
    const buf = rtReadBuffer(target)
    if (isLikelyBinary(buf)) {
      return { path: safePath, content: '', size: buf.length, binary: true, truncated: false }
    }
    const truncated = buf.length > MAX_READ_BYTES
    const content = (truncated ? buf.subarray(0, MAX_READ_BYTES) : buf).toString('utf8')
    return { path: safePath, content, size: buf.length, binary: false, truncated }
  }
  const builtin = BUILTIN_MAP.get(safeId)
  if (!builtin) throw new Error(`开发模板不存在：${safeId}`)
  if (safePath === 'template.json') {
    const content = JSON.stringify(builtin.manifest, null, 2) + '\n'
    return { path: safePath, content, size: Buffer.byteLength(content, 'utf8'), binary: false, truncated: false }
  }
  const content = builtin.files[safePath]
  if (content === undefined) throw new Error(`模板文件不存在：${safePath}`)
  return { path: safePath, content, size: Buffer.byteLength(content, 'utf8'), binary: false, truncated: false }
}

export function readAllScaffoldFiles(id: string): { manifest: ScaffoldManifest; source: ScaffoldSourceMeta; files: Array<{ path: string; data: Buffer }> } {
  const safeId = assertValidScaffoldId(id)
  const stored = readStoredScaffoldMeta(safeId)
  if (stored) {
    const root = scaffoldFilesDir(safeId)
    const tree = walkStoredDir(root).filter((item) => item.kind === 'file')
    const files = tree.map((entry) => ({
      path: entry.path,
      data: rtReadBuffer(posix.join(root, entry.path)),
    }))
    return { manifest: stored.manifest, source: stored.source, files }
  }
  const builtin = BUILTIN_MAP.get(safeId)
  if (!builtin) throw new Error(`开发模板不存在：${safeId}`)
  return {
    manifest: builtin.manifest,
    source: { kind: 'builtin' },
    files: Object.entries(builtin.files).map(([path, content]) => ({
      path,
      data: Buffer.from(content, 'utf8'),
    })),
  }
}

export async function saveCustomScaffold(input: {
  manifest: ScaffoldManifest
  source: ScaffoldSourceMeta
  files: Array<{ path: string; data: Buffer }>
}): Promise<ScaffoldDetail> {
  const safeId = assertValidScaffoldId(input.manifest.id)
  if (BUILTIN_MAP.has(safeId)) {
    throw new Error(`模板 ID「${safeId}」与内置模板冲突，请更换 ID`)
  }
  const root = scaffoldDir(safeId)
  const filesRoot = scaffoldFilesDir(safeId)
  if (rtExists(root)) await rtRemoveTree(root)
  rtMkdir(filesRoot)
  for (const file of input.files) {
    const safeRel = assertSafeRelPath(file.path)
    const dest = posix.join(filesRoot, safeRel)
    rtMkdir(posix.dirname(dest))
    rtWriteBuffer(dest, file.data, 0o644)
  }
  const now = new Date().toISOString()
  const meta: StoredScaffoldMeta = {
    source: input.source,
    createdAt: now,
    updatedAt: now,
    fileCount: input.files.length,
    manifest: input.manifest,
  }
  rtWriteTextAtomic(scaffoldMetaPath(safeId), JSON.stringify(meta, null, 2) + '\n', 0o644)
  return getScaffoldDetail(safeId, { lazy: true })
}

export async function deleteScaffold(id: string): Promise<{ ok: true; id: string }> {
  const safeId = assertValidScaffoldId(id)
  if (BUILTIN_MAP.has(safeId)) {
    throw new Error('内置开发模板不支持删除')
  }
  const root = scaffoldDir(safeId)
  if (!rtExists(root)) throw new Error(`开发模板不存在：${safeId}`)
  await rtRemoveTree(root)
  return { ok: true, id: safeId }
}

export function readExistingTextFileOrEmpty(path: string): string {
  try {
    return rtReadText(path)
  } catch {
    return ''
  }
}
