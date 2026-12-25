import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from '@assistant-ui/react'
import type {
  AssistantApproval,
  AssistantApprovalMode,
  AssistantAttachment,
  AssistantConversation,
  AssistantConversationSummary,
  AssistantDispatchRecord,
  AssistantMessage,
  AssistantModelOption,
  AssistantScreenshotMeta,
  AssistantThinkingLevel,
  AssistantToolCallRecord,
  AssistantUiAction,
  AssistantUsage,
} from '@shared/assistant'
import {
  type ClipboardEvent,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { client, copyToClipboard } from '../../api/client'
import type { TourMode } from '../FeatureTour'
import { Icon } from '../Icons'
import { SourceIcon } from '../SourceIcon'
import {
  APPROVAL_MODE_OPTIONS,
  type AssistantProjectRef,
  CONTEXT_WINDOWS,
  HISTORY_CHANNELS,
  type HistoryChannel,
  MAX_ATTACHMENTS,
  QUICK_PROMPTS,
  STREAM_ASSISTANT_ID,
  STREAM_USER_ID,
  THINKING_OPTIONS,
  conversationChannel,
  fileToAttachment,
  formatBytes,
  formatTokens,
  toThreadMessageLike,
} from './assistantHelpers'
import { AssistantHistoryPanel } from './AssistantHistoryPanel'
import {
  AssistantMessageView,
  AssistantViewContext,
  type AssistantViewContextValue,
  UserMessageView,
} from './AssistantMessageViews'
import { ModelTreePicker } from './ModelTreePicker'
import { executeAssistantUiAction } from './ui-actions'

interface AssistantDrawerProps {
  open: boolean
  width: number
  currentRoute: string
  projects?: AssistantProjectRef[]
  requestedConversation?: { id?: string; seq: number } | null
  onRequestedConversationHandled?(): void
  onResize(width: number, commit?: boolean): void
  onResizingChange(resizing: boolean): void
  onClose(): void
  onNavigate(hash: string): void
  onStartTour(mode: TourMode): void
  onReloadOverview(): void
  onToast(message: string, err?: boolean): void
}

export function AssistantDrawer({
  open,
  width,
  currentRoute,
  projects = [],
  requestedConversation,
  onRequestedConversationHandled,
  onResize,
  onResizingChange,
  onClose,
  onNavigate,
  onStartTour,
  onReloadOverview,
  onToast,
}: AssistantDrawerProps) {
  const [models, setModels] = useState<AssistantModelOption[]>([])
  const [modelWarning, setModelWarning] = useState('')
  const [modelKey, setModelKey] = useState('')
  const [thinkingLevel, setThinkingLevel] = useState<AssistantThinkingLevel>(() => {
    try {
      const saved = localStorage.getItem('studio-assistant-thinking')
      if (saved === 'off' || saved === 'low' || saved === 'medium' || saved === 'high') return saved
    } catch {
      /* ignore */
    }
    return 'off'
  })
  const [approvalMode, setApprovalMode] = useState<AssistantApprovalMode>(() => {
    try {
      const saved = localStorage.getItem('studio-assistant-approval-mode')
      if (saved === 'ask' || saved === 'smart' || saved === 'full') return saved
    } catch {
      /* ignore */
    }
    return 'ask'
  })
  const [approvalMenuOpen, setApprovalMenuOpen] = useState(false)
  const [contextWindow, setContextWindow] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('studio-assistant-ctx'))
      if (CONTEXT_WINDOWS.includes(saved)) return saved
    } catch {
      /* ignore */
    }
    return 128_000
  })
  const [autoCompact, setAutoCompact] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('studio-assistant-autocompact')
      return saved === null ? true : saved === '1'
    } catch {
      return true
    }
  })
  const [thinkMenuOpen, setThinkMenuOpen] = useState(false)
  const [conversations, setConversations] = useState<AssistantConversationSummary[]>([])
  const [active, setActive] = useState<AssistantConversation | null>(null)
  const [streaming, setStreaming] = useState(false)
  const [pendingUserText, setPendingUserText] = useState('')
  const [pendingUserAttachments, setPendingUserAttachments] = useState<AssistantAttachment[]>([])
  const [streamThinking, setStreamThinking] = useState('')
  const [streamText, setStreamText] = useState('')
  const [streamTools, setStreamTools] = useState<AssistantToolCallRecord[]>([])
  const [streamUiActions, setStreamUiActions] = useState<AssistantUiAction[]>([])
  const [streamScreenshots, setStreamScreenshots] = useState<AssistantScreenshotMeta[]>([])
  const [liveUsage, setLiveUsage] = useState<AssistantUsage | null>(null)
  const [draftAttachments, setDraftAttachments] = useState<AssistantAttachment[]>([])
  const [dragOver, setDragOver] = useState(false)
  const [decidingId, setDecidingId] = useState<string | null>(null)
  const [enablingProjectId, setEnablingProjectId] = useState<string | null>(null)
  const [dispatches, setDispatches] = useState<AssistantDispatchRecord[]>([])
  const [compacting, setCompacting] = useState(false)
  const [ctxMenuOpen, setCtxMenuOpen] = useState(false)
  const [error, setError] = useState('')
  const [showHistory, setShowHistory] = useState(false)
  const [historyFilter, setHistoryFilter] = useState<'all' | HistoryChannel>('all')

  const historyCounts = useMemo(() => {
    const counts: Record<HistoryChannel, number> = { studio: 0, feishu: 0, dingtalk: 0 }
    for (const item of conversations) counts[conversationChannel(item)] += 1
    return counts
  }, [conversations])

  const historyFilterTabs = useMemo<Array<'all' | HistoryChannel>>(() => {
    const tabs: Array<'all' | HistoryChannel> = ['all', 'studio', 'feishu']
    if (historyCounts.dingtalk > 0 || historyFilter === 'dingtalk') tabs.push('dingtalk')
    return tabs
  }, [historyCounts.dingtalk, historyFilter])

  const historyGroups = useMemo(() => {
    const ordered = historyFilter === 'all' ? HISTORY_CHANNELS : [historyFilter]
    return ordered
      .map((kind) => ({
        kind,
        items: conversations.filter((item) => conversationChannel(item) === kind),
      }))
      .filter((group) => group.items.length > 0)
  }, [conversations, historyFilter])

  const fileInputRef = useRef<HTMLInputElement>(null)
  const approvalTriggerRef = useRef<HTMLButtonElement>(null)
  const approvalMenuRef = useRef<HTMLDivElement>(null)
  const thinkTriggerRef = useRef<HTMLButtonElement>(null)
  const thinkMenuRef = useRef<HTMLDivElement>(null)
  const ctxTriggerRef = useRef<HTMLButtonElement>(null)
  const ctxMenuRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const activeRef = useRef<AssistantConversation | null>(null)
  activeRef.current = active
  const initializedRef = useRef(false)
  const initialReadyRef = useRef(false)

  const refreshLists = useCallback(async () => {
    const [modelsRes, convRes] = await Promise.all([
      client.assistantModels(),
      client.assistantConversations(),
    ])
    setModels(modelsRes.models)
    setModelWarning(modelsRes.warning ?? '')
    setModelKey((prev) => prev || modelsRes.defaultModelKey || '')
    setConversations(convRes.conversations)
    return convRes.conversations
  }, [])

  // 当面板打开且当前会话是 IM 会话或包含待审批项时，定期静默同步远端状态（飞书审批/过期/新消息）。
  const activeId = active?.id ?? null
  const activeShouldPoll = Boolean(
    open && active && !streaming && (active.imBinding || active.approvals.some((a) => a.status === 'pending')),
  )
  useEffect(() => {
    if (!activeId || !activeShouldPoll) return
    let alive = true
    const sync = async () => {
      if (!alive || document.visibilityState !== 'visible') return
      try {
        const fresh = await client.assistantConversation(activeId)
        if (!alive) return
        const prev = activeRef.current
        if (!prev || prev.id !== fresh.id) return
        const approvalSig = (c: AssistantConversation) => c.approvals.map((a) => `${a.id}:${a.status}`).join(',')
        if (
          fresh.updatedAt !== prev.updatedAt
          || fresh.messages.length !== prev.messages.length
          || approvalSig(fresh) !== approvalSig(prev)
        ) {
          setActive(fresh)
          void refreshLists().catch(() => {})
        }
      } catch {
        /* ignore transient poll error */
      }
    }
    const timer = window.setInterval(() => { void sync() }, 4_000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [activeId, activeShouldPoll, refreshLists])

  useEffect(() => {
    if (initializedRef.current) return
    initializedRef.current = true
    let alive = true
    setError('')
    const requestedId = requestedConversation?.id
    void refreshLists()
      .then(async (list) => {
        if (!alive) return
        const targetId = requestedId || list[0]?.id
        if (targetId) {
          const first = await client.assistantConversation(targetId)
          if (alive) {
            setActive(first)
            if (first.modelKey) setModelKey(first.modelKey)
            if (first.thinkingLevel) setThinkingLevel(first.thinkingLevel)
            if (first.approvalMode) setApprovalMode(first.approvalMode)
            if (first.contextWindow) setContextWindow(first.contextWindow)
            setLiveUsage(first.lastUsage ?? null)
          }
          if (alive && requestedId) onRequestedConversationHandled?.()
        }
      })
      .catch((reason) => {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason))
        if (alive && requestedId) onRequestedConversationHandled?.()
      })
      .finally(() => {
        if (alive) initialReadyRef.current = true
      })
    return () => {
      alive = false
    }
  }, [refreshLists])

  // 如果刷新页面后发现服务端仍有后台 run 在跑，轮询直至完成拉取最终结果。
  const serverActiveRun = active?.activeRun && !streaming ? active.id : null
  useEffect(() => {
    if (!serverActiveRun) return
    const timer = window.setInterval(() => {
      void client
        .assistantConversation(serverActiveRun)
        .then((next) => {
          setActive(next)
          if (!next.activeRun) void refreshLists().catch(() => {})
        })
        .catch(() => {})
    }, 1500)
    return () => clearInterval(timer)
  }, [serverActiveRun, refreshLists])

  // 当会话存在进行中的跨项目交接单且面板打开时，轻量化轮询以接收异步回推。
  const activeConversationId = active?.id ?? null
  useEffect(() => {
    if (!open || !activeConversationId) return
    let cancelled = false
    void client
      .assistantDispatches(activeConversationId)
      .then((res) => {
        if (!cancelled) setDispatches(res.dispatches)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open, activeConversationId, active?.messages.length])

  const hasActiveDispatch = dispatches.some(
    (item) => item.status === 'queued' || item.status === 'ticket_linked',
  )
  useEffect(() => {
    if (!open || !activeConversationId || !hasActiveDispatch || streaming) return
    const timer = window.setInterval(() => {
      void Promise.all([
        client.assistantConversation(activeConversationId),
        client.assistantDispatches(activeConversationId),
      ])
        .then(([conv, dispRes]) => {
          setActive((prev) => {
            if (!prev || prev.id !== conv.id) return prev
            return prev.updatedAt === conv.updatedAt && prev.messages.length === conv.messages.length
              ? prev
              : conv
          })
          setDispatches(dispRes.dispatches)
        })
        .catch(() => {})
    }, 5000)
    return () => clearInterval(timer)
  }, [open, activeConversationId, hasActiveDispatch, streaming])

  useEffect(() => {
    if (!ctxMenuOpen && !thinkMenuOpen && !approvalMenuOpen && !showHistory) return
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node
      if (ctxMenuOpen && !ctxTriggerRef.current?.contains(target) && !ctxMenuRef.current?.contains(target)) {
        setCtxMenuOpen(false)
      }
      if (thinkMenuOpen && !thinkTriggerRef.current?.contains(target) && !thinkMenuRef.current?.contains(target)) {
        setThinkMenuOpen(false)
      }
      if (approvalMenuOpen && !approvalTriggerRef.current?.contains(target) && !approvalMenuRef.current?.contains(target)) {
        setApprovalMenuOpen(false)
      }
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (ctxMenuOpen || thinkMenuOpen || approvalMenuOpen) {
          setCtxMenuOpen(false)
          setThinkMenuOpen(false)
          setApprovalMenuOpen(false)
          return
        }
        setShowHistory(false)
      }
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [ctxMenuOpen, thinkMenuOpen, approvalMenuOpen, showHistory])

  const changeApprovalMode = (mode: AssistantApprovalMode) => {
    setApprovalMode(mode)
    setApprovalMenuOpen(false)
    try {
      localStorage.setItem('studio-assistant-approval-mode', mode)
    } catch {
      /* ignore */
    }
  }

  const changeThinkingLevel = (level: AssistantThinkingLevel) => {
    setThinkingLevel(level)
    setThinkMenuOpen(false)
    try {
      localStorage.setItem('studio-assistant-thinking', level)
    } catch {
      /* ignore */
    }
  }

  const toggleAutoCompact = () => {
    setAutoCompact((prev) => {
      const next = !prev
      try {
        localStorage.setItem('studio-assistant-autocompact', next ? '1' : '0')
      } catch {
        /* ignore */
      }
      return next
    })
  }

  const changeContextWindow = (size: number) => {
    setContextWindow(size)
    try {
      localStorage.setItem('studio-assistant-ctx', String(size))
    } catch {
      /* ignore */
    }
  }

  const addFiles = useCallback(
    async (files: FileList | File[]) => {
      const incoming = Array.from(files)
      if (!incoming.length) return
      const remaining = MAX_ATTACHMENTS - draftAttachments.length
      if (remaining <= 0) {
        onToast(`单次最多添加 ${MAX_ATTACHMENTS} 个附件`, true)
        return
      }
      const next: AssistantAttachment[] = []
      for (const file of incoming.slice(0, remaining)) {
        try {
          next.push(await fileToAttachment(file))
        } catch (reason) {
          onToast(reason instanceof Error ? reason.message : String(reason), true)
        }
      }
      if (next.length) setDraftAttachments((prev) => [...prev, ...next])
    },
    [draftAttachments.length, onToast],
  )

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(event.clipboardData?.files ?? [])
    if (!items.length) return
    event.preventDefault()
    void addFiles(items)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    if (event.dataTransfer?.files?.length) {
      void addFiles(event.dataTransfer.files)
    }
  }

  const openConversation = useCallback(async (id: string) => {
    if (streaming) {
      onToast('当前会话正在生成回复，请结束后再切换', true)
      return
    }
    setError('')
    setShowHistory(false)
    try {
      const conv = await client.assistantConversation(id)
      setActive(conv)
      if (conv.modelKey) setModelKey(conv.modelKey)
      if (conv.thinkingLevel) setThinkingLevel(conv.thinkingLevel)
      if (conv.approvalMode) setApprovalMode(conv.approvalMode)
      if (conv.contextWindow) setContextWindow(conv.contextWindow)
      setLiveUsage(conv.lastUsage ?? null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [streaming, onToast])

  useEffect(() => {
    const reqId = requestedConversation?.id
    if (!reqId || !initialReadyRef.current) return
    if (active?.id === reqId) {
      setShowHistory(false)
      onRequestedConversationHandled?.()
      return
    }
    void openConversation(reqId).finally(() => {
      onRequestedConversationHandled?.()
    })
  }, [requestedConversation?.seq, requestedConversation?.id, active?.id, openConversation, onRequestedConversationHandled])

  const createNewConversation = async () => {
    if (streaming) return
    setError('')
    setShowHistory(false)
    setLiveUsage(null)
    setDraftAttachments([])
    try {
      const conv = await client.createAssistantConversation('新对话', modelKey || undefined)
      setActive(conv)
      setConversations((prev) => [conv, ...prev])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const removeConversation = async (id: string) => {
    try {
      await client.deleteAssistantConversation(id)
      setConversations((prev) => prev.filter((item) => item.id !== id))
      if (active?.id === id) setActive(null)
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    }
  }

  const sendMessage = useCallback(
    async (
      rawText: string,
      opts?: { attachments?: AssistantAttachment[]; truncateFromMessageId?: string },
    ) => {
      const atts = opts?.attachments ?? draftAttachments
      const message = rawText.trim() || (atts.length ? '请分析上传的附件。' : '')
      if (!message || streaming) return
      if (!models.length) {
        setError('尚未配置可用模型提供商，请先前往「资源 → 模型」添加并配置 API Key。')
        return
      }
      setError('')
      setStreaming(true)
      setPendingUserText(message)
      setPendingUserAttachments(atts)
      if (!opts?.attachments) setDraftAttachments([])
      setStreamThinking('')
      setStreamText('')
      setStreamTools([])
      setStreamUiActions([])
      setStreamScreenshots([])

      let conversation = activeRef.current
      try {
        if (!conversation) {
          conversation = await client.createAssistantConversation('新对话', modelKey || undefined)
          setActive(conversation)
        }
        if (opts?.truncateFromMessageId) {
          const idx = conversation.messages.findIndex((m) => m.id === opts.truncateFromMessageId)
          if (idx >= 0) {
            setActive({
              ...conversation,
              messages: conversation.messages.slice(0, idx),
            })
          }
        }
        const controller = new AbortController()
        abortRef.current = controller

        await client.streamAssistantChat(
          conversation.id,
          {
            message,
            modelKey: modelKey || undefined,
            thinkingLevel,
            approvalMode,
            contextWindow,
            autoCompact,
            attachments: atts.length ? atts : undefined,
            truncateFromMessageId: opts?.truncateFromMessageId,
            currentRoute,
          },
          (event) => {
            switch (event.type) {
              case 'thinking_delta':
                setStreamThinking((prev) => prev + event.delta)
                break
              case 'text_delta':
                setStreamText((prev) => prev + event.delta)
                break
              case 'tool_start':
                setStreamTools((prev) => [...prev, event.call])
                break
              case 'tool_end':
                setStreamTools((prev) => {
                  const idx = prev.findIndex((item) => item.id === event.call.id)
                  if (idx === -1) return [...prev, event.call]
                  const next = [...prev]
                  next[idx] = event.call
                  return next
                })
                break
              case 'ui_action':
                setStreamUiActions((prev) => [...prev, event.action])
                executeAssistantUiAction(event.action, {
                  navigate: onNavigate,
                  startTour: onStartTour,
                  onToast,
                })
                break
              case 'screenshot':
                setStreamScreenshots((prev) => [...prev, event.screenshot])
                break
              case 'approval':
                setActive((prev) =>
                  prev
                    ? {
                        ...prev,
                        approvals: prev.approvals.some((a) => a.id === event.approval.id)
                          ? prev.approvals
                          : [...prev.approvals, event.approval],
                      }
                    : prev,
                )
                break
              case 'usage':
                setLiveUsage(event.usage)
                break
              case 'done':
                setActive(event.conversation)
                if (event.conversation.lastUsage) setLiveUsage(event.conversation.lastUsage)
                void refreshLists().catch(() => {})
                break
              case 'error':
                setError(event.message)
                break
            }
          },
          controller.signal,
        )
      } catch (reason) {
        if ((reason as Error)?.name !== 'AbortError') {
          setError(reason instanceof Error ? reason.message : String(reason))
        }
      } finally {
        abortRef.current = null
        setStreaming(false)
        setPendingUserText('')
        setPendingUserAttachments([])
        setStreamThinking('')
        setStreamText('')
        setStreamTools([])
        setStreamUiActions([])
        setStreamScreenshots([])
      }
    },
    [
      approvalMode,
      autoCompact,
      contextWindow,
      currentRoute,
      draftAttachments,
      modelKey,
      models.length,
      onNavigate,
      onStartTour,
      onToast,
      refreshLists,
      streaming,
      thinkingLevel,
    ],
  )

  const handleStop = useCallback(async () => {
    const convId = activeRef.current?.id
    if (convId) {
      await client.stopAssistantRun(convId).catch(() => {})
    }
    abortRef.current?.abort()
  }, [])

  const handleCompact = async () => {
    if (!active || compacting || streaming) return
    setCompacting(true)
    setError('')
    try {
      const updated = await client.compactAssistantConversation(active.id, modelKey || undefined)
      setActive(updated)
      setLiveUsage(updated.lastUsage ?? null)
      setCtxMenuOpen(false)
      onToast('已压缩历史上下文，后续对话将基于摘要继续')
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    } finally {
      setCompacting(false)
    }
  }

  const handleResendUser = useCallback(
    (msg: AssistantMessage) => {
      if (streaming) return
      void sendMessage(msg.text, {
        attachments: msg.attachments ?? [],
        truncateFromMessageId: msg.id,
      })
    },
    [sendMessage, streaming],
  )

  const handleRegenerateAssistant = useCallback(
    (assistantMessageId: string) => {
      if (streaming || !active) return
      const idx = active.messages.findIndex((item) => item.id === assistantMessageId)
      if (idx <= 0) return
      const prevUser = [...active.messages.slice(0, idx)].reverse().find((item) => item.role === 'user')
      if (!prevUser) return
      void sendMessage(prevUser.text, {
        attachments: prevUser.attachments ?? [],
        truncateFromMessageId: prevUser.id,
      })
    },
    [active, sendMessage, streaming],
  )

  const handleCopyText = useCallback(
    (text: string) => {
      void copyToClipboard(text).then((ok) => onToast(ok ? '已复制' : '复制失败', !ok))
    },
    [onToast],
  )

  const handleDecideApproval = useCallback(
    async (approvalId: string, decision: 'approve' | 'reject') => {
      if (decidingId) return
      setDecidingId(approvalId)
      setError('')
      try {
        const result = await client.decideAssistantApproval(approvalId, decision)
        setActive(result.conversation)
        void refreshLists().catch(() => {})
        if (result.approval.action === 'task_dispatch' && result.conversation.id) {
          void client.assistantDispatches(result.conversation.id)
            .then((res) => setDispatches(res.dispatches))
            .catch(() => {})
        }
        if (decision === 'approve') onReloadOverview()
        onToast(
          result.approval.resultMessage || (decision === 'approve' ? '操作已执行' : '已拒绝该操作'),
          result.approval.status === 'failed',
        )
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        setDecidingId(null)
      }
    },
    [decidingId, onReloadOverview, onToast, refreshLists],
  )

  const handleEnableStudioSource = useCallback(
    async (projectId: string) => {
      if (enablingProjectId) return
      setEnablingProjectId(projectId)
      try {
        const res = await client.enableStudioSource(projectId)
        onToast(res.message, false)
      } catch (reason) {
        onToast(reason instanceof Error ? reason.message : String(reason), true)
      } finally {
        setEnablingProjectId(null)
      }
    },
    [enablingProjectId, onToast],
  )

  const handleOpenProjectTickets = useCallback(
    (projectId: string) => {
      onNavigate(`#/p/${encodeURIComponent(projectId)}/tickets`)
    },
    [onNavigate],
  )

  const displayMessages = useMemo<AssistantMessage[]>(() => {
    const base = [...(active?.messages ?? [])]
    if (pendingUserText) {
      base.push({
        id: STREAM_USER_ID,
        role: 'user',
        text: pendingUserText,
        createdAt: new Date().toISOString(),
        ...(pendingUserAttachments.length ? { attachments: pendingUserAttachments } : {}),
      })
      base.push({
        id: STREAM_ASSISTANT_ID,
        role: 'assistant',
        text: streamText,
        createdAt: new Date().toISOString(),
        ...(streamThinking ? { thinking: streamThinking } : {}),
        ...(streamTools.length ? { toolCalls: streamTools } : {}),
        ...(streamUiActions.length ? { uiActions: streamUiActions } : {}),
        ...(streamScreenshots.length ? { screenshots: streamScreenshots } : {}),
      })
    }
    return base
  }, [
    active?.messages,
    pendingUserAttachments,
    pendingUserText,
    streamText,
    streamThinking,
    streamTools,
    streamUiActions,
    streamScreenshots,
  ])

  const viewContextValue = useMemo<AssistantViewContextValue>(() => {
    const messagesById = new Map<string, AssistantMessage>()
    const toolRecordsById = new Map<string, AssistantToolCallRecord>()
    for (const msg of displayMessages) {
      messagesById.set(msg.id, msg)
      for (const call of msg.toolCalls ?? []) toolRecordsById.set(call.id, call)
    }
    const approvalsById = new Map((active?.approvals ?? []).map((item) => [item.id, item]))
    const projectsById = new Map(projects.map((item) => [item.name, item]))
    return {
      messagesById,
      approvalsById,
      toolRecordsById,
      projectsById,
      decidingId,
      enablingProjectId,
      streaming: streaming || Boolean(active?.activeRun),
      streamingAssistantId: pendingUserText ? STREAM_ASSISTANT_ID : undefined,
      onDecideApproval: (id, decision) => {
        void handleDecideApproval(id, decision)
      },
      onEnableStudioSource: (projectId) => {
        void handleEnableStudioSource(projectId)
      },
      onOpenProjectTickets: handleOpenProjectTickets,
      onResendUser: handleResendUser,
      onRegenerateAssistant: handleRegenerateAssistant,
      onCopyText: handleCopyText,
    }
  }, [
    active?.activeRun,
    active?.approvals,
    decidingId,
    displayMessages,
    enablingProjectId,
    handleCopyText,
    handleDecideApproval,
    handleEnableStudioSource,
    handleOpenProjectTickets,
    handleRegenerateAssistant,
    handleResendUser,
    pendingUserText,
    projects,
    streaming,
  ])

  const convertMessage = useCallback(
    (msg: AssistantMessage) => toThreadMessageLike(msg, pendingUserText ? STREAM_ASSISTANT_ID : undefined),
    [pendingUserText],
  )

  const isBusy = streaming || Boolean(active?.activeRun)
  const runtime = useExternalStoreRuntime<AssistantMessage>({
    messages: displayMessages,
    isRunning: isBusy,
    isSendDisabled: !models.length,
    convertMessage,
    onNew: async (append) => {
      const text = append.content
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
      await sendMessage(text)
    },
    onCancel: async () => {
      await handleStop()
    },
  })

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    onResizingChange(true)
    const startX = event.clientX
    const startWidth = width
    const onMove = (moveEvent: PointerEvent) => {
      onResize(startWidth + (startX - moveEvent.clientX), false)
    }
    const onUp = (upEvent: PointerEvent) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      onResizingChange(false)
      onResize(startWidth + (startX - upEvent.clientX), true)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const usage = liveUsage ?? active?.lastUsage
  const usedTokens = usage?.totalTokens ?? 0
  const usagePct = Math.min(100, Math.round((usedTokens / Math.max(1, contextWindow)) * 100))
  const ctxRect = ctxTriggerRef.current?.getBoundingClientRect()
  const thinkRect = thinkTriggerRef.current?.getBoundingClientRect()
  const activeThinking = THINKING_OPTIONS.find((o) => o.value === thinkingLevel) ?? THINKING_OPTIONS[0]!
  const activeApprovalMode = APPROVAL_MODE_OPTIONS.find((o) => o.value === approvalMode) ?? APPROVAL_MODE_OPTIONS[0]!
  const approvalRect = approvalMenuOpen && approvalTriggerRef.current
    ? approvalTriggerRef.current.getBoundingClientRect()
    : null

  return (
    <aside className="studio-assistant-dock" hidden={!open} aria-label="Studio 全局助手">
      <div
        className="studio-assistant-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整助手面板宽度"
        tabIndex={0}
        onPointerDown={startResize}
        onDoubleClick={() => onResize(420, true)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') onResize(width + 24, true)
          if (event.key === 'ArrowRight') onResize(width - 24, true)
        }}
      />
      <div className="studio-assistant-panel">
        <header className="studio-assistant-head">
          <div className="studio-assistant-title">
            <span className="studio-assistant-title-icon">
              <SourceIcon id={active?.imBinding?.kind ?? 'studio'} size={15} />
            </span>
            <h2 title={active?.title || 'Studio 助手'}>
              {active?.title && active.title !== '新对话' ? active.title : 'Studio 助手'}
            </h2>
            {isBusy ? <span className="studio-codex-live-dot" title="后台运行中" /> : null}
          </div>
          <div className="studio-assistant-head-actions">
            <button
              type="button"
              className="studio-icon-action"
              title="历史会话"
              aria-label="历史会话"
              aria-pressed={showHistory}
              onClick={() => {
                setShowHistory((prev) => {
                  const next = !prev
                  if (next) void refreshLists().catch(() => {})
                  return next
                })
              }}
            >
              <Icon name="history" size={15} />
            </button>
            <button
              type="button"
              className="studio-icon-action"
              title="新建对话"
              aria-label="新建对话"
              disabled={isBusy}
              onClick={() => void createNewConversation()}
            >
              <Icon name="plus" size={15} />
            </button>
            <button
              type="button"
              className="studio-icon-action"
              title="收起面板（后台继续运行）"
              aria-label="收起助手"
              onClick={() => onClose()}
            >
              <Icon name="close" size={15} />
            </button>
          </div>
        </header>

        <div className="studio-assistant-body">
          {showHistory ? (
            <AssistantHistoryPanel
              conversations={conversations}
              activeId={active?.id}
              historyFilter={historyFilter}
              historyFilterTabs={historyFilterTabs}
              historyCounts={historyCounts}
              historyGroups={historyGroups}
              onFilterChange={setHistoryFilter}
              onOpen={(id) => void openConversation(id)}
              onRemove={(id) => void removeConversation(id)}
              onClose={() => setShowHistory(false)}
            />
          ) : null}

        <AssistantViewContext.Provider value={viewContextValue}>
          <AssistantRuntimeProvider runtime={runtime}>
            <ThreadPrimitive.Root className="studio-aui-thread">
              <ThreadPrimitive.Viewport className="studio-aui-viewport">
                {modelWarning ? (
                  <div className="studio-assistant-notice">
                    <span>{modelWarning}</span>
                    <button type="button" className="sm" onClick={() => onNavigate('#/g/models')}>
                      前往模型配置
                    </button>
                  </div>
                ) : null}

                {active?.contextSummary ? (
                  <details className="studio-codex-summary">
                    <summary>已压缩 {active.compactedCount ?? 0} 条早期消息 · 查看摘要</summary>
                    <p>{active.contextSummary}</p>
                  </details>
                ) : null}

                <ThreadPrimitive.Empty>
                  <div className="studio-assistant-empty">
                    <span className="studio-empty-state-icon">
                      <Icon name="sparkles" size={19} />
                    </span>
                    <strong>跨项目诊断、操作与界面协同</strong>
                    <p>只读查询、页面跳转与高亮指引自动执行；启停或插件同步需点击确认卡执行。</p>
                    <div className="studio-assistant-chips">
                      {QUICK_PROMPTS.map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          disabled={isBusy || !models.length}
                          onClick={() => void sendMessage(prompt)}
                        >
                          {prompt}
                        </button>
                      ))}
                    </div>
                  </div>
                </ThreadPrimitive.Empty>

                <ThreadPrimitive.Messages
                  components={{
                    UserMessage: UserMessageView,
                    AssistantMessage: AssistantMessageView,
                  }}
                />

                {serverActiveRun ? (
                  <div className="studio-codex-thinking-line">
                    <span className="studio-aui-tool-spin" />
                    <span>后台仍在生成回复，完成后将自动同步…</span>
                  </div>
                ) : null}

                {error ? (
                  <p role="alert" className="studio-assistant-error">
                    {error}
                  </p>
                ) : null}
              </ThreadPrimitive.Viewport>

              <ThreadPrimitive.ScrollToBottom className="studio-aui-scroll-btn" aria-label="回到底部">
                <Icon name="caret" size={14} />
              </ThreadPrimitive.ScrollToBottom>

              <div
                className="studio-aui-composer-wrap"
                onDragOver={(event) => {
                  event.preventDefault()
                  setDragOver(true)
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  hidden
                  multiple
                  accept="image/png,image/jpeg,image/webp,image/gif,.txt,.md,.json,.yml,.yaml,.log,.ts,.tsx,.js,.jsx,.css,.sh,.ps1,.csv,.xml"
                  onChange={(event) => {
                    if (event.target.files) void addFiles(event.target.files)
                    event.target.value = ''
                  }}
                />

                <ComposerPrimitive.Root className={`studio-aui-composer${dragOver ? ' is-dragover' : ''}`}>
                  {draftAttachments.length ? (
                    <div className="studio-codex-draft-atts">
                      {draftAttachments.map((att) => (
                        <span key={att.id} className="studio-codex-att-chip">
                          {att.kind === 'image' ? (
                            <img src={`data:${att.mimeType};base64,${att.data}`} alt={att.name} />
                          ) : (
                            <Icon name="file" size={11} />
                          )}
                          <span className="studio-codex-att-name" title={`${att.name} (${formatBytes(att.size)})`}>
                            {att.name}
                          </span>
                          <button
                            type="button"
                            aria-label={`移除 ${att.name}`}
                            onClick={() =>
                              setDraftAttachments((prev) => prev.filter((item) => item.id !== att.id))
                            }
                          >
                            <Icon name="close" size={10} />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <ComposerPrimitive.Input
                    className="studio-aui-input"
                    rows={1}
                    maxRows={6}
                    placeholder="输入指令，支持拖拽或粘贴截图…"
                    onPaste={handlePaste}
                  />

                  <div className="studio-aui-composer-bar">
                    <div className="studio-codex-bar-left">
                      <ModelTreePicker
                        models={models}
                        value={modelKey}
                        disabled={isBusy}
                        onChange={setModelKey}
                      />
                      <button
                        ref={approvalTriggerRef}
                        type="button"
                        className={`studio-codex-chip studio-approval-trigger${approvalMode === 'smart' ? ' is-active' : approvalMode === 'full' ? ' is-full' : ''}`}
                        aria-haspopup="listbox"
                        aria-expanded={approvalMenuOpen}
                        title={`审批模式：${activeApprovalMode.label} — ${activeApprovalMode.desc}`}
                        disabled={isBusy}
                        onClick={() => {
                          setCtxMenuOpen(false)
                          setThinkMenuOpen(false)
                          setApprovalMenuOpen((prev) => !prev)
                        }}
                      >
                        <Icon name="doctor" size={12} />
                        <span>{activeApprovalMode.chipLabel}</span>
                        <Icon name="caret" size={10} />
                      </button>
                      <button
                        ref={thinkTriggerRef}
                        type="button"
                        className={`studio-codex-chip studio-think-trigger${thinkingLevel !== 'off' ? ' is-active' : ''}`}
                        aria-haspopup="listbox"
                        aria-expanded={thinkMenuOpen}
                        title="选择思考程度（需模型支持推理）"
                        disabled={isBusy}
                        onClick={() => {
                          setCtxMenuOpen(false)
                          setApprovalMenuOpen(false)
                          setThinkMenuOpen((prev) => !prev)
                        }}
                      >
                        <Icon name="brain" size={12} />
                        <span>{thinkingLevel === 'off' ? '思考' : activeThinking.label}</span>
                        <Icon name="caret" size={10} />
                      </button>
                      <button
                        type="button"
                        className={`studio-codex-chip${usagePct >= 75 ? ' is-warn' : ''}`}
                        ref={ctxTriggerRef}
                        title={`上下文：${formatTokens(usedTokens)} / ${formatTokens(contextWindow)}`}
                        onClick={() => {
                          setThinkMenuOpen(false)
                          setApprovalMenuOpen(false)
                          setCtxMenuOpen((prev) => !prev)
                        }}
                      >
                        <span>{usagePct}%</span>
                      </button>
                      <button
                        type="button"
                        className="studio-codex-icon-btn"
                        title="上传文件或图片（最多 4 个）"
                        aria-label="上传附件"
                        disabled={isBusy || draftAttachments.length >= MAX_ATTACHMENTS}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <Icon name="paperclip" size={14} />
                      </button>
                    </div>

                    {isBusy ? (
                      <button
                        type="button"
                        className="studio-aui-send-btn is-stop"
                        aria-label="停止生成"
                        title="停止生成"
                        onClick={() => void handleStop()}
                      >
                        <Icon name="stop" size={12} />
                      </button>
                    ) : (
                      <ComposerPrimitive.Send
                        className="studio-aui-send-btn"
                        aria-label="发送"
                        title="发送（Enter）"
                      >
                        <Icon name="arrowUp" size={14} />
                      </ComposerPrimitive.Send>
                    )}
                  </div>
                </ComposerPrimitive.Root>

                {ctxMenuOpen && ctxRect
                  ? createPortal(
                      <div
                        ref={ctxMenuRef}
                        className="studio-codex-ctx-pop"
                        style={{
                          left: Math.max(10, Math.min(ctxRect.left, window.innerWidth - 252)),
                          bottom: window.innerHeight - ctxRect.top + 8,
                        }}
                      >
                        <div className="studio-codex-ctx-head">
                          <strong>上下文窗口</strong>
                          <span>
                            {formatTokens(usedTokens)} / {formatTokens(contextWindow)}
                          </span>
                        </div>
                        <div className="studio-codex-ctx-meter">
                          <span style={{ width: `${usagePct}%` }} data-warn={usagePct >= 75} />
                        </div>
                        <div className="studio-codex-ctx-sizes">
                          {CONTEXT_WINDOWS.map((size) => (
                            <button
                              key={size}
                              type="button"
                              aria-pressed={contextWindow === size}
                              onClick={() => changeContextWindow(size)}
                            >
                              {formatTokens(size)}
                            </button>
                          ))}
                        </div>
                        <label className="studio-codex-ctx-toggle">
                          <span>自动压缩（≥ 80% 触发）</span>
                          <input
                            type="checkbox"
                            checked={autoCompact}
                            onChange={toggleAutoCompact}
                          />
                        </label>
                        <button
                          type="button"
                          className="sm studio-codex-ctx-compact"
                          disabled={
                            !active ||
                            compacting ||
                            isBusy ||
                            active.messages.length - (active.compactedCount ?? 0) <= 4
                          }
                          onClick={() => void handleCompact()}
                        >
                          <Icon name="compress" size={13} />
                          {compacting ? '压缩中…' : '立即压缩上下文'}
                        </button>
                      </div>,
                      document.body,
                    )
                  : null}
                {approvalMenuOpen && approvalRect
                  ? createPortal(
                      <div
                        ref={approvalMenuRef}
                        className="studio-codex-approval-pop"
                        role="listbox"
                        aria-label="选择审批模式"
                        style={{
                          left: Math.max(10, Math.min(approvalRect.left, window.innerWidth - 324)),
                          bottom: window.innerHeight - approvalRect.top + 8,
                        }}
                      >
                        <div className="studio-codex-approval-head">应如何批准助手操作？</div>
                        {APPROVAL_MODE_OPTIONS.map((opt) => {
                          const selected = opt.value === approvalMode
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              className={`studio-codex-think-opt${opt.danger ? ' is-danger' : ''}${selected ? ' is-selected' : ''}`}
                              onClick={() => changeApprovalMode(opt.value)}
                            >
                              <div>
                                <strong>{opt.label}</strong>
                                <small>{opt.desc}</small>
                              </div>
                              {selected ? <Icon name="check" size={13} /> : null}
                            </button>
                          )
                        })}
                      </div>,
                      document.body,
                    )
                  : null}
                {thinkMenuOpen && thinkRect
                  ? createPortal(
                      <div
                        ref={thinkMenuRef}
                        className="studio-codex-think-pop"
                        role="listbox"
                        aria-label="选择思考程度"
                        style={{
                          left: Math.max(10, Math.min(thinkRect.left, window.innerWidth - 220)),
                          bottom: window.innerHeight - thinkRect.top + 8,
                        }}
                      >
                        {THINKING_OPTIONS.map((opt) => {
                          const selected = opt.value === thinkingLevel
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              className={`studio-codex-think-opt${selected ? ' is-selected' : ''}`}
                              onClick={() => changeThinkingLevel(opt.value)}
                            >
                              <div>
                                <strong>{opt.label}</strong>
                                <small>{opt.desc}</small>
                              </div>
                              {selected ? <Icon name="check" size={13} /> : null}
                            </button>
                          )
                        })}
                      </div>,
                      document.body,
                    )
                  : null}
              </div>
            </ThreadPrimitive.Root>
          </AssistantRuntimeProvider>
        </AssistantViewContext.Provider>
        </div>
      </div>
    </aside>
  )
}
