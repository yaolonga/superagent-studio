import type { SkillEnvField } from '@shared/types'

export interface SkillsPageProps {
  onToast: (msg: string, err?: boolean) => void
  onConfirm: (opts: {
    title: string
    message: string
    confirmLabel?: string
    danger?: boolean
  }) => Promise<boolean>
}

export interface TreeNode {
  name: string
  path: string
  kind: 'dir' | 'file'
  children: TreeNode[]
}

export function buildTree(filePaths: string[], dirs: string[]): TreeNode[] {
  const root: TreeNode[] = []
  const dirMap = new Map<string, TreeNode>()

  const ensureDir = (dirPath: string): TreeNode => {
    const existing = dirMap.get(dirPath)
    if (existing) return existing
    const parts = dirPath.split('/')
    const name = parts[parts.length - 1]
    const node: TreeNode = { name, path: dirPath, kind: 'dir', children: [] }
    dirMap.set(dirPath, node)
    if (parts.length > 1) {
      const parent = ensureDir(parts.slice(0, -1).join('/'))
      parent.children.push(node)
    } else {
      root.push(node)
    }
    return node
  }

  for (const d of dirs) {
    if (d.trim()) ensureDir(d.trim())
  }
  for (const f of filePaths) {
    const parts = f.split('/')
    const name = parts[parts.length - 1]
    const fileNode: TreeNode = { name, path: f, kind: 'file', children: [] }
    if (parts.length > 1) {
      const parent = ensureDir(parts.slice(0, -1).join('/'))
      parent.children.push(fileNode)
    } else {
      root.push(fileNode)
    }
  }

  const sortNodes = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    for (const n of nodes) if (n.kind === 'dir') sortNodes(n.children)
  }
  sortNodes(root)
  return root
}

export function buildInitialFiles(skillId: string): {
  dirs: string[]
  files: Record<string, string>
} {
  const safeId = skillId || 'custom-skill'
  return {
    dirs: ['scripts', 'references', 'assets'],
    files: {
      'SKILL.md': `---\nname: ${safeId}\ndescription: "自定义技能描述（说明适用场景与执行时机）"\n---\n\n# ${safeId}\n\n请在这里编写执行器工作流指引：\n\n1. 检查工作区代码状态与依赖。\n2. 调用 \`scripts/run.sh\` 完成构建或发布动作。\n3. 汇报执行摘要与关键结果。\n`,
      'skill.json': `${JSON.stringify(
        {
          id: safeId,
          name: safeId,
          description: '自定义技能描述（说明适用场景与执行时机）',
          env: [
            {
              key: 'TARGET_ENV',
              label: '目标环境',
              type: 'text',
              placeholder: 'staging',
              required: false,
            },
          ],
        },
        null,
        2,
      )}\n`,
      'scripts/run.sh': `#!/usr/bin/env bash\nset -euo pipefail\n\necho "[${safeId}] running in $(pwd) (env=\${TARGET_ENV:-default})"\n`,
    },
  }
}

export function extractDescriptionFromSkillMd(mdText: string): string {
  const m = /^description:\s*["']?(.+?)["']?\s*$/m.exec(mdText)
  return m ? m[1].trim() : ''
}

export function buildSkillJsonText(
  prevRaw: string | undefined,
  skillMd: string,
  opts: { id: string; name: string; description?: string; env?: SkillEnvField[] },
): string {
  let base: Record<string, unknown> = {}
  if (prevRaw) {
    try {
      const parsed = JSON.parse(prevRaw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        base = { ...parsed }
      }
    } catch {
      /* reconstruct from form state when current JSON draft is malformed */
    }
  }
  const cleanId = opts.id.trim() || 'custom-skill'
  const cleanName = opts.name.trim() || cleanId
  const cleanDesc =
    opts.description !== undefined
      ? opts.description
      : typeof base.description === 'string' && base.description
        ? base.description
        : extractDescriptionFromSkillMd(skillMd) || cleanName
  const nextObj = {
    ...base,
    id: cleanId,
    name: cleanName,
    description: cleanDesc,
    env: opts.env ?? (Array.isArray(base.env) ? base.env : []),
  }
  return `${JSON.stringify(nextObj, null, 2)}\n`
}
