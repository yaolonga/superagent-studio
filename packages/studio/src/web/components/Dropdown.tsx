import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icons'

export interface DropdownOption {
  value: string
  label: string
  sub?: string
  icon?: ReactNode
  disabled?: boolean
  divider?: boolean
}

interface DropdownProps {
  id?: string
  'aria-label'?: string
  value: string
  options: DropdownOption[]
  placeholder?: string
  disabled?: boolean
  required?: boolean
  searchable?: boolean
  searchPlaceholder?: string
  /** Accept free text as well as suggestions (model IDs, host addresses). */
  editable?: boolean
  maxLength?: number
  className?: string
  style?: CSSProperties
  variant?: 'project'
  onChange: (value: string) => void
}

function menuPosition(trigger: HTMLElement, wide: boolean): CSSProperties {
  const rect = trigger.getBoundingClientRect()
  const margin = 10
  const gap = 5
  const viewport = window.visualViewport
  const top = viewport?.offsetTop ?? 0
  const bottom = top + (viewport?.height ?? window.innerHeight)
  const spaceBelow = bottom - rect.bottom - margin - gap
  const spaceAbove = rect.top - top - margin - gap
  const openUp = spaceBelow < 210 && spaceAbove > spaceBelow
  const width = Math.min(Math.max(rect.width, wide ? 286 : 190), window.innerWidth - margin * 2)
  return {
    width,
    left: Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)),
    maxHeight: Math.max(0, Math.min(wide ? 504 : 340, openUp ? spaceAbove : spaceBelow)),
    ...(openUp ? { bottom: window.innerHeight - rect.top + gap } : { top: rect.bottom + gap }),
  }
}

