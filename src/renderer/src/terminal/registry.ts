// Реестр терминалов. Экземпляры xterm.js живут вне React: компонент вкладки лишь
// встраивает готовый терминал в свой контейнер. Поэтому смена раскладки или
// перерисовка интерфейса не пересоздаёт терминал и не теряет историю.

import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal, type IDecoration, type IMarker } from '@xterm/xterm'
import { mix } from '@shared/themes'
import type { NoticeLevel, Settings } from '@shared/types'
import { api } from '../api'
import { terminalTheme } from '../appearance'
import type { MenuEntry } from '../store/app'
import { cwdFromOsc7, cwdFromTitle, type CwdHint } from './cwd'
import { findAlerts, looksLikePrompt } from './highlight'
import { ensureFont, terminalOptions } from './themes'

export interface TerminalHost {
  settings(): Settings
  /** Терминал готов и знает свой размер — можно подключаться. */
  connect(tabId: string): void
  reconnect(tabId: string): void
  closeTab(tabId: string): void
  isConnected(tabId: string): boolean
  onResize(tabId: string, cols: number, rows: number): void
  /** Оболочка сообщила текущую папку (заголовком окна или OSC 7). */
  onCwd(tabId: string, hint: CwdHint): void
  /** «Переподключиться» для SSH, «Перезапустить» для терминала компьютера. */
  reconnectLabel(tabId: string): string
  showMenu(x: number, y: number, items: MenuEntry[]): void
  /** Перед вставкой из буфера: true — вставлять (на боевом сервере может спросить). */
  confirmPaste(tabId: string, text: string): Promise<boolean>
  /** Куда ещё отправить набранное (ввод во все терминалы рядом). */
  broadcastTargets(tabId: string): string[]
  /** Команда, запущенная Enter, закончилась (снова видно приглашение оболочки). */
  onCommandDone(tabId: string, ms: number): void
  /** Открыть поиск по выводу. */
  openSearch(tabId: string): void
}

interface Entry {
  tabId: string
  term: Terminal
  fit: FitAddon
  host: HTMLDivElement
  observer: ResizeObserver
  webgl: WebglAddon | null
  opened: boolean
  disposed: boolean
  connId: string | null
  disconnected: boolean
  /** Последний выведенный байт — перевод строки (чтобы служебные строки не слипались с выводом). */
  atLineStart: boolean
  fitFrame: number
  copyTimer: ReturnType<typeof setTimeout> | undefined
  search: SearchAddon
  /** До какой строки вывод уже проверен на «error», «warning» (маркер едет вместе с текстом). */
  scanned: IMarker | null
  scanTimer: ReturnType<typeof setTimeout> | undefined
  alerts: { marker: IMarker; deco: IDecoration | undefined }[]
  /** Когда нажали Enter (0 — команда не идёт) и проверка «вернулось ли приглашение». */
  commandAt: number
  promptTimer: ReturnType<typeof setTimeout> | undefined
}

const entries = new Map<string, Entry>()
const tabByConn = new Map<string, string>()
const pendingAcks = new Map<string, number>()
let ackTimer: ReturnType<typeof setTimeout> | null = null
let host: TerminalHost

export function configure(h: TerminalHost): void {
  host = h
}

// Сброс режимов, которые удалённая программа могла оставить включёнными (альтернативный
// экран vim/htop, мышь, вставка скобками, скрытый курсор), без очистки истории.
// ESC 7 перед ?1049l: выход из альтернативного экрана восстанавливает сохранённую позицию
// курсора обычного экрана. Если программа туда не переходила, сохранённой позиции нет —
// курсор прыгнул бы в левый верхний угол и текст лёг бы поверх старого. Позиция хранится
// у каждого экрана своя, поэтому ESC 7 сохраняет текущую только там, где он сейчас.
const RESET_MODES = '\x1b7\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[!p\x1b[?25h\x1b[0m'

const NOTICE_STYLE: Record<NoticeLevel, [string, string]> = {
  info: ['\x1b[2m', ''],
  success: ['\x1b[32m', '✓ '],
  warn: ['\x1b[33m', '⚠ '],
  error: ['\x1b[31m', '✖ ']
}

