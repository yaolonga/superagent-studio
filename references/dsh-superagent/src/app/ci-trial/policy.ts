/** Shared by the settings panel and the server. The command is fixed by an operator. */
import { z } from 'zod'

const origin = z.object({
  provider: z.enum(['github', 'gitea']),
  repository: z.string().max(200).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    .refine(name => name.split('/').every(part => part !== '.' && part !== '..')),
  baseUrl: z.string().max(500).optional(),
}).strict().refine(value => {
  if (value.provider === 'github') return value.baseUrl === undefined
  try {
    const url = new URL(value.baseUrl ?? '')
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
}, 'Use the exact Gitea base URL without credentials, query or fragment. GitHub has no baseUrl.')

export const CiTrialPolicySchema = z.object({
  enabled: z.boolean().default(false),
  origin,
  branch: z.string().max(200).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/)
    .refine(name => !name.includes('..') && !name.includes('//') && !name.endsWith('/')),
  check: z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/),
  argv: z.array(z.string().max(512).regex(/^[^\r\n\0]*$/)).min(1).max(32)
    .refine(argv => /^\/[a-zA-Z0-9_.+/-]+$/.test(argv[0] ?? ''), 'Use an absolute executable path inside the sandbox'),
  timeoutSeconds: z.number().int().min(5).max(600).default(120),
  docker: z.object({
    image: z.string().max(320).regex(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/),
    mirror: z.string().max(1024).regex(/^(?:\/|[A-Za-z]:[\\/])[^\\/\r\n\0][^\r\n\0]*$/),
  }).strict().optional(),
}).strict()

export type CiTrialPolicy = z.infer<typeof CiTrialPolicySchema>