export function Dropdown({
  id, 'aria-label': label, value, options, placeholder = '请选择', disabled, required,
  searchable = options.length > 8, searchPlaceholder = '搜索选项…', editable, maxLength,
  className, style, variant, onChange,
}: DropdownProps) {
  const listId = useId()
  const root = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [position, setPosition] = useState<CSSProperties>()
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState<string>()
  const trigger = () => root.current?.querySelector<HTMLElement>('.dd-btn')

  const wide = variant === 'project'
  const withSearch = searchable && !editable
  const current = options.find(option => option.value === value)
  const term = position ? query.trim().toLowerCase() : ''
  const filtered = term ? options.filter(option =>
    [option.label, option.value, option.sub].some(text => text?.toLowerCase().includes(term))) : options
  const enabled = filtered.filter(option => !option.disabled)
  const active = enabled.find(option => option.value === highlight) ?? (editable ? undefined : enabled[0])
  const open = !!position && !disabled && (!editable || filtered.length > 0)
  const activeId = active && open ? listId + '-' + filtered.indexOf(active) : undefined

  const show = (filter = '', initial = value) => {
    const anchor = trigger()
    if (!anchor || anchor.matches(':disabled') || (editable && !options.length)) return
    setQuery(filter)
    setHighlight(initial)
    setPosition(menuPosition(anchor, wide))
  }
  const close = (restoreFocus = false) => {
    setPosition(undefined)
    if (restoreFocus) trigger()?.focus({ preventScroll: true })
  }
  const choose = (option: DropdownOption) => {
    if (option.disabled || trigger()?.matches(':disabled')) return
    close(true)
    if (option.value !== value) onChange(option.value)
  }

  useEffect(() => {
    if (!open) setPosition(undefined)
  }, [open])

  useEffect(() => {
    if (!open) return
    const anchor = trigger()!
    const visibility = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) setPosition(undefined)
    })
    visibility.observe(anchor)
    search.current?.focus({ preventScroll: true })
    const dismiss = (event: Event) => {
      const target = event.target as Node
      if (!root.current?.contains(target) && !menu.current?.contains(target)) setPosition(undefined)
    }
    const reposition = (event: Event) => {
      if (event.target instanceof Node && menu.current?.contains(event.target)) return
      if (!anchor.getClientRects().length) setPosition(undefined)
      else setPosition(menuPosition(anchor, wide))
    }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('focusin', dismiss, true)
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    window.visualViewport?.addEventListener('resize', reposition)
    return () => {
      visibility.disconnect()
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('focusin', dismiss, true)
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
      window.visualViewport?.removeEventListener('resize', reposition)
    }
  }, [open, wide])

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId, term])

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || (editable && !options.length)) return
    const key = event.key
    const typing = event.target instanceof HTMLInputElement
    if (key === 'Tab') {
      if (open) close(true)
      return
    }
    if (open && key === 'Escape') close(true)
    else if (key === 'ArrowDown' || key === 'ArrowUp' || ((!typing || (withSearch && !query)) && (key === 'Home' || key === 'End'))) {
      const index = active ? enabled.indexOf(active) : -1
      const last = enabled.length - 1
      const next = key === 'Home' ? 0 : key === 'End' ? last
        : key === 'ArrowDown' ? Math.min(last, index + 1) : index < 0 ? last : Math.max(0, index - 1)
      if (open) setHighlight(enabled[next]?.value)
      else show('', key === 'Home' || key === 'End' ? enabled[next]?.value : value)
    } else if (open && (key === 'Enter' || (!typing && key === ' '))) {
      if (active) choose(active)
      else if (editable) close()
    } else if (!typing && key.length === 1 && key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (withSearch) show(key, '')
      else {
        const match = enabled.find(option => option.label.toLowerCase().startsWith(key.toLowerCase()))
        if (match) show('', match.value)
      }
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  const common = {
    id, disabled, role: 'combobox', 'aria-label': label, 'aria-required': required,
    'aria-controls': open ? listId : undefined, 'aria-expanded': open,
    'aria-activedescendant': withSearch ? undefined : activeId,
  }
  return (
    <div ref={root} className={['dd', className, wide && 'dd-project', open && 'open'].filter(Boolean).join(' ')} style={style} onKeyDown={onKeyDown}>
      {editable ? (
        <input {...common} className="dd-btn" value={value} required={required} maxLength={maxLength}
          placeholder={placeholder} autoComplete="off" spellCheck={false} aria-autocomplete="list"
          onClick={() => show()} onChange={event => { onChange(event.target.value); show(event.target.value, '') }} />
      ) : (
        <button {...common} type="button" className="dd-btn" onClick={() => open ? close() : show()}>
          {current?.icon}
          <span className="dd-value" title={current?.label ?? placeholder} data-placeholder={!current}>
            {current?.label ?? placeholder}
          </span>
          {current?.sub && !wide && <span className="dd-btn-sub" title={current.sub}>{current.sub}</span>}
          <span className="dd-caret"><Icon name={wide ? 'switch' : 'caret'} size={15} /></span>
        </button>
      )}
      {required && !editable && <input type="text" className="sr-only" tabIndex={-1} aria-hidden="true" required
        disabled={disabled} value={current && !current.disabled ? value : ''} onChange={() => {}}
        onInvalid={event => { event.preventDefault(); trigger()?.focus(); show() }} />}
      {open && createPortal(
        <div ref={menu} className="dd-menu" data-variant={variant} style={position} onClick={event => event.stopPropagation()}>
          {withSearch && (
            <div className="dd-search">
              <Icon name="search" size={16} />
              <input ref={search} type="search" value={query} placeholder={searchPlaceholder} autoComplete="off"
                aria-label={searchPlaceholder} aria-controls={listId} aria-activedescendant={activeId}
                onChange={event => { setQuery(event.target.value); setHighlight(undefined) }} />
            </div>
          )}
          <div id={listId} className="dd-list" role="listbox" aria-label={label ?? placeholder}>
            {filtered.map((option, index) => (
              <div key={option.value + ':' + index} id={listId + '-' + index} role="option" className="dd-item"
                aria-selected={option.value === value} aria-disabled={option.disabled} data-active={option === active}
                data-divider={option.divider && index < filtered.length - 1 ? 'true' : undefined}
                title={option.sub ? option.label + ' · ' + option.sub : option.label}
                onMouseMove={() => { if (!option.disabled && option !== active) setHighlight(option.value) }}
                onMouseDown={event => event.preventDefault()} onClick={() => choose(option)}>
                {option.icon}
                <span className="dd-item-text">
                  <span className="dd-item-label">{option.label}</span>
                  {option.sub && <span className="dd-sub">{option.sub}</span>}
                </span>
                {option.value === value && <Icon name="check" size={16} />}
              </div>
            ))}
          </div>
          {!filtered.length && <div className="dd-empty" role="status">{term ? '没有匹配的选项' : '暂无可选项'}</div>}
        </div>,
        // A modal dialog and its descendants are in the browser's top layer.
        root.current?.closest('dialog[open]') ?? document.body,
      )}
    </div>
  )
}
