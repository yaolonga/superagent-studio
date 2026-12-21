import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface DropdownOption {
  value: string
  label: string
  sub?: string
}

interface DropdownProps {
  value: string
  options: DropdownOption[]
  placeholder?: string
  disabled?: boolean
  searchable?: boolean
  searchPlaceholder?: string
  className?: string
  onChange: (value: string) => void
}

export function Dropdown({
  value,
  options,
  placeholder = '（未选择）',
  disabled = false,
  searchable = false,
  searchPlaceholder = '搜索选项…',
  className,
  onChange,
}: DropdownProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [menuStyle, setMenuStyle] = useState<CSSProperties>()
  const ref = useRef<HTMLDivElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const current = options.find((o) => o.value === value)

  const updatePosition = useCallback(() => {
    const trigger = btnRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const gap = 4
    const margin = 12
    const spaceBelow = window.innerHeight - rect.bottom - margin
    const spaceAbove = rect.top - margin
    const openUp = spaceBelow < 200 && spaceAbove > spaceBelow
    const maxHeight = Math.max(120, Math.min(310, (openUp ? spaceAbove : spaceBelow) - gap))
    const width = Math.min(Math.max(rect.width, 160), window.innerWidth - margin * 2)
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin))
    setMenuStyle({
      position: 'fixed',
      left,
      right: 'auto',
      width,
      maxHeight,
      zIndex: 1000,
      ...(openUp ? { top: 'auto', bottom: window.innerHeight - rect.top + gap } : { top: rect.bottom + gap, bottom: 'auto' }),
    })
  }, [])

  useLayoutEffect(() => {
    if (!open) {
      setMenuStyle(undefined)
      return
    }
    updatePosition()
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) {
      setQuery('')
      return
    }
    if (searchable) {
      queueMicrotask(() => searchRef.current?.focus())
    }
    const onDocClick = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    const onViewportChange = (event: Event) => {
      if (event.type === 'scroll' && menuRef.current?.contains(event.target as Node)) return
      updatePosition()
    }
    document.addEventListener('click', onDocClick)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
    return () => {
      document.removeEventListener('click', onDocClick)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
    }
  }, [open, searchable, updatePosition])

  const normalized = query.trim().toLowerCase()
  const filtered = searchable && normalized
    ? options.filter(
        (opt) =>
          opt.label.toLowerCase().includes(normalized) ||
          opt.value.toLowerCase().includes(normalized) ||
          (opt.sub ? opt.sub.toLowerCase().includes(normalized) : false),
      )
    : options

  return (
    <div ref={ref} className={`dd${open ? ' open' : ''}${className ? ` ${className}` : ''}`}>
      <button
        ref={btnRef}
        type="button"
        className="dd-btn"
        disabled={disabled}
        onClick={() => !disabled && setOpen((v) => !v)}
      >
        <span className="dd-value" title={current?.label ?? placeholder}>
          {current?.label ?? placeholder}
        </span>
        {current?.sub ? <span className="dd-btn-sub">{current.sub}</span> : null}
        <svg
          className="dd-caret"
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      <div ref={menuRef} className="dd-menu" role="listbox" style={menuStyle}>
        {searchable && (
          <div className="dd-search">
            <input
              ref={searchRef}
              type="search"
              value={query}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        )}
        <div className="dd-list">
          {filtered.length ? (
            filtered.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`dd-item${opt.value === value ? ' selected' : ''}`}
                title={opt.sub ? `${opt.label} (${opt.sub})` : opt.label}
                onClick={() => {
                  onChange(opt.value)
                  setOpen(false)
                }}
              >
                <span className="dd-item-label">{opt.label}</span>
                {opt.sub ? <span className="dd-sub">{opt.sub}</span> : null}
              </button>
            ))
          ) : (
            <div className="dd-empty">{searchable && normalized ? '没有匹配的选项' : '（没有可选项）'}</div>
          )}
        </div>
      </div>
    </div>
  )
}