function create(tabId: string): Entry {
  const term = new Terminal(terminalOptions(host.settings()))
  const fit = new FitAddon()
  term.loadAddon(fit)
  const search = new SearchAddon({ highlightLimit: 2000 })
  term.loadAddon(search)
  term.loadAddon(new Unicode11Addon())
  term.unicode.activeVersion = '11'
  term.loadAddon(
    new WebLinksAddon((event, uri) => {
      // Ссылки открываются только по Ctrl+клик, чтобы случайный клик не уводил в браузер.
      if (event.ctrlKey || event.metaKey) void api.app.openExternal(uri)
    })
  )

  const el = document.createElement('div')
  el.className = 'term-host'

  const entry: Entry = {
    tabId,
    term,
    fit,
    host: el,
    observer: new ResizeObserver(() => scheduleFit(entry)),
    webgl: null,
    opened: false,
    disposed: false,
    connId: null,
    disconnected: false,
    atLineStart: true,
    fitFrame: 0,
    copyTimer: undefined,
    search,
    scanned: null,
    scanTimer: undefined,
    alerts: [],
    commandAt: 0,
    promptTimer: undefined
  }

  term.attachCustomKeyEventHandler((ev) => handleKey(entry, ev))
  term.onData((data) => input(entry, data, false))
  term.onBinary((data) => input(entry, data, true))
  term.onResize(({ cols, rows }) => {
    if (entry.connId && !entry.disconnected) api.ssh.resize(entry.connId, cols, rows)
    host.onResize(tabId, cols, rows)
  })
  term.onSelectionChange(() => scheduleCopy(entry))
  term.onTitleChange((title) => {
    const hint = cwdFromTitle(title)
    if (hint) host.onCwd(tabId, hint)
  })
  term.parser.registerOscHandler(7, (data) => {
    const hint = cwdFromOsc7(data)
    if (hint) host.onCwd(tabId, hint)
    return true
  })
  // Разметка приглашения (OSC 133): оболочки с этой поддержкой точно сообщают конец команды.
  term.parser.registerOscHandler(133, (data) => {
    if (data.startsWith('D') || data.startsWith('A')) commandDone(entry)
    return false
  })
  el.addEventListener('contextmenu', (ev) => onContextMenu(entry, ev))
  entry.observer.observe(el)
  entries.set(tabId, entry)
  return entry
}

function enableWebgl(entry: Entry): void {
  try {
    const webgl = new WebglAddon()
    webgl.onContextLoss(() => {
      // Видеодрайвер сбросил контекст — переходим на обычную отрисовку.
      webgl.dispose()
      entry.webgl = null
    })
    entry.term.loadAddon(webgl)
    entry.webgl = webgl
  } catch {
    entry.webgl = null
  }
}

function fitNow(entry: Entry): void {
  if (!entry.opened || entry.disposed) return
  if (entry.host.clientWidth < 40 || entry.host.clientHeight < 30) return
  try {
    entry.fit.fit()
  } catch {
    // размеры ещё не готовы
  }
}

function scheduleFit(entry: Entry): void {
  cancelAnimationFrame(entry.fitFrame)
  entry.fitFrame = requestAnimationFrame(() => fitNow(entry))
}

// ---------- встраивание ----------

export function attach(tabId: string, container: HTMLElement): void {
  const entry = entries.get(tabId) ?? create(tabId)
  if (entry.host.parentElement !== container) container.appendChild(entry.host)
  if (entry.opened) {
    scheduleFit(entry)
    return
  }
  void ensureFont(host.settings().terminal.font).then(() => {
    if (entry.disposed || entry.opened || !entry.host.isConnected) return
    entry.term.open(entry.host)
    entry.opened = true
    enableWebgl(entry)
    fitNow(entry)
    host.onResize(tabId, entry.term.cols, entry.term.rows)
    host.connect(tabId)
  })
}

