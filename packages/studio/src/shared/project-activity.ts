/** Read-only Studio projection. Deliberately excludes transcripts, output, paths and credentials. */
export const personActions = {
  delivery: '交付异常', answer: '待答复', review: '待审查', blocked: '已阻塞', failed: '执行失败',
} as const
export type PersonAction = keyof typeof personActions
export const eventLabels = {
  received: '收到消息', evaluating: '开始评估', direct: '订阅直通', routed: '完成路由', ended: '执行结束', reply: '回复消息',
  input: '收到输入', assistant: '智能体响应', tool: '使用工具', turn: '执行轮次', warning: '执行告警',
  dispatch: '派发工单', result: '提交结果', artifact: '交付产物', approval: '请求授权', review: '审查工单', waiting: '等待输入',
} as const
export interface ProjectEvent {
  kind: keyof typeof eventLabels
  at: string
  ticketId?: string
}
export interface ProjectActivity {
  flow: { received: number; triggers: number; judged: number; accepted: number; evaluating: number; dropped: number }
  executor: { running: number; queued: number; maxWorkers: number }
  person: { id: string; title: string; action: PersonAction; updatedAt?: string }[]
  problems: string[]
  incidents: number
  diagnoses: number
}
