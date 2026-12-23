import { useEffect, useRef, useState } from 'react'
import { Icon, type IconName } from '../components/Icons'

const modes = [
  ['system', '跟随系统', 'monitor'], ['light', '浅色', 'sun'], ['dark', '深色', 'moon'],
] as const satisfies readonly (readonly [string, string, IconName])[]
const accents = [['ink', '石墨'], ['blue', '湖蓝'], ['green', '松绿'], ['purple', '鸢尾']] as const
export type Accent = (typeof accents)[number][0]
type ThemeMode = (typeof modes)[number][0]
export type FrameAppearance = { dark: boolean; accent: Accent }

function stored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try { return allowed.find((value) => value === localStorage.getItem(key)) ?? fallback } catch { return fallback }
}

export function useAppearance() {
  const [mode, setMode] = useState(() => stored('pm-theme', modes.map(([value]) => value), 'system'))
  const [accent, setAccent] = useState(() => stored('studio-accent', accents.map(([value]) => value), 'ink'))
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches)
  useEffect(() => {
    const query = matchMedia('(prefers-color-scheme: dark)')
    const update = () => setSystemDark(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  const dark = mode === 'dark' || (mode === 'system' && systemDark)
  useEffect(() => {
    document.body.toggleAttribute('data-ds-dark-theme', dark)
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
    document.documentElement.dataset.studioAccent = accent
    try { localStorage.setItem('pm-theme', mode); localStorage.setItem('studio-accent', accent) } catch { /* storage is optional */ }
  }, [mode, accent, dark])
  return { mode, accent, dark, setMode, setAccent }
}

export function Appearance({ value }: { value: ReturnType<typeof useAppearance> }) {
  const dialog = useRef<HTMLDialogElement>(null)
  return (
    <>
      <button type="button" className="studio-icon-action" title="主题与外观" aria-label="主题与外观" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}><Icon name="palette" size={20} /></button>
      <dialog ref={dialog} className="studio-appearance" aria-labelledby="studio-appearance-title">
        <div className="modal-head"><h2 id="studio-appearance-title">主题与外观</h2><button type="button" className="icon-btn" aria-label="关闭主题与外观" onClick={() => dialog.current?.close()}><Icon name="close" size={18} /></button></div>
        <div className="modal-body">
          <fieldset><legend>显示模式</legend><div className="studio-preferences">
            {modes.map(([mode, label, icon]) => (
              <label key={mode}><input type="radio" name="studio-mode" value={mode} checked={mode === value.mode} onChange={() => value.setMode(mode)} /><Icon name={icon} size={16} />{label}</label>
            ))}
          </div></fieldset>
          <fieldset><legend>主题色</legend><div className="studio-preferences studio-colors">
            {accents.map(([accent, label]) => (
              <label key={accent}><input type="radio" name="studio-accent" value={accent} checked={accent === value.accent} onChange={() => value.setAccent(accent)} /><span className="studio-swatch" data-color={accent} />{label}</label>
            ))}
          </div></fieldset>
        </div>
        <form method="dialog" className="modal-foot"><button className="primary" type="submit">完成</button></form>
      </dialog>
    </>
  )
}