/** Фокус в окне, палитре или меню поверх терминала — терминал его не забирает. */
function overlayFocused(): boolean {
  const el = document.activeElement
  return !!el && el !== document.body && !!el.closest('[role="dialog"], [role="menu"]')
}

export function activate(tabId: string): void {
  const entry = entries.get(tabId)
  if (!entry) return
  requestAnimationFrame(() => {
    fitNow(entry)
    // Фокус ставится кадром позже: если за это время открылась палитра (Ctrl+Shift+W и сразу
    // Ctrl+Shift+P), набранное должно попасть в неё, а не в терминал.
    if (entry.opened && !overlayFocused()) entry.term.focus()
  })
}

export function focus(tabId: string | null): void {
  if (tabId) activate(tabId)
}

export function size(tabId: string): { cols: number; rows: number } {
  const entry = entries.get(tabId)
  return entry ? { cols: entry.term.cols, rows: entry.term.rows } : { cols: 80, rows: 24 }
}

export function dispose(tabId: string): void {
  const entry = entries.get(tabId)
  if (!entry) return
  entry.disposed = true
  cancelAnimationFrame(entry.fitFrame)
  clearTimeout(entry.copyTimer)
  clearTimeout(entry.scanTimer)
  clearTimeout(entry.promptTimer)
  entry.observer.disconnect()
  if (entry.connId) tabByConn.delete(entry.connId)
  entry.webgl?.dispose()
  entry.term.dispose()
  entry.host.remove()
  entries.delete(tabId)
}

// ---------- подключение ----------

export function bind(tabId: string, connId: string): void {
  const entry = entries.get(tabId)
  if (!entry) return
  if (entry.connId) tabByConn.delete(entry.connId)
  entry.connId = connId
  entry.disconnected = false
  tabByConn.set(connId, tabId)
}

export function write(connId: string, data: Uint8Array): void {
  const tabId = tabByConn.get(connId)
  const entry = tabId ? entries.get(tabId) : undefined
  if (!entry) {
    api.ssh.ack(connId, data.length)
    return
  }
  if (data.length) entry.atLineStart = data[data.length - 1] === 0x0a
  entry.term.write(data, () => {
    queueAck(connId, data.length)
    afterOutput(entry)
  })
}

function queueAck(connId: string, bytes: number): void {
  pendingAcks.set(connId, (pendingAcks.get(connId) ?? 0) + bytes)
  if (ackTimer) return
  ackTimer = setTimeout(() => {
    ackTimer = null
    for (const [id, n] of pendingAcks) api.ssh.ack(id, n)
    pendingAcks.clear()
  }, 8)
}

function writeLine(entry: Entry, text: string): void {
  const lead = entry.atLineStart ? '' : '\r\n'
  entry.term.write(`${lead}${text}\r\n`)
  entry.atLineStart = true
}

export function notice(tabId: string, level: NoticeLevel, text: string): void {
  const entry = entries.get(tabId)
  if (!entry) return
  const [color, mark] = NOTICE_STYLE[level]
  writeLine(entry, `${color}${mark}${text.replace(/\r?\n/g, '\r\n')}\x1b[0m`)
}

export function setDisconnected(tabId: string, disconnected: boolean, hint = 'Нажмите Enter, чтобы подключиться снова.'): void {
  const entry = entries.get(tabId)
  if (!entry) return
  if (!disconnected) {
    entry.disconnected = false
    return
  }
  if (entry.disconnected) return
  entry.disconnected = true
  entry.term.write(RESET_MODES)
  writeLine(entry, `\x1b[2m${hint}\x1b[0m`)
}

export function beginReconnect(tabId: string): void {
  const entry = entries.get(tabId)
  if (!entry) return
  entry.term.write(RESET_MODES)
  writeLine(entry, '')
}

// ---------- ввод, копирование, вставка ----------

