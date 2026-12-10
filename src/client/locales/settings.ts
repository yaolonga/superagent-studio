/** Settings credential controls and audit entries kept outside the shared domain dictionary. */
export const SETTINGS_TEXT = {
  secretKeep: ['已配置；留空保留原凭据，输入新值后保存以替换。', 'Configured; leave blank to keep it, or enter a new value and save to replace it.'],
  secretUnset: ['尚未配置。凭据草稿仅留在当前页面内存中。', 'Not configured. Credential drafts stay only in this page’s memory.'],
  secretRemove: ['删除已保存的凭据', 'Remove the saved credential'],
  secretRemoveHint: ['保存后删除凭据；来源可能进入等待配置状态。', 'Saving removes the credential; the Source may wait for setup.'],
  secretMemoryOnly: ['为保护凭据，刷新或离开页面后需重新输入未保存的新值。', 'For security, re-enter unsaved credentials after refreshing or leaving the page.'],
  'change.sourceSecret': ['{source} · {field}：凭据已更改', '{source} · {field}: credential changed'],
  'change.reviewGate': ['审核门：{from} → {to}', 'Review gate: {from} → {to}'],
  'change.allowInternalSubagents': ['内部子代理：{from} → {to}', 'Internal subagents: {from} → {to}'],
  'change.watchdogMinutes': ['看门狗超时分钟数：{from} → {to}', 'Watchdog timeout in minutes: {from} → {to}'],
  'change.turnTimeoutMinutes': ['单轮超时分钟数：{from} → {to}', 'Turn timeout in minutes: {from} → {to}'],
  'change.worktreeTtlDays': ['工作区保留天数：{from} → {to}', 'Worktree retention in days: {from} → {to}'],
} as const satisfies Record<string, readonly [string, string]>
