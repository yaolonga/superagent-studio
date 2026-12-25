import { type CSSProperties, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icons'

export interface MultiSelectOption {
  value: string
  label: string
  sub?: string
}

interface MultiSelectDropdownProps {
  'aria-label'?: string
  values: string[]
  options: MultiSelectOption[]
  placeholder?: string
  searchPlaceholder?: string
  emptyHint?: string
  loading?: boolean
  onChange(next: string[]): void
  onRefresh?(): void
}

export function MultiSelectDropdown({
  'aria-label': ariaLabel,
  values,
  options,
  placeholder = '点击选择或手动输入 ID',
  searchPlaceholder = '搜索名称 / ID，或输入新 ID 回车添加…',
  emptyHint = '暂无候选项，可直接输入 ID 回车添加',
  loading = false,
  onChange,
  onRefresh,
}: MultiSelectDropdownProps) {
  const triggerRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({})

  const labelByValue = useMemo(() => {
    const map = new Map<string, string>()
    for (const opt of options) map.set(opt.value, opt.label)
    return map
  }, [options])

  const selectedSet = useMemo(() => new Set(values), [values])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter((opt) =>
      `${opt.label} ${opt.value} ${opt.sub ?? ''}`.toLowerCase().includes(q),
    )
  }, [options, query])

  const trimmedQuery = query.trim()
  const canAddCustom =
    trimmedQuery.length > 0
    && !/[\s,;'"\\]/.test(trimmedQuery)
    && !selectedSet.has(trimmedQuery)
    && !options.some((opt) => opt.value === trimmedQuery)

  useEffect(() => {
    if (!open) return
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.min(Math.max(rect.width, 280), window.innerWidth - 20)
      const spaceBelow = window.innerHeight - rect.bottom - 14
      const spaceAbove = rect.top - 14
      const openUp = spaceBelow < 240 && spaceAbove > spaceBelow
      setMenuStyle({
        width,
        left: Math.max(10, Math.min(rect.left, window.innerWidth - width - 10)),
        maxHeight: Math.min(320, Math.max(160, openUp ? spaceAbove : spaceBelow)),
        ...(openUp ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }),
      })
    }
    updatePosition()
    window.setTimeout(() => inputRef.current?.focus(), 20)
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false)
      }
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [open])

  const toggle = (val: string) => {
    if (selectedSet.has(val)) onChange(values.filter((item) => item !== val))
    else onChange([...values, val])
  }

  const addCustom = (val: string) => {
    const clean = val.trim()
    if (!clean || /[\s,;'"\\]/.test(clean) || selectedSet.has(clean)) return
    onChange([...values, clean])
    setQuery('')
  }

  const visibleChips = values.slice(0, 3)
  const hiddenCount = values.length - visibleChips.length

  return (
    <>
      <div
        ref={triggerRef}
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        tabIndex={0}
        className={`studio-ms-trigger${open ? ' is-open' : ''}`}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setOpen((prev) => !prev)
          }
        }}
      >
        <div className="studio-ms-values">
          {values.length === 0 ? (
            <span className="studio-ms-placeholder">{placeholder}</span>
          ) : (
            <>
              {visibleChips.map((val) => (
                <span key={val} className="studio-ms-chip" title={val}>
                  <span>{labelByValue.get(val) ?? val}</span>
                  <button
                    type="button"
                    aria-label={`移除 ${labelByValue.get(val) ?? val}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggle(val)
                    }}
                  >
                    <Icon name="close" size={10} />
                  </button>
                </span>
              ))}
              {hiddenCount > 0 ? <span className="studio-ms-more">+{hiddenCount}</span> : null}
            </>
          )}
        </div>
        <span className="studio-ms-caret" data-open={open}>
          <Icon name="caret" size={12} />
        </span>
      </div>

      {open
        ? createPortal(
            <div ref={menuRef} className="studio-ms-pop" style={menuStyle} role="listbox" aria-multiselectable="true">
              <div className="studio-ms-search">
                <Icon name="search" size={13} />
                <input
                  ref={inputRef}
                  type="text"
                  value={query}
                  placeholder={searchPlaceholder}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && trimmedQuery) {
                      e.preventDefault()
                      if (canAddCustom) addCustom(trimmedQuery)
                      else if (filtered.length === 1) toggle(filtered[0]!.value)
                    }
                  }}
                />
                {onRefresh ? (
                  <button
                    type="button"
                    className="studio-icon-action"
                    title="刷新列表"
                    aria-label="刷新列表"
                    disabled={loading}
                    onClick={() => onRefresh()}
                  >
                    <Icon name="refresh" size={13} />
                  </button>
                ) : null}
              </div>

              <div className="studio-ms-list">
                {canAddCustom ? (
                  <button
                    type="button"
                    className="studio-ms-opt is-add"
                    onClick={() => addCustom(trimmedQuery)}
                  >
                    <Icon name="plus" size={13} />
                    <span>添加自定义 ID：<code>{trimmedQuery}</code></span>
                  </button>
                ) : null}

                {loading ? (
                  <div className="studio-ms-empty">正在加载列表…</div>
                ) : filtered.length > 0 ? (
                  filtered.map((opt) => {
                    const checked = selectedSet.has(opt.value)
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        aria-selected={checked}
                        className={`studio-ms-opt${checked ? ' is-selected' : ''}`}
                        onClick={() => toggle(opt.value)}
                      >
                        <span className={`studio-ms-box${checked ? ' is-checked' : ''}`}>
                          {checked ? <Icon name="check" size={10} /> : null}
                        </span>
                        <span className="studio-ms-opt-copy">
                          <strong>{opt.label}</strong>
                          <small>{opt.sub ? `${opt.sub} · ${opt.value}` : opt.value}</small>
                        </span>
                      </button>
                    )
                  })
                ) : !canAddCustom ? (
                  <div className="studio-ms-empty">{emptyHint}</div>
                ) : null}
              </div>

              {values.length > 0 ? (
                <div className="studio-ms-foot">
                  <span>已选 {values.length} 项</span>
                  <button type="button" className="sm" onClick={() => onChange([])}>
                    清空
                  </button>
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
