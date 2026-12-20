import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@server': resolve(__dirname, 'src/server'),
      '@web': resolve(__dirname, 'src/web'),
      // Vite 5 does not know the Node 22 `node:sqlite` builtin yet.
      'node:sqlite': resolve(__dirname, 'tests/node-sqlite-shim.ts'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
})