function input(entry: Entry, data: string, binary: boolean): void {
  if (entry.disconnected) {
    if (data === '\r') host.reconnect(entry.tabId)
    return
  }
  if (!entry.connId || !host.isConnected(entry.tabId)) return
  api.ssh.write(entry.connId, data, binary)
  if (data.includes('\r') && entry.term.buffer.active.type === 'normal') entry.commandAt = Date.now()
  // Ввод во все терминалы рядом: то же самое уходит в остальные подключённые вкладки.
  for (const id of host.broadcastTargets(entry.tabId)) {
    const other = entries.get(id)
    if (!other?.connId || other.disconnected || !host.isConnected(id)) continue
    api.ssh.write(other.connId, data, binary)
    if (data.includes('\r') && other.term.buffer.active.type === 'normal') other.commandAt = Date.now()
  }
}

function copySelection(entry: Entry, clear: boolean): void {
  const text = entry.term.getSelection()
  if (text) api.clipboard.writeText(text)
  if (clear) entry.term.clearSelection()
}

async function paste(entry: Entry): Promise<void> {
  if (entry.disconnected || !host.isConnected(entry.tabId)) return
  const text = await api.clipboard.readText()
  if (!text || !(await host.confirmPaste(entry.tabId, text))) return
  if (entry.disposed) return
  entry.term.paste(text)
  entry.term.focus()
}

function scheduleCopy(entry: Entry): void {
  if (!host.settings().terminal.copyOnSelect) return
  clearTimeout(entry.copyTimer)
  entry.copyTimer = setTimeout(() => {
    if (entry.term.hasSelection()) copySelection(entry, false)
  }, 150)
}

function handleKey(entry: Entry, ev: KeyboardEvent): boolean {
  if (ev.type !== 'keydown') return true
  // ev.code — физическая клавиша: сочетания работают и при русской раскладке.
  const ctrlOnly = ev.ctrlKey && !ev.altKey && !ev.metaKey
  // Ctrl+C копирует, только если что-то выделено; иначе это обычное прерывание (^C).
  if (ctrlOnly && ev.code === 'KeyC' && (ev.shiftKey || entry.term.hasSelection())) {
    ev.preventDefault()
    copySelection(entry, true)
    return false
  }
  if (ctrlOnly && ev.code === 'KeyV') {
    ev.preventDefault()
    void paste(entry)
    return false
  }
  if (ev.key === 'Insert' && ev.shiftKey && !ev.ctrlKey) {
    ev.preventDefault()
    void paste(entry)
    return false
  }
  if (ev.key === 'Insert' && ev.ctrlKey && !ev.shiftKey) {
    ev.preventDefault()
    copySelection(entry, false)
    return false
  }
  if (ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyF') {
    ev.preventDefault()
    host.openSearch(entry.tabId)
    return false
  }
  return true
}

function onContextMenu(entry: Entry, ev: MouseEvent): void {
  ev.preventDefault()
  const { term } = entry
  if (host.settings().terminal.rightClickPaste) {
    if (term.hasSelection()) copySelection(entry, true)
    else void paste(entry)
    return
  }
  const connected = !entry.disconnected && host.isConnected(entry.tabId)
  host.showMenu(ev.clientX, ev.clientY, [
    { label: 'Копировать', icon: 'copy', hint: 'Ctrl+C', disabled: !term.hasSelection(), onSelect: () => copySelection(entry, true) },
    { label: 'Вставить', icon: 'paste', hint: 'Ctrl+V', disabled: !connected, onSelect: () => void paste(entry) },
    { label: 'Выделить всё', icon: 'selectAll', onSelect: () => term.selectAll() },
    { label: 'Найти в выводе…', icon: 'search', hint: 'Ctrl+Shift+F', onSelect: () => host.openSearch(entry.tabId) },
    { label: 'Очистить экран', icon: 'eraser', onSelect: () => term.clear() },
    'separator',
    { label: host.reconnectLabel(entry.tabId), icon: 'refresh', hint: 'Ctrl+Shift+R', onSelect: () => host.reconnect(entry.tabId) },
    { label: 'Закрыть вкладку', icon: 'x', hint: 'Ctrl+Shift+W', onSelect: () => host.closeTab(entry.tabId) }
  ])
}

// ---------- поиск по выводу ----------

