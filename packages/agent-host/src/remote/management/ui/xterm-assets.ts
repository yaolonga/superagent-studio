import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
export const xtermJs = readFileSync(require.resolve('@xterm/xterm/lib/xterm.js'), 'utf8')
export const xtermCss = readFileSync(require.resolve('@xterm/xterm/css/xterm.css'), 'utf8')
export const xtermFitJs = readFileSync(require.resolve('@xterm/addon-fit/lib/addon-fit.js'), 'utf8')
