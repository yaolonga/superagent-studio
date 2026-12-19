import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from '../components/Icons'

const compactScreen = '(max-width: 720px)'

export function useNavigationDrawer() {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [mobile, setMobile] = useState(() => window.matchMedia(compactScreen).matches)
  const [open, setOpen] = useState(false)
  const show = () => {
    const dialog = dialogRef.current
    if (!dialog) return
    dialog.showModal()
    dialog.querySelector<HTMLButtonElement>('.nav-icon-button')?.focus()
    setOpen(true)
  }
  const close = useCallback(() => {
    dialogRef.current?.close()
    setOpen(false)
  }, [])

  useEffect(() => {
    const media = window.matchMedia(compactScreen)
    const resize = () => {
      setMobile(media.matches)
      close()
    }
    media.addEventListener('change', resize)
    window.addEventListener('hashchange', close)
    return () => {
      media.removeEventListener('change', resize)
      window.removeEventListener('hashchange', close)
    }
  }, [close])

  return { mobile, open, show, close, dialogRef }
}

type Drawer = ReturnType<typeof useNavigationDrawer>

export function MenuButton({ drawer }: { drawer: Drawer }) {
  if (!drawer.mobile) return null
  return (
    <button
      type="button"
      className="nav-icon-button"
      aria-label="打开导航菜单"
      aria-haspopup="dialog"
      aria-controls="navigation-drawer"
      aria-expanded={drawer.open}
      onClick={drawer.show}
    >
      <Icon name="menu" size={22} />
    </button>
  )
}

export function NavigationDrawer({ drawer, children }: { drawer: Drawer; children: ReactNode }) {
  if (!drawer.mobile) return children
  return (
    <dialog
      ref={drawer.dialogRef}
      id="navigation-drawer"
      className="nav-drawer"
      aria-label="导航菜单"
      onCancel={drawer.close}
    >
      {children}
      <button type="button" className="nav-scrim" tabIndex={-1} aria-label="收起菜单" onClick={drawer.close} />
    </dialog>
  )
}