export interface SearchQuery {
  text: string
  caseSensitive: boolean
  regex: boolean
}

function searchOptions(q: SearchQuery, incremental: boolean): ISearchOptions {
  const t = terminalTheme(host.settings())
  const bg = t.background ?? '#000000'
  const hit = t.yellow ?? '#e0b85a'
  return {
    caseSensitive: q.caseSensitive,
    regex: q.regex,
    incremental,
    decorations: {
      matchBackground: mix(bg, hit, 0.32),
      matchOverviewRuler: hit,
      activeMatchBackground: mix(bg, hit, 0.75),
      activeMatchBorder: hit,
      activeMatchColorOverviewRuler: hit
    }
  }
}

/** Найти следующее (или предыдущее) совпадение. false — ничего не нашлось или выражение с ошибкой. */
export function find(tabId: string, q: SearchQuery, backwards = false, incremental = false): boolean {
  const entry = entries.get(tabId)
  if (!entry || !q.text) return false
  try {
    return backwards ? entry.search.findPrevious(q.text, searchOptions(q, false)) : entry.search.findNext(q.text, searchOptions(q, incremental))
  } catch {
    return false
  }
}

export function clearSearch(tabId: string): void {
  const entry = entries.get(tabId)
  if (!entry) return
  entry.search.clearDecorations()
  entry.term.clearSelection()
}

/** Сколько совпадений и какое выбрано (index −1 — совпадений слишком много, чтобы считать). */
export function onSearchResults(tabId: string, cb: (index: number, count: number) => void): () => void {
  const entry = entries.get(tabId)
  if (!entry) return () => undefined
  const sub = entry.search.onDidChangeResults((e) => cb(e.resultIndex, e.resultCount))
  return () => sub.dispose()
}

// ---------- подсветка ошибок и предупреждений ----------

const MAX_ALERTS = 1500
/** Сколько последних строк проверять за раз (при огромном выводе старое пропускаем). */
const SCAN_LINES = 3000

function afterOutput(entry: Entry): void {
  if (host.settings().terminal.highlight && !entry.scanTimer) {
    entry.scanTimer = setTimeout(() => {
      entry.scanTimer = undefined
      scanOutput(entry)
    }, 120)
  }
  if (entry.commandAt) {
    clearTimeout(entry.promptTimer)
    entry.promptTimer = setTimeout(() => checkPrompt(entry), 700)
  }
}

type AlertColors = Record<'error' | 'warn', { fg: string; bg: string }>

/** Цвета подсветки — из цветов терминала: на светлом фоне светлая подложка, на тёмном — тёмная. */
function alertColorsFor(settings: Settings): AlertColors {
  const t = terminalTheme(settings)
  const bg = t.background ?? '#000000'
  return {
    error: { fg: t.brightRed ?? '#ff6b6b', bg: mix(bg, t.red ?? '#ff6b6b', 0.18) },
    warn: { fg: t.brightYellow ?? '#ffd166', bg: mix(bg, t.yellow ?? '#ffd166', 0.15) }
  }
}

let alertColors: AlertColors | null = null
/** Подсветка включена и в каких цветах — при смене подсвеченное перерисовывается. */
let alertKey = ''

function scanOutput(entry: Entry): void {
  if (entry.disposed || !entry.opened) return
  const { term } = entry
  const buf = term.buffer.active
  // Полноэкранные программы (vim, htop, mc) рисуют на втором экране — их не трогаем.
  if (buf.type !== 'normal') return
  const cursor = buf.baseY + buf.cursorY
  const last = entry.scanned && !entry.scanned.isDisposed && entry.scanned.line >= 0 ? entry.scanned.line : 0
  const from = Math.max(last, cursor - SCAN_LINES)
  if (from < cursor) {
    const colors = (alertColors ??= alertColorsFor(host.settings()))
    const taken = new Set(entry.alerts.filter((a) => !a.marker.isDisposed).map((a) => a.marker.line))
    // Проверяем только законченные строки — над курсором.
    for (let y = from; y < cursor; y++) {
      if (taken.has(y)) continue
      const line = buf.getLine(y)
      if (!line) continue
      for (const hit of findAlerts(line, term.cols)) {
        const marker = term.registerMarker(y - cursor)
        if (!marker) continue
        const c = colors[hit.kind]
        const deco = term.registerDecoration({ marker, x: hit.x, width: hit.width, foregroundColor: c.fg, backgroundColor: c.bg, layer: 'bottom' })
        entry.alerts.push({ marker, deco })
      }
    }
    if (entry.alerts.length > MAX_ALERTS) {
      for (const old of entry.alerts.splice(0, entry.alerts.length - MAX_ALERTS)) {
        old.deco?.dispose()
        old.marker.dispose()
      }
    }
  }
  entry.scanned?.dispose()
  entry.scanned = term.registerMarker(0) ?? null
}

