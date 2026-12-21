import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { defineConfig } from 'tsdown'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }

// Inline xterm.js static assets into CLI and API bundles so consumers need no devDependencies,
// while letting unbundled Node/Vitest execution resolve them via standard createRequire + readFileSync.
const inlineXterm = {
  name: 'inline-xterm',
  load(id: string) {
    if (!id.replaceAll('\\', '/').endsWith('/src/remote/management/ui/xterm-assets.ts')) return undefined
    const req = createRequire(id)
    return {
      code: [
        `export const xtermJs = ${JSON.stringify(readFileSync(req.resolve('@xterm/xterm/lib/xterm.js'), 'utf8'))}`,
        `export const xtermCss = ${JSON.stringify(readFileSync(req.resolve('@xterm/xterm/css/xterm.css'), 'utf8'))}`,
        `export const xtermFitJs = ${JSON.stringify(readFileSync(req.resolve('@xterm/addon-fit/lib/addon-fit.js'), 'utf8'))}`,
      ].join('\n'),
      moduleType: 'js' as const,
    }
  },
}

const contracts = /^@superagent-studio\/contracts(?:\/|$)/

export default defineConfig([{
  // Preserve every existing public subpath, with shared chunks for both code and types.
  entry: ['src/**/*.ts', '!src/**/*.d.ts'],
  outDir: 'dist',
  format: 'esm',
  fixedExtension: false,
  platform: 'node',
  target: 'es2024',
  dts: true,
  clean: true,
  define: { __AGENT_HOST_VERSION__: JSON.stringify(pkg.version) },
  plugins: [inlineXterm],
  deps: {
    neverBundle: ['node-pty', 'proper-lockfile', 'zod'],
    alwaysBundle: [contracts],
    dts: { alwaysBundle: [contracts] },
  },
}, {
  entry: { cli: 'src/remote/cli.ts' },
  outDir: 'lib',
  format: 'esm',
  fixedExtension: false,
  platform: 'node',
  target: 'es2024',
  dts: false,
  clean: true,
  define: {
    __AGENT_HOST_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [inlineXterm],
  deps: {
    neverBundle: ['node-pty'],
    alwaysBundle: [contracts, 'zod'],
  },
}])
