import type { ProfileLifecycleStep, ProfileLifecycleTrace } from '@shared/types'
import { useEffect, useMemo, useRef, useState } from 'react'
import { client, copyToClipboard } from '../api/client'
import { Dropdown } from '../components/Dropdown'
import { EmptyState } from '../components/EmptyState'
import { Icon } from '../components/Icons'

interface ProfileLogsPageProps {
  profileName: string
  onToast: (msg: string, err?: boolean) => void
  compact?: boolean
  defaultTab?: 'lifecycle' | 'dsh'
}

const ERROR_RE = /error|fail|exception|warn|\[失败\]|20140|230027|99991663|invalid_client|errno/i
const STAMP_RE = /^(\[\d{2}:\d{2}:\d{2}\.\d{3}\])\s?(.*)$/

function formatDuration(ms?: number) {
  if (ms === undefined) return ''
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function classifyLine(line: string): 'error' | 'done' | 'step' | 'warn' | 'heading' | 'normal' {
  if (line.includes('=== ') && line.includes('===')) return 'heading'
  if (/\[失败\]|error|exception|errno|invalid_client/i.test(line)) return 'error'
  if (/warn|超时|重试|竞态/i.test(line)) return 'warn'
  if (line.includes('[完成]')) return 'done'
  if (line.includes('[步骤]')) return 'step'
  return 'normal'
}

function stepTone(state: ProfileLifecycleStep['state']) {
  if (state === 'done') return 'good'
  if (state === 'failed') return 'bad'
  return 'run'
}

export function ProfileLogsPage({
  profileName,
  onToast,
  compact = false,
  defaultTab = 'lifecycle',
}: ProfileLogsPageProps) {
  const [tab, setTab] = useState<'lifecycle' | 'dsh'>(defaultTab)
  const [files, setFiles] = useState<string[]>([])
  const [file, setFile] = useState('')
  const [raw, setRaw] = useState('')
  const [lifecycle, setLifecycle] = useState<ProfileLifecycleTrace | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const viewportRef = useRef<HTMLDivElement>(null)

  const loadLogs = async (targetFile = file, silent = false) => {
    if (!silent) setLoading(true)
    try {
      const res = await client.profileLogs(profileName, targetFile || undefined)
      setError(null)
      setRaw(res.tail || '')
      setFiles(res.files ?? [])
      if (res.file) setFile(res.file)
      setLifecycle(res.lifecycle ?? null)
    } catch (cause: any) {
      setError(String(cause?.message ?? cause))
    } finally {
      if (!silent) setLoading(false)
    }
  }

  useEffect(() => {
    setFile('')
    setTab(defaultTab)
    void loadLogs('')
  }, [profileName, defaultTab])

  const isRunning = lifecycle?.status === 'running'
  useEffect(() => {
    if (!autoRefresh && !isRunning) return
    const interval = isRunning ? 1500 : 3000
    const id = window.setInterval(() => void loadLogs(file, true), interval)
    return () => window.clearInterval(id)
  }, [autoRefresh, isRunning, file, profileName])

  const sourceLines = useMemo(() => {
    if (tab === 'lifecycle') {
      return lifecycle?.lines ?? []
    }
    return raw ? raw.split('\n') : []
  }, [tab, lifecycle, raw])

  const visibleLines = useMemo(() => {
    let lines = sourceLines
    if (errorsOnly) lines = lines.filter((line) => ERROR_RE.test(line))
    const needle = filter.trim().toLowerCase()
    if (needle) lines = lines.filter((line) => line.toLowerCase().includes(needle))
    return lines
  }, [sourceLines, errorsOnly, filter])

  useEffect(() => {
    if (isRunning && viewportRef.current) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight
    }
  }, [visibleLines.length, isRunning])

  const displayText = visibleLines.join('\n')
  const scrollToBottom = () => {
    if (viewportRef.current) viewportRef.current.scrollTop = viewportRef.current.scrollHeight
  }

  return (
    <section className={`studio-logs${compact ? ' is-compact' : ''}`} aria-label="运行日志">
      <div className="studio-logs-toolbar">
        <div className="studio-segments" role="tablist" aria-label="日志来源">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'lifecycle'}
            aria-pressed={tab === 'lifecycle'}
            onClick={() => setTab('lifecycle')}
          >
            启动过程
            {lifecycle?.lines.length ? <span>{lifecycle.lines.length}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'dsh'}
            aria-pressed={tab === 'dsh'}
            onClick={() => setTab('dsh')}
          >
            DSH 日志
            {files.length ? <span>{files.length}</span> : null}
          </button>
        </div>

        {tab === 'dsh' && files.length > 0 ? (
          <div className="studio-logs-file">
            <Dropdown
              aria-label="日志文件"
              value={file}
              options={files.map((f) => ({ value: f, label: f }))}
              placeholder="最新日志"
              onChange={(f) => {
                setFile(f)
                void loadLogs(f)
              }}
            />
          </div>
        ) : null}

        <label className="studio-project-search studio-logs-search">
          <Icon name="search" size={14} />
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="筛选关键词"
            aria-label="筛选日志关键词"
          />
        </label>

        <div className="studio-logs-actions">
          <button
            type="button"
            className={`sm${errorsOnly ? ' toggle active' : ''}`}
            aria-pressed={errorsOnly}
            onClick={() => setErrorsOnly((v) => !v)}
          >
            仅错误
          </button>
          <button
            type="button"
            className={`sm${autoRefresh || isRunning ? ' toggle active' : ''}`}
            aria-pressed={autoRefresh || isRunning}
            onClick={() => setAutoRefresh((v) => !v)}
            title={isRunning ? '服务启停期间自动刷新（1.5s）' : '每 3 秒自动刷新'}
          >
            {isRunning ? '实时跟踪中' : '自动刷新'}
          </button>
          <button
            type="button"
            className="sm"
            onClick={scrollToBottom}
            title="滚动到底部"
            aria-label="滚动到底部"
          >
            <span className="studio-rotate-down" aria-hidden="true">
              <Icon name="caret" size={13} />
            </span>
          </button>
          <button
            type="button"
            className="sm"
            disabled={!displayText}
            onClick={async () => {
              await copyToClipboard(displayText)
              onToast('已复制日志')
            }}
            title="复制当前日志"
            aria-label="复制当前日志"
          >
            <Icon name="copy" size={14} />
            {!compact ? <span>复制</span> : null}
          </button>
          <button
            type="button"
            className="sm"
            onClick={() => void loadLogs(file)}
            title="刷新日志"
            aria-label="刷新日志"
          >
            <Icon name="refresh" size={14} />
            {!compact ? <span>刷新</span> : null}
          </button>
        </div>
      </div>

      {tab === 'lifecycle' && lifecycle?.steps.length ? (
        <div className="studio-logs-steps" role="list" aria-label="执行步骤">
          {lifecycle.steps.map((step) => (
            <div key={`${step.key}-${step.startedAt}`} className={`studio-log-step ${stepTone(step.state)}`} role="listitem" title={step.detail || step.label}>
              <span className="studio-log-step-dot" aria-hidden="true" />
              <span className="studio-log-step-label">{step.label}</span>
              {step.durationMs !== undefined ? <small>{formatDuration(step.durationMs)}</small> : null}
            </div>
          ))}
          {lifecycle.durationMs !== undefined ? (
            <span className="studio-logs-total">总耗时 {formatDuration(lifecycle.durationMs)}</span>
          ) : null}
        </div>
      ) : null}

      <div ref={viewportRef} className="studio-logs-viewport">
        {error ? (
          <div className="studio-logs-empty-wrap">
            <EmptyState
              icon="logs"
              title="读取日志失败"
              description={error}
              action={<button type="button" className="sm" onClick={() => void loadLogs(file)}>重试</button>}
            />
          </div>
        ) : loading && !sourceLines.length ? (
          <div className="studio-logs-loading">
            <span className="spinner" />
            <span>正在读取日志…</span>
          </div>
        ) : visibleLines.length ? (
          <div className="studio-logs-lines" role="log" aria-live="polite">
            {visibleLines.map((line, index) => {
              const kind = classifyLine(line)
              const match = STAMP_RE.exec(line)
              return (
                <div key={index} className={`studio-log-line is-${kind}`}>
                  <span className="studio-log-no">{index + 1}</span>
                  <span className="studio-log-text">
                    {match ? (
                      <>
                        <time>{match[1]}</time>
                        {match[2]}
                      </>
                    ) : (
                      line
                    )}
                  </span>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="studio-logs-empty-wrap">
            <EmptyState
              icon="logs"
              title={sourceLines.length ? '没有匹配的日志行' : tab === 'lifecycle' ? '暂无启动过程记录' : '暂无 DSH 运行日志'}
              description={
                sourceLines.length
                  ? '请清空关键词筛选或取消「仅错误」后重试。'
                  : tab === 'lifecycle'
                    ? '点击启动、重启或停止项目后，这里会完整记录每一步耗时与进度。'
                    : '项目启动后会自动生成 DSH 运行日志文件。'
              }
            />
          </div>
        )}
      </div>
    </section>
  )
}
