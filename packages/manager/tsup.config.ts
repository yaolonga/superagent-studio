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
  noExternal: ['@superagent-studio/contracts'],
  outExtension: () => ({ js: '.mjs' }),
})
