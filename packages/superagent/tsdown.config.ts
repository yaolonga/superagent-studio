import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'
// `?raw` imports a file as its text, as Vite and vitest do; tsdown refuses `.css` ids without @tsdown/css, so this loads them.
const raw = { name: 'raw',
  resolveId: (source: string, importer?: string) => {
    if (!source.endsWith('?raw') || !importer) return undefined
    const target = source.slice(0, -4)
    const file = target.startsWith('.') || target.startsWith('/')
      ? resolve(dirname(importer), target)
      : createRequire(importer).resolve(target)
    return `${file}?raw`
  },
  load: (id: string) => id.endsWith('?raw') ? { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const }
    : undefined }
export default defineConfig([
  { entry: { index: 'src/index.ts', 'github-watch': 'src/sources/repo/index.ts', 'feishu-watch': 'src/sources/feishu/index.ts', 'dingtalk-watch': 'src/sources/dingtalk/index.ts', 'studio-watch': 'src/sources/studio/index.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: true, clean: true, plugins: [raw], deps: { neverBundle: [/^@deepseek-ai\//, 'zod', 'proper-lockfile', 'node-pty'], alwaysBundle: [/^@superagent-studio\//, /^@superagent-studio\/agent-host(?:\/|$)/] } },
  { entry: { client: 'src/client/index.tsx' }, outDir: 'lib', format: 'cjs', platform: 'browser', target: 'es2022', dts: false, clean: false, plugins: [raw],
    // tsdown forces `platform: "node"` for `format: "cjs"`, which makes vfile pick Node builtins (`node:path`, `node:process`, `node:url`).
    // Also treat `node:*` as side-effect-free so unused Node-only imports inside shared agent-host declarations tree-shake out.
    inputOptions: (options) => ({
      ...options,
      platform: 'browser',
      resolve: { ...options.resolve, conditionNames: ['browser', 'import', 'module', 'default', 'require'] },
      treeshake: {
        ...(typeof options.treeshake === 'object' ? options.treeshake : {}),
        moduleSideEffects: (id) => !id.startsWith('node:'),
      },
    }),
    deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom'], alwaysBundle: [/^@superagent-studio\//, /^@superagent-studio\/agent-host(?:\/|$)/] },
    outputOptions: { entryFileNames: 'client.js', banner: 'window.__ModuleLoader__.load({ id: "dsh-superagent", factory: (require) => {', footer: 'return module.exports; } });', intro: 'var module = { exports: {} }; var exports = module.exports;' } },
])
