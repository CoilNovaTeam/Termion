// Темы оформления Termion — цвета окна, редактора и терминала в одном месте.
// Окно берёт отсюда CSS-переменные и палитру терминала, главный процесс — цвета заголовка окна.

import type { ThemeId } from './types'

export interface TerminalPalette {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
  selectionBackground: string
  selectionInactiveBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

export interface ThemeDef {
  id: ThemeId
  label: string
  dark: boolean
  /** CSS-переменные окна (имена без «--»). */
  vars: Record<string, string>
  terminal: TerminalPalette
  /** Заголовок окна: фон, цвет системных кнопок и фон окна до загрузки. */
  chrome: { titlebar: string; symbol: string; background: string }
}

/** Порядок в настройках: сначала тёмные, потом светлые. */
export const THEME_IDS: readonly ThemeId[] = ['graphite', 'midnight', 'moss', 'dusk', 'amber', 'contrast', 'classic', 'light', 'sand', 'frost']

// ---------- цвета ----------

const HEX_RE = /^#[0-9a-f]{6}$/i

export function isHexColor(v: unknown): v is string {
  return typeof v === 'string' && HEX_RE.test(v)
}

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

const toHex = (c: number[]) => '#' + c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')

/** Цвет с прозрачностью: alpha('#3fb6a8', 0.15) → rgba(63, 182, 168, 0.15). */
export function alpha(hex: string, a: number): string {
  const [r, g, b] = rgb(hex)
  return `rgba(${r}, ${g}, ${b}, ${a})`
}

/** Смесь двух цветов: t = 0 — первый, 1 — второй. */
export function mix(hex: string, other: string, t: number): string {
  const a = rgb(hex)
  const b = rgb(other)
  return toHex(a.map((v, i) => v + (b[i] - v) * t))
}

/** Относительная яркость (0 — чёрный, 1 — белый), как в WCAG. */
export function luminance(hex: string): number {
  const lin = (v: number) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = rgb(hex).map(lin)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** Переменные акцента от одного цвета: ярче/темнее, полупрозрачный фон, текст на нём. */
export function accentVars(accent: string, dark: boolean): Record<string, string> {
  return {
    accent,
    'accent-strong': dark ? mix(accent, '#ffffff', 0.25) : mix(accent, '#000000', 0.15),
    'accent-soft': alpha(accent, dark ? 0.15 : 0.12),
    'on-accent': luminance(accent) > 0.4 ? mix(accent, '#000000', 0.82) : '#ffffff',
    'e-sel': alpha(accent, dark ? 0.28 : 0.18),
    'e-cursor': accent,
    sel: alpha(accent, dark ? 0.3 : 0.2)
  }
}

// ---------- построение темы из палитры ----------

interface Palette {
  dark: boolean
  app: string
  title: string
  panel: string
  panel2: string
  hover: string
  active: string
  input: string
  border: string
  borderStrong: string
  text: string
  textDim: string
  textFaint: string
  accent: string
  accentStrong: string
  onAccent: string
  ok: string
  warn: string
  err: string
  folder: string
  green: string
  blue: string
  yellow: string
  purple: string
  red: string
  /** Числа и константы в редакторе. */
  orange: string
  editorBg: string
  terminal: TerminalPalette
}

function build(id: ThemeId, label: string, p: Palette, extra: Record<string, string> = {}): ThemeDef {
  const d = p.dark
  const t = p.terminal
  const vars: Record<string, string> = {
    'bg-app': p.app,
    'bg-title': p.title,
    'bg-panel': p.panel,
    'bg-panel-2': p.panel2,
    'bg-hover': p.hover,
    'bg-active': p.active,
    'bg-input': p.input,
    border: p.border,
    'border-strong': p.borderStrong,
    text: p.text,
    'text-dim': p.textDim,
    'text-faint': p.textFaint,
    accent: p.accent,
    'accent-strong': p.accentStrong,
    'accent-soft': alpha(p.accent, d ? 0.15 : 0.12),
    'on-accent': p.onAccent,
    ok: p.ok,
    warn: p.warn,
    'warn-soft': alpha(p.warn, d ? 0.13 : 0.11),
    err: p.err,
    'err-soft': alpha(p.err, d ? 0.13 : 0.09),
    'c-folder': p.folder,
    'c-green': p.green,
    'c-blue': p.blue,
    'c-yellow': p.yellow,
    'c-purple': p.purple,
    'c-red': p.red,
    'e-bg': p.editorBg,
    'e-fg': t.foreground,
    'e-gutter': mix(p.textFaint, p.editorBg, 0.3),
    'e-gutter-bg': p.editorBg,
    'e-active': d ? 'rgba(255, 255, 255, 0.035)' : alpha(p.accent, 0.05),
    'e-sel': alpha(p.accent, d ? 0.28 : 0.18),
    'e-cursor': p.accent,
    'e-match': alpha(p.warn, d ? 0.2 : 0.16),
    'e-kw': t.magenta,
    'e-str': t.green,
    'e-com': p.textFaint,
    'e-num': p.orange,
    'e-fn': t.cyan,
    'e-type': t.yellow,
    'e-prop': t.blue,
    'e-var': t.yellow,
    'e-tag': t.red,
    'e-attr': t.yellow,
    'e-head': t.blue,
    'e-link': p.accentStrong,
    'e-meta': p.textDim,
    'e-op': p.textDim,
    'e-err': p.err,
    'term-bg': t.background,
    'term-fg': t.foreground,
    sel: alpha(p.accent, d ? 0.3 : 0.2),
    overlay: d ? 'rgba(4, 6, 10, 0.6)' : 'rgba(30, 36, 56, 0.3)',
    'row-h': d ? '28px' : '30px',
    radius: d ? '7px' : '8px',
    shadow: d ? '0 18px 50px rgba(0, 0, 0, 0.5)' : '0 18px 44px rgba(30, 40, 70, 0.18)',
    'tab-h': d ? '38px' : '40px',
    ...extra
  }
  return { id, label, dark: d, vars, terminal: t, chrome: { titlebar: p.title, symbol: d ? p.textDim : p.text, background: p.app } }
}

const sel = (accent: string, a = 0.3) => ({ selectionBackground: alpha(accent, a), selectionInactiveBackground: alpha(accent, a * 0.56) })

// ---------- первые три темы: значения из утверждённого макета, один в один ----------

const graphite: ThemeDef = {
  id: 'graphite',
  label: 'Графит',
  dark: true,
  vars: {
    'bg-app': '#131518',
    'bg-title': '#0f1114',
    'bg-panel': '#171a1e',
    'bg-panel-2': '#1d2126',
    'bg-hover': '#22272d',
    'bg-active': '#25313d',
    'bg-input': '#111316',
    border: '#23272d',
    'border-strong': '#333a43',
    text: '#e3e7eb',
    'text-dim': '#a2abb5',
    'text-faint': '#6b7480',
    accent: '#3fb6a8',
    'accent-strong': '#62d2c4',
    'accent-soft': 'rgba(63, 182, 168, 0.15)',
    'on-accent': '#06201d',
    ok: '#4cc38a',
    warn: '#e2b55a',
    'warn-soft': 'rgba(226, 181, 90, 0.13)',
    err: '#ef6b73',
    'err-soft': 'rgba(239, 107, 115, 0.13)',
    'c-folder': '#d4a656',
    'c-green': '#7fcf8e',
    'c-blue': '#73a9ff',
    'c-yellow': '#e0b85a',
    'c-purple': '#c792ea',
    'c-red': '#ef8a8a',
    'e-bg': '#111317',
    'e-fg': '#d6dce2',
    'e-gutter': '#4a535d',
    'e-gutter-bg': '#111317',
    'e-active': 'rgba(255, 255, 255, 0.035)',
    'e-sel': 'rgba(63, 182, 168, 0.28)',
    'e-cursor': '#3fb6a8',
    'e-match': 'rgba(226, 181, 90, 0.2)',
    'e-kw': '#c792ea',
    'e-str': '#9fd39a',
    'e-com': '#626c77',
    'e-num': '#f2a66b',
    'e-fn': '#7fd3c8',
    'e-type': '#e6c07b',
    'e-prop': '#73a9ff',
    'e-var': '#e6c07b',
    'e-tag': '#ef8a8a',
    'e-attr': '#e6c07b',
    'e-head': '#73a9ff',
    'e-link': '#62d2c4',
    'e-meta': '#8b95a1',
    'e-op': '#a2abb5',
    'e-err': '#ef6b73',
    'term-bg': '#0e1013',
    sel: 'rgba(63, 182, 168, 0.3)',
    overlay: 'rgba(4, 6, 8, 0.58)',
    'row-h': '28px',
    radius: '7px',
    shadow: '0 18px 50px rgba(0, 0, 0, 0.5)',
    'tab-h': '38px',
    'term-fg': '#d6dce2'
  },
  terminal: {
    background: '#0e1013',
    foreground: '#d6dce2',
    cursor: '#3fb6a8',
    cursorAccent: '#0e1013',
    selectionBackground: 'rgba(63, 182, 168, 0.32)',
    selectionInactiveBackground: 'rgba(63, 182, 168, 0.18)',
    black: '#1c2026',
    red: '#ef6b73',
    green: '#7fcf8e',
    yellow: '#e6c07b',
    blue: '#73a9ff',
    magenta: '#c792ea',
    cyan: '#5fd0c4',
    white: '#d6dce2',
    brightBlack: '#5c6670',
    brightRed: '#ff8a92',
    brightGreen: '#9be0a8',
    brightYellow: '#f0d49b',
    brightBlue: '#9cc2ff',
    brightMagenta: '#dcb0f5',
    brightCyan: '#86e3d8',
    brightWhite: '#ffffff'
  },
  chrome: { titlebar: '#0f1114', symbol: '#a2abb5', background: '#131518' }
}

const classic: ThemeDef = {
  id: 'classic',
  label: 'Классика',
  dark: false,
  vars: {
    'bg-app': '#d5dbe2',
    'bg-title': '#c9d0d8',
    'bg-panel': '#eef1f4',
    'bg-panel-2': '#e3e8ed',
    'bg-hover': '#dae2ea',
    'bg-active': '#c6daf2',
    'bg-input': '#ffffff',
    border: '#c0c8d1',
    'border-strong': '#a9b4c0',
    text: '#1b222a',
    'text-dim': '#4d5966',
    'text-faint': '#7b8692',
    accent: '#2b6cd4',
    'accent-strong': '#1f5bb8',
    'accent-soft': 'rgba(43, 108, 212, 0.13)',
    'on-accent': '#ffffff',
    ok: '#2f9e5b',
    warn: '#b98100',
    'warn-soft': 'rgba(185, 129, 0, 0.12)',
    err: '#d03b3b',
    'err-soft': 'rgba(208, 59, 59, 0.1)',
    'c-folder': '#e2a11b',
    'c-green': '#2f9e5b',
    'c-blue': '#2b6cd4',
    'c-yellow': '#b98100',
    'c-purple': '#8e44c9',
    'c-red': '#d03b3b',
    'e-bg': '#ffffff',
    'e-fg': '#1f2328',
    'e-gutter': '#9aa4af',
    'e-gutter-bg': '#f6f8fa',
    'e-active': 'rgba(43, 108, 212, 0.06)',
    'e-sel': 'rgba(43, 108, 212, 0.2)',
    'e-cursor': '#1f2328',
    'e-match': 'rgba(185, 129, 0, 0.18)',
    'e-kw': '#a626a4',
    'e-str': '#2e7d32',
    'e-com': '#8b949e',
    'e-num': '#b35900',
    'e-fn': '#0b7285',
    'e-type': '#986801',
    'e-prop': '#1f5bb8',
    'e-var': '#986801',
    'e-tag': '#c62828',
    'e-attr': '#986801',
    'e-head': '#1f5bb8',
    'e-link': '#0b7285',
    'e-meta': '#5c6670',
    'e-op': '#4d5966',
    'e-err': '#d03b3b',
    'term-bg': '#1e1e1e',
    sel: 'rgba(114, 170, 255, 0.32)',
    overlay: 'rgba(20, 28, 40, 0.42)',
    'row-h': '24px',
    radius: '4px',
    shadow: '0 12px 34px rgba(20, 30, 45, 0.28)',
    'tab-h': '32px',
    'term-fg': '#ececec'
  },
  terminal: {
    background: '#1e1e1e',
    foreground: '#ececec',
    cursor: '#b4b4c0',
    cursorAccent: '#1e1e1e',
    selectionBackground: 'rgba(114, 170, 255, 0.35)',
    selectionInactiveBackground: 'rgba(114, 170, 255, 0.2)',
    black: '#2b2b2b',
    red: '#ff6b6b',
    green: '#6fd16f',
    yellow: '#f0c674',
    blue: '#72aaff',
    magenta: '#d28ef0',
    cyan: '#56d4dd',
    white: '#ececec',
    brightBlack: '#7a7a7a',
    brightRed: '#ff8f8f',
    brightGreen: '#8ee48e',
    brightYellow: '#f5d79a',
    brightBlue: '#9cc4ff',
    brightMagenta: '#e3b0f6',
    brightCyan: '#85e4ea',
    brightWhite: '#ffffff'
  },
  chrome: { titlebar: '#c9d0d8', symbol: '#1b222a', background: '#d5dbe2' }
}

const light: ThemeDef = {
  id: 'light',
  label: 'Светлая',
  dark: false,
  vars: {
    'bg-app': '#f3f4f7',
    'bg-title': '#eceef2',
    'bg-panel': '#fafbfc',
    'bg-panel-2': '#f0f2f6',
    'bg-hover': '#eceff4',
    'bg-active': '#e4e9fe',
    'bg-input': '#ffffff',
    border: '#e1e5eb',
    'border-strong': '#cfd5de',
    text: '#1d2330',
    'text-dim': '#5a6374',
    'text-faint': '#939cab',
    accent: '#5b5ce6',
    'accent-strong': '#4748cf',
    'accent-soft': 'rgba(91, 92, 230, 0.12)',
    'on-accent': '#ffffff',
    ok: '#1f9d63',
    warn: '#b7791f',
    'warn-soft': 'rgba(183, 121, 31, 0.11)',
    err: '#d0394a',
    'err-soft': 'rgba(208, 57, 74, 0.09)',
    'c-folder': '#e3a23c',
    'c-green': '#1f9d63',
    'c-blue': '#3461d1',
    'c-yellow': '#b7791f',
    'c-purple': '#8e44c9',
    'c-red': '#d0394a',
    'e-bg': '#ffffff',
    'e-fg': '#262b36',
    'e-gutter': '#a7afbb',
    'e-gutter-bg': '#fafbfc',
    'e-active': 'rgba(91, 92, 230, 0.05)',
    'e-sel': 'rgba(91, 92, 230, 0.18)',
    'e-cursor': '#5b5ce6',
    'e-match': 'rgba(183, 121, 31, 0.16)',
    'e-kw': '#8e44c9',
    'e-str': '#1f8f52',
    'e-com': '#98a1ae',
    'e-num': '#b5532a',
    'e-fn': '#0f8585',
    'e-type': '#a86b00',
    'e-prop': '#3461d1',
    'e-var': '#a86b00',
    'e-tag': '#d0394a',
    'e-attr': '#a86b00',
    'e-head': '#3461d1',
    'e-link': '#0f8585',
    'e-meta': '#5a6374',
    'e-op': '#5a6374',
    'e-err': '#d0394a',
    'term-bg': '#ffffff',
    sel: 'rgba(91, 92, 230, 0.2)',
    overlay: 'rgba(30, 36, 56, 0.3)',
    'row-h': '30px',
    radius: '8px',
    shadow: '0 18px 44px rgba(30, 40, 70, 0.18)',
    'tab-h': '40px',
    'term-fg': '#262b36'
  },
  terminal: {
    background: '#ffffff',
    foreground: '#262b36',
    cursor: '#5b5ce6',
    cursorAccent: '#ffffff',
    selectionBackground: 'rgba(91, 92, 230, 0.22)',
    selectionInactiveBackground: 'rgba(91, 92, 230, 0.12)',
    black: '#262b36',
    red: '#d0394a',
    green: '#1f8f52',
    yellow: '#a86b00',
    blue: '#3461d1',
    magenta: '#8e44c9',
    cyan: '#0f8585',
    white: '#8b93a1',
    brightBlack: '#6b7280',
    brightRed: '#e0485a',
    brightGreen: '#23a35e',
    brightYellow: '#bf7c00',
    brightBlue: '#4a74e0',
    brightMagenta: '#a05ad8',
    brightCyan: '#139797',
    brightWhite: '#3d4451'
  },
  chrome: { titlebar: '#eceef2', symbol: '#1d2330', background: '#f3f4f7' }
}

// ---------- новые темы ----------

const midnight = build('midnight', 'Полночь', {
  dark: true,
  app: '#0f1422',
  title: '#0b0f1a',
  panel: '#131a2a',
  panel2: '#182134',
  hover: '#1e2940',
  active: '#22345a',
  input: '#0c111d',
  border: '#1d273a',
  borderStrong: '#2b3953',
  text: '#e3e9f4',
  textDim: '#9eabc2',
  textFaint: '#66748d',
  accent: '#5b9dff',
  accentStrong: '#86b8ff',
  onAccent: '#04142e',
  ok: '#4cc38a',
  warn: '#e8b65e',
  err: '#f2707c',
  folder: '#d9aa5c',
  green: '#7fd4a2',
  blue: '#7cabff',
  yellow: '#e8c47e',
  purple: '#b9a0ff',
  red: '#f28c96',
  orange: '#f5a872',
  editorBg: '#0c111d',
  terminal: {
    background: '#0b101c',
    foreground: '#d9e1ef',
    cursor: '#5b9dff',
    cursorAccent: '#0b101c',
    ...sel('#5b9dff', 0.32),
    black: '#1a2234',
    red: '#f2707c',
    green: '#7fd4a2',
    yellow: '#e8c47e',
    blue: '#6fa4ff',
    magenta: '#b9a0ff',
    cyan: '#5ccbe3',
    white: '#d9e1ef',
    brightBlack: '#56637c',
    brightRed: '#ff929c',
    brightGreen: '#a0e5bc',
    brightYellow: '#f3d79f',
    brightBlue: '#9dc2ff',
    brightMagenta: '#d2c0ff',
    brightCyan: '#8ddcee',
    brightWhite: '#ffffff'
  }
})

const moss = build('moss', 'Мох', {
  dark: true,
  app: '#121611',
  title: '#0e110d',
  panel: '#161b15',
  panel2: '#1b221a',
  hover: '#222a20',
  active: '#2a3a26',
  input: '#0f130e',
  border: '#222a20',
  borderStrong: '#333e30',
  text: '#e2e9dc',
  textDim: '#a5b09d',
  textFaint: '#6d7866',
  accent: '#8fc46a',
  accentStrong: '#abdb8a',
  onAccent: '#102006',
  ok: '#5fca8c',
  warn: '#e2b65c',
  err: '#ea7264',
  folder: '#d2aa5c',
  green: '#9fd07c',
  blue: '#82b2da',
  yellow: '#ddc172',
  purple: '#c79cda',
  red: '#ea8c80',
  orange: '#e9a56c',
  editorBg: '#0f130e',
  terminal: {
    background: '#0e120d',
    foreground: '#d8e1d1',
    cursor: '#8fc46a',
    cursorAccent: '#0e120d',
    ...sel('#8fc46a'),
    black: '#1d241b',
    red: '#ea7264',
    green: '#9fd07c',
    yellow: '#ddc172',
    blue: '#82b2da',
    magenta: '#c79cda',
    cyan: '#76c8b0',
    white: '#d8e1d1',
    brightBlack: '#5d6a58',
    brightRed: '#f4948a',
    brightGreen: '#bbe29e',
    brightYellow: '#ead595',
    brightBlue: '#a6c9e8',
    brightMagenta: '#dbbae8',
    brightCyan: '#9adcc8',
    brightWhite: '#ffffff'
  }
})

const dusk = build('dusk', 'Сумерки', {
  dark: true,
  app: '#16131e',
  title: '#110e18',
  panel: '#1b1725',
  panel2: '#211c2d',
  hover: '#282237',
  active: '#342a4a',
  input: '#120f19',
  border: '#262034',
  borderStrong: '#3a314b',
  text: '#e9e4f1',
  textDim: '#aba3bc',
  textFaint: '#736b86',
  accent: '#b48cff',
  accentStrong: '#cbadff',
  onAccent: '#1b0b35',
  ok: '#5fd0a0',
  warn: '#f0b962',
  err: '#ff7a8c',
  folder: '#e0b062',
  green: '#8fd7a6',
  blue: '#8cafff',
  yellow: '#ecc87c',
  purple: '#caa5ff',
  red: '#ff90a2',
  orange: '#f7a878',
  editorBg: '#120f19',
  terminal: {
    background: '#120f19',
    foreground: '#e3ddee',
    cursor: '#b48cff',
    cursorAccent: '#120f19',
    ...sel('#b48cff'),
    black: '#231d2e',
    red: '#ff7a8c',
    green: '#8fd7a6',
    yellow: '#ecc87c',
    blue: '#8cafff',
    magenta: '#caa5ff',
    cyan: '#78d2dc',
    white: '#e3ddee',
    brightBlack: '#625a75',
    brightRed: '#ff9cab',
    brightGreen: '#ade6bf',
    brightYellow: '#f5da9f',
    brightBlue: '#adc6ff',
    brightMagenta: '#dcc2ff',
    brightCyan: '#9fe2e9',
    brightWhite: '#ffffff'
  }
})

const amber = build('amber', 'Янтарь', {
  dark: true,
  app: '#14110b',
  title: '#100d08',
  panel: '#19150e',
  panel2: '#201a11',
  hover: '#292115',
  active: '#3a2c15',
  input: '#110e08',
  border: '#292116',
  borderStrong: '#3d3220',
  text: '#f3e6cb',
  textDim: '#bcaa85',
  textFaint: '#827153',
  accent: '#ffb22e',
  accentStrong: '#ffc85e',
  onAccent: '#231600',
  ok: '#a3d063',
  warn: '#ff9b47',
  err: '#ff6b52',
  folder: '#eaa83c',
  green: '#b7d06e',
  blue: '#92b5d9',
  yellow: '#ffd166',
  purple: '#d9a3c9',
  red: '#ff8169',
  orange: '#ffa45c',
  editorBg: '#110e08',
  terminal: {
    background: '#100d07',
    foreground: '#ffd28a',
    cursor: '#ffb22e',
    cursorAccent: '#100d07',
    ...sel('#ffb22e', 0.28),
    black: '#2a2216',
    red: '#ff6b52',
    green: '#b7d06e',
    yellow: '#ffd166',
    blue: '#92b5d9',
    magenta: '#d9a3c9',
    cyan: '#92d1c0',
    white: '#f3e6cb',
    brightBlack: '#6f5e40',
    brightRed: '#ff8f7a',
    brightGreen: '#cde293',
    brightYellow: '#ffe08f',
    brightBlue: '#b4cce6',
    brightMagenta: '#e7c0dc',
    brightCyan: '#b4e1d5',
    brightWhite: '#fff6e3'
  }
})

const contrast = build(
  'contrast',
  'Контраст',
  {
    dark: true,
    app: '#000000',
    title: '#000000',
    panel: '#0b0b0b',
    panel2: '#151515',
    hover: '#262626',
    active: '#3d3500',
    input: '#000000',
    border: '#6b6b6b',
    borderStrong: '#9a9a9a',
    text: '#ffffff',
    textDim: '#e6e6e6',
    textFaint: '#b8b8b8',
    accent: '#ffd60a',
    accentStrong: '#ffe45c',
    onAccent: '#000000',
    ok: '#3ee28c',
    warn: '#ffb224',
    err: '#ff5f5f',
    folder: '#ffcd3c',
    green: '#3ee28c',
    blue: '#6db8ff',
    yellow: '#ffd60a',
    purple: '#d6a8ff',
    red: '#ff6b6b',
    orange: '#ff9f43',
    editorBg: '#000000',
    terminal: {
      background: '#000000',
      foreground: '#ffffff',
      cursor: '#ffd60a',
      cursorAccent: '#000000',
      ...sel('#ffd60a', 0.4),
      black: '#4a4a4a',
      red: '#ff5f5f',
      green: '#3ee28c',
      yellow: '#ffd60a',
      blue: '#6db8ff',
      magenta: '#ff7fe0',
      cyan: '#3fe3ff',
      white: '#ffffff',
      brightBlack: '#9a9a9a',
      brightRed: '#ff8a8a',
      brightGreen: '#7cf0b0',
      brightYellow: '#ffe666',
      brightBlue: '#9dd0ff',
      brightMagenta: '#ffa8ec',
      brightCyan: '#8cefff',
      brightWhite: '#ffffff'
    }
  },
  { 'e-active': 'rgba(255, 255, 255, 0.07)', 'e-gutter': '#9a9a9a', 'e-com': '#b8b8b8' }
)

const sand = build('sand', 'Песок', {
  dark: false,
  app: '#efe9df',
  title: '#e8e1d5',
  panel: '#f9f5ee',
  panel2: '#f0e9dd',
  hover: '#ebe3d5',
  active: '#ecdcc4',
  input: '#fffdf8',
  border: '#e2d8c8',
  borderStrong: '#d0c3ae',
  text: '#2f2820',
  textDim: '#6b6152',
  textFaint: '#9d917f',
  accent: '#c2652a',
  accentStrong: '#a3521e',
  onAccent: '#ffffff',
  ok: '#3f8f50',
  warn: '#a8740f',
  err: '#c0402e',
  folder: '#cc9433',
  green: '#4d8a3a',
  blue: '#3a6ca6',
  yellow: '#a3720f',
  purple: '#8a4e9c',
  red: '#c0402e',
  orange: '#b5581f',
  editorBg: '#fffdf8',
  terminal: {
    background: '#fcf8f1',
    foreground: '#3a3228',
    cursor: '#c2652a',
    cursorAccent: '#fcf8f1',
    ...sel('#c2652a', 0.22),
    black: '#3a3228',
    red: '#c0402e',
    green: '#4d8a3a',
    yellow: '#96690a',
    blue: '#3a6ca6',
    magenta: '#8a4e9c',
    cyan: '#2d827f',
    white: '#9b907f',
    brightBlack: '#7a6f5f',
    brightRed: '#d4543f',
    brightGreen: '#5f9e4a',
    brightYellow: '#ad7c12',
    brightBlue: '#4d80bb',
    brightMagenta: '#9f62b1',
    brightCyan: '#3a9893',
    brightWhite: '#4a4136'
  }
})

const frost = build('frost', 'Иней', {
  dark: false,
  app: '#e7edf2',
  title: '#dee6ed',
  panel: '#f6f9fb',
  panel2: '#edf2f6',
  hover: '#e3eaf0',
  active: '#d3e5f4',
  input: '#ffffff',
  border: '#d5dfe7',
  borderStrong: '#bfcbd6',
  text: '#1b2530',
  textDim: '#4f5f6f',
  textFaint: '#8595a4',
  accent: '#0b84c6',
  accentStrong: '#086ca3',
  onAccent: '#ffffff',
  ok: '#1d9467',
  warn: '#a87300',
  err: '#c93a4c',
  folder: '#d29a2a',
  green: '#1d9467',
  blue: '#2a6ed0',
  yellow: '#a87300',
  purple: '#7a4fc4',
  red: '#c93a4c',
  orange: '#c2581f',
  editorBg: '#ffffff',
  terminal: {
    background: '#fbfdff',
    foreground: '#1f2a36',
    cursor: '#0b84c6',
    cursorAccent: '#fbfdff',
    ...sel('#0b84c6', 0.2),
    black: '#1f2a36',
    red: '#c93a4c',
    green: '#1d8a5f',
    yellow: '#9a6a00',
    blue: '#2a6ed0',
    magenta: '#7a4fc4',
    cyan: '#0b7f9e',
    white: '#8795a4',
    brightBlack: '#64727f',
    brightRed: '#da4b5d',
    brightGreen: '#23a06f',
    brightYellow: '#b07a00',
    brightBlue: '#3f82e0',
    brightMagenta: '#8c63d4',
    brightCyan: '#1294b6',
    brightWhite: '#2f3b47'
  }
})

export const THEMES: Record<ThemeId, ThemeDef> = { graphite, classic, light, midnight, moss, dusk, amber, contrast, sand, frost }

/** Тема, которая действует сейчас: выбранная или — в режиме «Как в Windows» — светлая/тёмная по системе. */
export function resolveTheme(
  s: { theme: ThemeId | 'system'; systemThemes: { light: ThemeId; dark: ThemeId } },
  systemDark: boolean
): ThemeId {
  if (s.theme !== 'system') return s.theme
  return systemDark ? s.systemThemes.dark : s.systemThemes.light
}
