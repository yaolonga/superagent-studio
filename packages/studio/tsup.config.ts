import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    cli: 'src/server/cli.ts',
    index: 'src/server/index.ts',
  },
  outDir: 'dist/server',
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  clean: true,
  splitting: true,
  sourcemap: false,
  noExternal: [
    '@superagent-studio/contracts',
    '@superagent-studio/agent-host/remote/management/preview-http',
    '@earendil-works/pi-agent-core',
    '@earendil-works/pi-ai',
    'ws',
    'zod',
  ],
  // ws is CommonJS. A staged Studio release does not have its own node_modules.
  banner: { js: `import { createRequire as __studioRequire } from 'node:module'; const require = __studioRequire(import.meta.url);` },
  outExtension: () => ({ js: '.mjs' }),
})
