import type { AssistantModelOption } from '@shared/assistant'
import { type CSSProperties, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../Icons'
import { ModelIcon, detectModelVendor } from '../ModelIcon'

interface ModelTreePickerProps {
  models: AssistantModelOption[]
  value: string
  disabled?: boolean
  onChange(nextKey: string): void
}

interface SubGroup {
  prefix: string
  items: AssistantModelOption[]
}

interface ProviderGroup {
  provider: string
  displayName: string
  api: string
  hasKey: boolean
  subGroups: SubGroup[]
  ungrouped: AssistantModelOption[]
  total: number
}

function buildGroups(models: AssistantModelOption[]): ProviderGroup[] {
  const byProvider = new Map<string, AssistantModelOption[]>()
  for (const item of models) {
    const list = byProvider.get(item.provider) ?? []
    list.push(item)
    byProvider.set(item.provider, list)
  }

  const groups: ProviderGroup[] = []
  for (const [provider, list] of byProvider.entries()) {
    const first = list[0]!
    const prefixMap = new Map<string, AssistantModelOption[]>()
    const ungrouped: AssistantModelOption[] = []
    for (const item of list) {
      const slash = item.model.indexOf('/')
      if (slash > 0 && slash < item.model.length - 1) {
        const prefix = item.model.slice(0, slash)
        const bucket = prefixMap.get(prefix) ?? []
        bucket.push(item)
        prefixMap.set(prefix, bucket)
      } else {
        ungrouped.push(item)
      }
    }
    const subGroups: SubGroup[] = [...prefixMap.entries()].map(([prefix, items]) => ({
      prefix,
      items,
    }))
    groups.push({
      provider,
      displayName: first.displayName,
      api: first.api,
      hasKey: first.hasKey,
      subGroups,
      ungrouped,
      total: list.length,
    })
  }
  return groups
}

function shortModelName(model: string): string {
  const slash = model.indexOf('/')
  return slash > 0 && slash < model.length - 1 ? model.slice(slash + 1) : model
}

export function ModelTreePicker({ models, value, disabled, onChange }: ModelTreePickerProps) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [collapsedProviders, setCollapsedProviders] = useState<Set<string>>(new Set())
  const [collapsedPrefixes, setCollapsedPrefixes] = useState<Set<string>>(new Set())
  const [style, setStyle] = useState<CSSProperties>({})

  const current = useMemo(
    () => models.find((item) => `${item.provider}::${item.model}` === value),
    [models, value],
  )

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase()
    if (!term) return models
    return models.filter((item) =>
      `${item.displayName} ${item.provider} ${item.model} ${item.api}`.toLowerCase().includes(term),
    )
  }, [models, query])

  const groups = useMemo(() => buildGroups(filtered), [filtered])
  const searching = query.trim().length > 0

  useEffect(() => {
    if (!open) return
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.min(300, window.innerWidth - 20)
      const spaceAbove = rect.top - 16
      const spaceBelow = window.innerHeight - rect.bottom - 16
      const openUp = spaceBelow < 240 && spaceAbove >= 140
      setStyle({
        width,
        left: Math.max(10, Math.min(rect.left, window.innerWidth - width - 10)),
        maxHeight: Math.min(380, Math.max(160, openUp ? spaceAbove : spaceBelow)),
        ...(openUp ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }),
      })
    }
    updatePosition()
    window.setTimeout(() => searchRef.current?.focus(), 20)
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
        triggerRef.current?.focus()
      }
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [open])

  const toggleProvider = (provider: string) => {
    setCollapsedProviders((prev) => {
      const next = new Set(prev)
      if (next.has(provider)) next.delete(provider)
      else next.add(provider)
      return next
    })
  }

  const togglePrefix = (key: string) => {
    setCollapsedPrefixes((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const pick = (item: AssistantModelOption) => {
    const key = `${item.provider}::${item.model}`
    setOpen(false)
    setQuery('')
    if (key !== value) onChange(key)
    triggerRef.current?.focus()
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="studio-codex-chip studio-model-trigger"
        disabled={disabled || !models.length}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={current ? `${current.displayName} / ${current.model} (${current.api})` : '选择模型'}
        onClick={() => setOpen((prev) => !prev)}
      >
        {current ? <ModelIcon model={current.model} provider={current.provider} size={14} /> : null}
        <span className="studio-model-trigger-name">
          {current ? shortModelName(current.model) : '选择模型'}
        </span>
        <Icon name="caret" size={11} />
      </button>

      {open
        ? createPortal(
            <div ref={menuRef} className="studio-model-popover" style={style} role="listbox" aria-label="选择助手模型">
              <div className="studio-model-search">
                <Icon name="search" size={13} />
                <input
                  ref={searchRef}
                  type="search"
                  value={query}
                  placeholder="搜索模型或提供商…"
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>

              <div className="studio-model-tree">
                {groups.length ? (
                  groups.map((group) => {
                    const providerClosed = !searching && collapsedProviders.has(group.provider)
                    return (
                      <div key={group.provider} className="studio-model-group">
                        <button
                          type="button"
                          className="studio-model-group-head"
                          aria-expanded={!providerClosed}
                          onClick={() => toggleProvider(group.provider)}
                        >
                          <span className="studio-model-caret" data-open={!providerClosed}>
                            <Icon name="caret" size={11} />
                          </span>
                          {detectModelVendor('', group.provider) !== 'default' ? (
                            <ModelIcon model="" provider={group.provider} size={14} />
                          ) : null}
                          <strong>{group.displayName}</strong>
                          <span className="studio-model-group-meta">{group.api}</span>
                          {!group.hasKey ? <span className="studio-model-nokey">无密钥</span> : null}
                          <span className="studio-model-count">{group.total}</span>
                        </button>

                        {!providerClosed ? (
                          <div className="studio-model-group-body">
                            {group.subGroups.map((sub) => {
                              const subKey = `${group.provider}::${sub.prefix}`
                              const subClosed = !searching && collapsedPrefixes.has(subKey)
                              return (
                                <div key={subKey} className="studio-model-subgroup">
                                  <button
                                    type="button"
                                    className="studio-model-subhead"
                                    aria-expanded={!subClosed}
                                    onClick={() => togglePrefix(subKey)}
                                  >
                                    <span className="studio-model-caret" data-open={!subClosed}>
                                      <Icon name="caret" size={10} />
                                    </span>
                                    <span>{sub.prefix}</span>
                                    <span className="studio-model-count">{sub.items.length}</span>
                                  </button>
                                  {!subClosed ? (
                                    <div className="studio-model-items">
                                      {sub.items.map((item) => {
                                        const key = `${item.provider}::${item.model}`
                                        const selected = key === value
                                        return (
                                          <button
                                            key={key}
                                            type="button"
                                            role="option"
                                            aria-selected={selected}
                                            className={`studio-model-item${selected ? ' is-selected' : ''}`}
                                            onClick={() => pick(item)}
                                          >
                                            <span className="studio-model-item-main" title={item.model}>
                                              <ModelIcon model={item.model} provider={item.provider} size={14} />
                                              <span>{shortModelName(item.model)}</span>
                                            </span>
                                            {selected ? <Icon name="check" size={13} /> : null}
                                          </button>
                                        )
                                      })}
                                    </div>
                                  ) : null}
                                </div>
                              )
                            })}

                            {group.ungrouped.length ? (
                              <div className="studio-model-items">
                                {group.ungrouped.map((item) => {
                                  const key = `${item.provider}::${item.model}`
                                  const selected = key === value
                                  return (
                                    <button
                                      key={key}
                                      type="button"
                                      role="option"
                                      aria-selected={selected}
                                      className={`studio-model-item${selected ? ' is-selected' : ''}`}
                                      onClick={() => pick(item)}
                                    >
                                      <span className="studio-model-item-main" title={item.model}>
                                        <ModelIcon model={item.model} provider={item.provider} size={14} />
                                        <span>{item.model}</span>
                                      </span>
                                      {selected ? <Icon name="check" size={13} /> : null}
                                    </button>
                                  )
                                })}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    )
                  })
                ) : (
                  <div className="studio-model-empty">没有匹配的模型</div>
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
