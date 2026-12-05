// Оформление окна: тема (или «Как в Windows»), свой цвет акцента, полупрозрачность, палитра терминала.
// Цвета тем лежат в @shared/themes — их же берёт главный процесс для рамки окна.

import type { ITheme } from '@xterm/xterm'
import { accentVars, alpha, resolveTheme, THEMES, type ThemeDef } from '@shared/themes'
import type { Settings, ThemeId } from '@shared/types'

const systemDark = window.matchMedia('(prefers-color-scheme: dark)')

/** Какая тема действует сейчас (с учётом режима «Как в Windows»). */
export function effectiveTheme(s: Settings): ThemeId {
  return resolveTheme(s, systemDark.matches)
}

/** Тема, по которой красится терминал: своя схема или как у окна. */
function terminalThemeDef(s: Settings): ThemeDef {
  return THEMES[s.terminal.scheme === 'theme' ? effectiveTheme(s) : s.terminal.scheme]
}

/** Палитра терминала. Свой акцент перекрашивает курсор и выделение, если схема — «как у окна». */
export function terminalTheme(s: Settings): ITheme {
  const def = terminalThemeDef(s)
  const palette: ITheme = { ...def.terminal }
  if (s.terminal.scheme === 'theme' && s.accent) {
    const a = def.dark ? 0.32 : 0.25
    palette.cursor = s.accent
    palette.selectionBackground = alpha(s.accent, a)
    palette.selectionInactiveBackground = alpha(s.accent, a * 0.56)
  }
  return palette
}

let shown = ''

/** Применить оформление к странице. Повторный вызов с теми же настройками ничего не делает. */
export function applyAppearance(s: Settings, glassSupported: boolean): void {
  const id = effectiveTheme(s)
  const theme = THEMES[id]
  const term = terminalThemeDef(s)
  const glass = s.glass && glassSupported
  const key = [id, s.accent ?? '', term.id, glass ? 'g' : ''].join('|')
  if (key === shown) return
  shown = key

  const vars: Record<string, string> = { ...theme.vars }
  if (s.accent) Object.assign(vars, accentVars(s.accent, theme.dark), { 'e-link': accentVars(s.accent, theme.dark)['accent-strong'] })
  // Фон вокруг терминала и активная вкладка терминала — цвета схемы терминала.
  vars['term-bg'] = term.terminal.background
  vars['term-fg'] = term.terminal.foreground
  // Полупрозрачное окно: крупные поверхности пропускают фон рабочего стола, всплывающие окна — нет.
  vars['glass-app'] = alpha(theme.vars['bg-app'], 0.55)
  vars['glass-title'] = alpha(theme.vars['bg-title'], 0.3)
  vars['glass-panel'] = alpha(theme.vars['bg-panel'], 0.62)
  vars['glass-panel-2'] = alpha(theme.vars['bg-panel-2'], 0.5)

  const root = document.documentElement
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(`--${name}`, value)
  root.style.colorScheme = theme.dark ? 'dark' : 'light'
  root.dataset.theme = id
  root.dataset.tone = theme.dark ? 'dark' : 'light'
  root.classList.toggle('glass', glass)
}

/** Система переключила светлое/тёмное оформление (важно для режима «Как в Windows»). */
export function onSystemThemeChange(fn: () => void): void {
  systemDark.addEventListener('change', fn)
}