function clearAlerts(entry: Entry): void {
  for (const a of entry.alerts) {
    a.deco?.dispose()
    a.marker.dispose()
  }
  entry.alerts = []
}

// ---------- долгие команды ----------

/** Вывод затих: если курсор стоит сразу после приглашения оболочки («$ », «# »…) — команда закончилась. */
function checkPrompt(entry: Entry): void {
  if (entry.disposed || !entry.commandAt) return
  const buf = entry.term.buffer.active
  if (buf.type !== 'normal') return
  const line = buf.getLine(buf.baseY + buf.cursorY)
  if (line && looksLikePrompt(line.translateToString(false, 0, buf.cursorX))) commandDone(entry)
}

function commandDone(entry: Entry): void {
  if (!entry.commandAt) return
  const ms = Date.now() - entry.commandAt
  entry.commandAt = 0
  clearTimeout(entry.promptTimer)
  host.onCommandDone(entry.tabId, ms)
}

// ---------- настройки ----------

export function applySettings(settings: Settings): void {
  const options = terminalOptions(settings)
  const colors = alertColorsFor(settings)
  const key = `${settings.terminal.highlight}|${JSON.stringify(colors)}`
  const repaint = key !== alertKey
  alertKey = key
  alertColors = colors
  void ensureFont(settings.terminal.font).then(() => {
    for (const entry of entries.values()) {
      if (entry.disposed) continue
      entry.term.options.theme = options.theme
      entry.term.options.fontFamily = options.fontFamily
      entry.term.options.fontWeight = options.fontWeight
      entry.term.options.fontWeightBold = options.fontWeightBold
      entry.term.options.fontSize = options.fontSize
      entry.term.options.lineHeight = options.lineHeight
      entry.term.options.cursorStyle = options.cursorStyle
      entry.term.options.cursorBlink = options.cursorBlink
      entry.term.options.scrollback = options.scrollback
      if (repaint) {
        // Другие цвета терминала (или подсветку выключили/включили) — подсвеченное заново.
        clearAlerts(entry)
        entry.scanned?.dispose()
        entry.scanned = null
        if (settings.terminal.highlight) scanOutput(entry)
      }
      scheduleFit(entry)
    }
  })
}

/** В терминале полноэкранная программа (vim, nano, mc, htop) — второй экран. */
export function fullScreen(tabId: string): boolean {
  return entries.get(tabId)?.term.buffer.active.type === 'alternate'
}

/** Включён ли у программы в терминале режим «вставка скобками» (тогда вставленное не выполняется само). */
export function bracketedPaste(tabId: string): boolean {
  return entries.get(tabId)?.term.modes.bracketedPasteMode ?? false
}

/** Текст вывода вкладки (для проверок). */
export function bufferText(tabId: string): string {
  const entry = entries.get(tabId)
  if (!entry) return ''
  const buf = entry.term.buffer.active
  const lines: string[] = []
  for (let y = 0; y < buf.length; y++) lines.push(buf.getLine(y)?.translateToString(true) ?? '')
  return lines.join('\n')
}

/** Сколько слов подсвечено в выводе (для проверок). */
export function alertCount(tabId: string): number {
  return entries.get(tabId)?.alerts.filter((a) => !a.marker.isDisposed).length ?? 0
}
