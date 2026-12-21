const builtin = process.getBuiltinModule?.('node:sqlite') as
  | { DatabaseSync: typeof import('node:sqlite').DatabaseSync }
  | undefined

if (!builtin) throw new Error('Node 22+ node:sqlite builtin is required for Hub integration tests')

export const DatabaseSync = builtin.DatabaseSync
