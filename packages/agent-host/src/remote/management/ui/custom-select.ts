export const customSelectScript = String.raw`
let openDropdownClose = null

function closeOpenDropdown() {
  if (openDropdownClose) {
    const fn = openDropdownClose
    openDropdownClose = null
    fn()
  }
}

function positionDropdownMenu(anchor, menu) {
  const rect = anchor.getBoundingClientRect()
  const width = Math.max(rect.width, 160)
  const vw = window.innerWidth || 1024
  const vh = window.innerHeight || 768
  const left = Math.max(8, Math.min(rect.left, vw - width - 8))
  menu.style.width = width + 'px'
  menu.style.left = left + 'px'
  menu.style.top = '0px'
  menu.style.maxHeight = '248px'
  menu.hidden = false
  const menuHeight = Math.min(menu.scrollHeight || 180, 248)
  const spaceBelow = vh - rect.bottom - 10
  const spaceAbove = rect.top - 10
  if (spaceBelow >= Math.min(menuHeight, 160) || spaceBelow >= spaceAbove) {
    menu.style.top = Math.min(vh - 48, rect.bottom + 5) + 'px'
    menu.style.maxHeight = Math.max(110, Math.min(248, spaceBelow)) + 'px'
  } else {
    const avail = Math.max(110, Math.min(248, spaceAbove))
    menu.style.maxHeight = avail + 'px'
    menu.style.top = Math.max(8, rect.top - Math.min(menuHeight, avail) - 5) + 'px'
  }
}

function makeCheckSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.classList.add('cselect-check')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M3.5 8.5 6.5 11.5 12.5 4.5')
  svg.append(path)
  return svg
}

function makeChevronSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.classList.add('cselect-chevron')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M4.5 6.25 8 9.75l3.5-3.5')
  svg.append(path)
  return svg
}

function syncSelectUi(select) {
  if (!select || !select._cselect) return
  const { trigger, label } = select._cselect
  const selected = select.options[select.selectedIndex] || select.options[0]
  label.textContent = selected ? selected.textContent : ''
  label.classList.toggle('is-muted', !selected || selected.value === '')
  trigger.disabled = !!select.disabled
}

function enhanceSelect(select) {
  if (!select || select.tagName !== 'SELECT') return
  if (select._cselect) { syncSelectUi(select); return }
  const wrap = document.createElement('div')
  wrap.className = 'cselect'
  select.parentNode?.insertBefore(wrap, select)
  wrap.append(select)
  select.classList.add('cselect-native')
  select.tabIndex = -1
  select.setAttribute('aria-hidden', 'true')

  const trigger = document.createElement('button')
  trigger.type = 'button'
  trigger.className = 'cselect-trigger'
  trigger.setAttribute('aria-haspopup', 'listbox')
  trigger.setAttribute('aria-expanded', 'false')
  const label = document.createElement('span')
  label.className = 'cselect-label'
  trigger.append(label, makeChevronSvg())

  const menu = document.createElement('div')
  menu.className = 'cselect-menu'
  menu.setAttribute('role', 'listbox')
  menu.hidden = true
  wrap.append(trigger, menu)

  let isOpen = false
  let activeIndex = -1

  const close = () => {
    if (!isOpen) return
    isOpen = false
    wrap.classList.remove('is-open')
    trigger.setAttribute('aria-expanded', 'false')
    menu.hidden = true
    activeIndex = -1
  }

  const pick = (value) => {
    const changed = select.value !== value
    select.value = value
    syncSelectUi(select)
    close()
    trigger.focus()
    if (changed) {
      select.dispatchEvent(new Event('input', { bubbles: true }))
      select.dispatchEvent(new Event('change', { bubbles: true }))
    }
  }

  const renderMenu = () => {
    menu.replaceChildren()
    const options = Array.from(select.options)
    options.forEach((opt, idx) => {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'cselect-item'
      item.setAttribute('role', 'option')
      const isSelected = idx === select.selectedIndex
      item.setAttribute('aria-selected', String(isSelected))
      if (opt.disabled) item.disabled = true
      if (isSelected && activeIndex < 0) activeIndex = idx
      const text = document.createElement('span')
      text.className = 'cselect-item-text'
      text.textContent = opt.textContent
      item.append(text)
      if (isSelected) item.append(makeCheckSvg())
      item.addEventListener('click', event => {
        event.preventDefault()
        event.stopPropagation()
        if (!opt.disabled) pick(opt.value)
      })
      menu.append(item)
    })
  }

  const open = () => {
    if (select.disabled) return
    closeOpenDropdown()
    isOpen = true
    activeIndex = -1
    renderMenu()
    wrap.classList.add('is-open')
    trigger.setAttribute('aria-expanded', 'true')
    positionDropdownMenu(trigger, menu)
    openDropdownClose = close
    const selectedItem = menu.querySelector('[aria-selected="true"]')
    selectedItem?.scrollIntoView?.({ block: 'nearest' })
  }

  trigger.addEventListener('click', event => {
    event.preventDefault()
    event.stopPropagation()
    if (isOpen) { close(); openDropdownClose = null }
    else open()
  })

  trigger.addEventListener('keydown', event => {
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault()
      event.stopPropagation()
      close()
      openDropdownClose = null
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!isOpen) { open(); return }
      const items = Array.from(menu.querySelectorAll('.cselect-item:not(:disabled)'))
      if (!items.length) return
      const cur = items.findIndex(el => el.classList.contains('is-active'))
      const dir = event.key === 'ArrowDown' ? 1 : -1
      const next = cur < 0 ? (dir > 0 ? 0 : items.length - 1) : (cur + dir + items.length) % items.length
      items.forEach((el, i) => el.classList.toggle('is-active', i === next))
      items[next].scrollIntoView?.({ block: 'nearest' })
      return
    }
    if (event.key === 'Enter' && isOpen) {
      const active = menu.querySelector('.cselect-item.is-active:not(:disabled)')
      if (active) {
        event.preventDefault()
        active.click()
      }
    }
  })

  select.addEventListener('change', () => syncSelectUi(select))
  select.addEventListener('input', () => syncSelectUi(select))
  if (typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(() => {
      syncSelectUi(select)
      if (isOpen) renderMenu()
    })
    observer.observe(select, { childList: true, attributes: true, attributeFilter: ['disabled'], subtree: true })
  }

  select._cselect = { wrap, trigger, label, menu, close }
  syncSelectUi(select)
}

function enhanceCombobox(input, getOptions) {
  if (!input || input._ccombo) return
  const wrap = document.createElement('div')
  wrap.className = 'ccombo'
  input.parentNode?.insertBefore(wrap, input)
  wrap.append(input)

  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'ccombo-toggle'
  toggle.setAttribute('aria-label', '展开候选列表')
  toggle.append(makeChevronSvg())

  const menu = document.createElement('div')
  menu.className = 'cselect-menu'
  menu.setAttribute('role', 'listbox')
  menu.hidden = true
  wrap.append(toggle, menu)

  let isOpen = false

  const close = () => {
    if (!isOpen) return
    isOpen = false
    wrap.classList.remove('is-open')
    menu.hidden = true
  }

  const pick = (value) => {
    input.value = value
    close()
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    input.focus()
  }

  const renderMenu = (filterQuery) => {
    const options = getOptions() || []
    const q = (filterQuery || '').trim().toLowerCase()
    const filtered = q
      ? options.filter(opt => opt.value === '' || opt.label.toLowerCase().includes(q) || opt.value.toLowerCase().includes(q))
      : options
    menu.replaceChildren()
    if (!filtered.length) {
      const empty = document.createElement('div')
      empty.className = 'cselect-empty'
      empty.textContent = '无匹配模型，可直接回车使用自定义值'
      menu.append(empty)
      return
    }
    const curVal = input.value.trim()
    for (const opt of filtered) {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'cselect-item'
      item.setAttribute('role', 'option')
      const isSelected = curVal === opt.value
      item.setAttribute('aria-selected', String(isSelected))
      const text = document.createElement('span')
      text.className = 'cselect-item-text' + (opt.value ? ' mono' : '')
      text.textContent = opt.label
      item.append(text)
      if (isSelected) item.append(makeCheckSvg())
      item.addEventListener('mousedown', event => {
        event.preventDefault()
        event.stopPropagation()
        pick(opt.value)
      })
      menu.append(item)
    }
  }

  const open = (filterQuery = '') => {
    if (input.disabled) return
    closeOpenDropdown()
    isOpen = true
    renderMenu(filterQuery)
    wrap.classList.add('is-open')
    positionDropdownMenu(wrap, menu)
    openDropdownClose = close
  }

  toggle.addEventListener('click', event => {
    event.preventDefault()
    event.stopPropagation()
    if (isOpen) { close(); openDropdownClose = null }
    else { input.focus(); open('') }
  })
  input.addEventListener('focus', () => {
    if (!isOpen && (getOptions() || []).length) open('')
  })
  input.addEventListener('input', () => {
    if (isOpen) { renderMenu(input.value); positionDropdownMenu(wrap, menu) }
  })
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault()
      event.stopPropagation()
      close()
      openDropdownClose = null
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!isOpen) { open(''); return }
      event.preventDefault()
      const items = Array.from(menu.querySelectorAll('.cselect-item:not(:disabled)'))
      if (!items.length) return
      const cur = items.findIndex(el => el.classList.contains('is-active'))
      const dir = event.key === 'ArrowDown' ? 1 : -1
      const next = cur < 0 ? (dir > 0 ? 0 : items.length - 1) : (cur + dir + items.length) % items.length
      items.forEach((el, i) => el.classList.toggle('is-active', i === next))
      items[next].scrollIntoView?.({ block: 'nearest' })
      return
    }
    if (event.key === 'Enter' && isOpen) {
      const active = menu.querySelector('.cselect-item.is-active:not(:disabled)')
      if (active) {
        event.preventDefault()
        active.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      }
    }
  })

  input._ccombo = { wrap, toggle, menu, close }
}

function enhanceAllSelects(root = document) {
  for (const select of root.querySelectorAll('select')) enhanceSelect(select)
}

function syncAllSelects(root = document) {
  for (const select of root.querySelectorAll('select')) syncSelectUi(select)
}

document.addEventListener('click', event => {
  if (!openDropdownClose) return
  if (event.target?.closest?.('.cselect, .ccombo')) return
  closeOpenDropdown()
})
window.addEventListener('resize', closeOpenDropdown)
window.addEventListener('scroll', event => {
  if (openDropdownClose && !event.target?.classList?.contains('cselect-menu')) closeOpenDropdown()
}, true)
`
