// Проверка и нормализация данных. Используется главным процессом при чтении файлов
// и при приёме данных из окна. Строгий режим бросает ошибку, мягкий — пропускает
// повреждённые записи и сообщает о них.

import { isHexColor, THEME_IDS } from './themes'
import type {
  AuthMethod,
  CursorStyle,
  DashboardRange,
  FolderNode,
  LayoutId,
  Macro,
  MacroScope,
  ManagedProxy,
  ProxyDef,
  ProxyKind,
  ServerMark,
  SessionNode,
  Settings,
  TerminalFont,
  ThemeChoice,
  ThemeId,
  SessionFallback,
  SessionRoute,
  TreeNode,
  Tunnel,
  TunnelKind,
  WebLink
} from './types'
import { normalizeWebUrl } from './web'
import { hotkeyProblem } from './hotkeys'

export const LIMITS = {
  maxDepth: 16,
  maxNodes: 5000,
  nameLength: 120,
  hostLength: 253,
  userLength: 64,
  keyPathLength: 1024,
  passwordLength: 4096,
  maxMacros: 500,
  macroLength: 64 * 1024,
  /** Сколько серверов можно добавить на обзор (у каждого своё фоновое подключение). */
  dashboardServers: 30,
  /** Туннелей у одной сессии. */
  tunnels: 20,
  /** Мест в области макроса (папок и сессий). */
  scopeItems: 200,
  /** Прокси в списке. */
  proxies: 100,
  /** Логин и пароль прокси: в SOCKS5 на каждый не больше 255 байт. */
  proxySecret: 255,
  /** Сколько серверов может стоять в маршруте друг за другом. */
  routeHops: 4,
  /** Сохранённых веб-панелей у одной сессии. */
  webLinks: 30
} as const

export const SERVER_MARKS: readonly ServerMark[] = ['prod', 'test', 'dev']
const TUNNEL_KINDS: readonly TunnelKind[] = ['local', 'remote', 'socks']
export const PROXY_KINDS: readonly ProxyKind[] = ['socks5', 'http']
/** Имя службы прокси Termion на сервере: только такие Termion создаёт и удаляет. */
export const PROXY_UNIT_RE = /^termion-proxy-[a-z0-9-]{1,40}$/

export const MACRO_DELAYS = [0, 300, 500, 1000, 2000, 5000] as const

export const DEFAULT_SETTINGS: Settings = {
  theme: 'graphite',
  systemThemes: { light: 'light', dark: 'graphite' },
  accent: null,
  glass: false,
  layout: 'stacked',
  sidebarWidth: 272,
  terminal: {
    font: 'cascadia',
    fontSize: 14,
    lineHeight: 1.2,
    cursorStyle: 'block',
    cursorBlink: true,
    scrollback: 10_000,
    copyOnSelect: true,
    rightClickPaste: false,
    defaultShell: '',
    scheme: 'theme',
    highlight: true
  },
  files: {
    showHidden: true,
    followTerminal: true,
    confirmMove: true
  },
  editor: {
    wordWrap: false
  },
  monitor: {
    statusBar: true
  },
  macros: {
    showBar: true
  },
  dashboard: {
    enabled: true,
    servers: [],
    range: '1h'
  },
  safety: {
    confirmProd: true
  },
  notify: {
    commands: true,
    servers: true
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ValidationError'
  }
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
// Буквы, цифры и знаки, допустимые в имени хоста, IPv4 и IPv6 (включая зону %eth0).
const HOST_RE = /^[A-Za-z0-9._%:-]+$/
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/
const AUTH_METHODS: readonly AuthMethod[] = ['password', 'key', 'agent']

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function isValidId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v)
}

/** Приводит адрес к виду без скобок IPv6 и пробелов. Возвращает null, если адрес недопустим. */
export function normalizeHost(v: unknown): string | null {
  if (typeof v !== 'string') return null
  let host = v.trim()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (!host || host.length > LIMITS.hostLength || !HOST_RE.test(host)) return null
  return host
}

export function normalizeName(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const name = v.replace(/\s+/g, ' ').trim()
  if (!name || name.length > LIMITS.nameLength || CONTROL_RE.test(name)) return null
  return name
}

export function normalizeUsername(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const user = v.trim()
  if (!user || user.length > LIMITS.userLength || /\s/.test(user) || CONTROL_RE.test(user)) return null
  return user
}

export function normalizePort(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null
}

export function normalizeKeyPath(v: unknown): string | null {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string') return null
  const p = v.trim()
  if (p.length > LIMITS.keyPathLength || CONTROL_RE.test(p)) return null
  return p
}

/** Проверяет сессию. Возвращает нормализованную копию или текст ошибки. */
export function checkSession(raw: unknown): SessionNode | string {
  if (!isObject(raw) || raw.type !== 'session') return 'не является сессией'
  if (!isValidId(raw.id)) return 'некорректный идентификатор'
  const name = normalizeName(raw.name)
  if (!name) return 'некорректное название'
  const host = normalizeHost(raw.host)
  if (!host) return 'некорректный адрес сервера'
  const port = normalizePort(raw.port)
  if (!port) return 'некорректный порт'
  const username = normalizeUsername(raw.username)
  if (!username) return 'некорректное имя пользователя'
  const auth = AUTH_METHODS.includes(raw.auth as AuthMethod) ? (raw.auth as AuthMethod) : null
  if (!auth) return 'неизвестный способ входа'
  const keyPath = normalizeKeyPath(raw.keyPath)
  if (keyPath === null) return 'некорректный путь к ключу'
  const session: SessionNode = { type: 'session', id: raw.id, name, host, port, username, auth, keyPath }
  if (isValidId(raw.onConnect)) session.onConnect = raw.onConnect
  if (raw.mark === 'none' || SERVER_MARKS.includes(raw.mark as ServerMark)) session.mark = raw.mark as ServerMark | 'none'
  if (raw.via !== undefined && raw.via !== null) {
    const via = checkRoute(raw.via)
    if (!via) return 'некорректный маршрут'
    if (via.type === 'jump' && via.sessionId === raw.id) return 'сессия не может подключаться через саму себя'
    session.via = via
  }
  if (raw.fallback !== undefined && raw.fallback !== null) {
    const fallback = isObject(raw.fallback) && raw.fallback.type === 'direct' ? ({ type: 'direct' } as const) : checkRoute(raw.fallback)
    if (!fallback) return 'некорректный запасной путь'
    if (fallback.type === 'jump' && fallback.sessionId === raw.id) return 'сессия не может подключаться через саму себя'
    // Запасной путь, совпадающий с основным, бессмысленен — просто не сохраняем его.
    if (!sameRoute(fallback, session.via)) session.fallback = fallback
  }
  if (raw.tunnels !== undefined) {
    if (!Array.isArray(raw.tunnels) || raw.tunnels.length > LIMITS.tunnels) return 'некорректный список туннелей'
    const tunnels: Tunnel[] = []
    const ids = new Set<string>()
    for (const item of raw.tunnels) {
      const tunnel = checkTunnel(item)
      if (typeof tunnel === 'string') return `туннель: ${tunnel}`
      if (ids.has(tunnel.id)) return 'туннель: повтор идентификатора'
      ids.add(tunnel.id)
      tunnels.push(tunnel)
    }
    if (tunnels.length) session.tunnels = tunnels
  }
  if (raw.web !== undefined) {
    if (!Array.isArray(raw.web) || raw.web.length > LIMITS.webLinks) return 'некорректный список веб-панелей'
    const web: WebLink[] = []
    const ids = new Set<string>()
    for (const item of raw.web) {
      const link = checkWebLink(item)
      if (typeof link === 'string') return `веб-панель: ${link}`
      if (ids.has(link.id)) return 'веб-панель: повтор идентификатора'
      ids.add(link.id)
      web.push(link)
    }
    if (web.length) session.web = web
  }
  return session
}

/** Сохранённая веб-панель сессии: название и адрес (как его видит сервер). */
export function checkWebLink(raw: unknown): WebLink | string {
  if (!isObject(raw)) return 'запись повреждена'
  if (!isValidId(raw.id)) return 'некорректный идентификатор'
  const name = normalizeName(raw.name)
  if (!name) return 'некорректное название'
  const url = normalizeWebUrl(raw.url)
  if (!url) return 'некорректный адрес'
  return { id: raw.id, name, url }
}

/** Маршрут сессии: через прокси или через другой сервер. */
/** Один и тот же путь? undefined и { type: 'direct' } — оба «напрямую». */
export function sameRoute(a: SessionFallback | undefined | null, b: SessionFallback | undefined | null): boolean {
  const x = a && a.type !== 'direct' ? a : null
  const y = b && b.type !== 'direct' ? b : null
  if (!x || !y) return !x && !y
  if (x.type === 'proxy') return y.type === 'proxy' && x.proxyId === y.proxyId
  return y.type === 'jump' && x.sessionId === y.sessionId
}

export function checkRoute(raw: unknown): SessionRoute | null {
  if (!isObject(raw)) return null
  if (raw.type === 'proxy' && isValidId(raw.proxyId)) return { type: 'proxy', proxyId: raw.proxyId }
  if (raw.type === 'jump' && isValidId(raw.sessionId)) return { type: 'jump', sessionId: raw.sessionId }
  return null
}

const utf8Length = (v: string): number => new TextEncoder().encode(v).length

/** Логин прокси: без пробелов и двоеточия (оно разделяет логин и пароль в HTTP). */
export function normalizeProxyUser(v: unknown): string | null {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string') return null
  const user = v.trim()
  if (!user) return ''
  if (utf8Length(user) > LIMITS.proxySecret || /[\s:]/.test(user) || CONTROL_RE.test(user)) return null
  return user
}

export function proxyPasswordProblem(v: string): string | null {
  if (!v) return 'Введите пароль'
  if (utf8Length(v) > LIMITS.proxySecret) return 'Слишком длинный пароль'
  if (CONTROL_RE.test(v)) return 'В пароле есть недопустимые символы'
  return null
}

/** Пароль прокси Termion на сервере: он открыт в интернет, поэтому не короче 8 символов. */
export function managedProxyPasswordProblem(v: string): string | null {
  const base = proxyPasswordProblem(v)
  if (base) return base
  return [...v].length < 8 ? 'Пароль прокси на сервере — не короче 8 символов' : null
}

function checkManaged(raw: unknown): ManagedProxy | null {
  if (!isObject(raw) || !isValidId(raw.sessionId) || typeof raw.unit !== 'string' || !PROXY_UNIT_RE.test(raw.unit)) return null
  const firewall = raw.firewall === 'ufw' || raw.firewall === 'firewalld' ? raw.firewall : null
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0
  return { sessionId: raw.sessionId, unit: raw.unit, firewall, createdAt }
}

/** Прокси из списка: нормализованная копия или текст ошибки. */
export function checkProxy(raw: unknown): ProxyDef | string {
  if (!isObject(raw)) return 'запись повреждена'
  if (!isValidId(raw.id)) return 'некорректный идентификатор'
  const name = normalizeName(raw.name)
  if (!name) return 'некорректное название'
  const kind = PROXY_KINDS.includes(raw.kind as ProxyKind) ? (raw.kind as ProxyKind) : null
  if (!kind) return 'неизвестный вид прокси'
  const host = normalizeHost(raw.host)
  if (!host) return 'некорректный адрес'
  const port = normalizePort(raw.port)
  if (!port) return 'некорректный порт'
  const username = normalizeProxyUser(raw.username)
  if (username === null) return 'некорректный логин'
  const managed = raw.managed === undefined || raw.managed === null ? null : checkManaged(raw.managed)
  if (raw.managed && !managed) return 'повреждены сведения о прокси на сервере'
  return { id: raw.id, name, kind, host, port, username, managed }
}

export function checkProxies(raw: unknown, strict: boolean): { proxies: ProxyDef[]; dropped: string[] } {
  if (!Array.isArray(raw)) {
    if (strict) throw new ValidationError('Список прокси должен быть массивом.')
    return { proxies: [], dropped: ['список прокси повреждён'] }
  }
  if (raw.length > LIMITS.proxies) {
    if (strict) throw new ValidationError(`Не больше ${LIMITS.proxies} прокси.`)
    raw = raw.slice(0, LIMITS.proxies)
  }
  const proxies: ProxyDef[] = []
  const dropped: string[] = []
  const ids = new Set<string>()
  for (const item of raw as unknown[]) {
    const proxy = checkProxy(item)
    const problem = typeof proxy === 'string' ? proxy : ids.has(proxy.id) ? 'повтор идентификатора' : null
    if (problem || typeof proxy === 'string') {
      if (strict) throw new ValidationError(`Прокси: ${problem}.`)
      dropped.push(`прокси пропущен: ${problem}`)
      continue
    }
    ids.add(proxy.id)
    proxies.push(proxy)
  }
  return { proxies, dropped }
}

/** Туннель сессии: порт, который слушать, и куда вести. */
export function checkTunnel(raw: unknown): Tunnel | string {
  if (!isObject(raw)) return 'запись повреждена'
  if (!isValidId(raw.id)) return 'некорректный идентификатор'
  const kind = TUNNEL_KINDS.includes(raw.kind as TunnelKind) ? (raw.kind as TunnelKind) : null
  if (!kind) return 'неизвестный вид'
  const listenPort = normalizePort(raw.listenPort)
  if (!listenPort) return 'некорректный порт'
  const name = typeof raw.name === 'string' ? raw.name.replace(/\s+/g, ' ').trim() : ''
  if (name.length > LIMITS.nameLength || CONTROL_RE.test(name)) return 'некорректная подпись'
  if (kind === 'socks') return { id: raw.id, kind, name, listenPort, host: '', port: 0, auto: raw.auto === true }
  const host = normalizeHost(raw.host)
  if (!host) return 'некорректный адрес назначения'
  const port = normalizePort(raw.port)
  if (!port) return 'некорректный порт назначения'
  return { id: raw.id, kind, name, listenPort, host, port, auto: raw.auto === true }
}

/** Макрос из окна или с диска: текст или null, если запись повреждена. */
export function checkMacro(raw: unknown): Macro | string {
  if (!isObject(raw)) return 'не является макросом'
  if (!isValidId(raw.id)) return 'некорректный идентификатор'
  const name = normalizeName(raw.name)
  if (!name) return 'некорректное название'
  if (typeof raw.commands !== 'string' || !raw.commands.trim() || raw.commands.length > LIMITS.macroLength) return 'нет команд'
  const scope = checkScope(raw.scope)
  if (!scope) return 'некорректная область'
  const hotkey = typeof raw.hotkey === 'string' && raw.hotkey && !hotkeyProblem(raw.hotkey) ? raw.hotkey : ''
  const delay = (MACRO_DELAYS as readonly number[]).includes(raw.delay as number) ? (raw.delay as number) : 0
  return { id: raw.id, name, commands: raw.commands.replace(/\r\n?/g, '\n'), enter: raw.enter !== false, delay, scope, hotkey }
}

/**
 * Где виден макрос. Старые записи (одна папка, одна сессия, только компьютер) переводятся
 * в выбор нескольких мест. null — запись повреждена.
 */
export function checkScope(raw: unknown): MacroScope | null {
  const s = isObject(raw) ? raw : {}
  const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter(isValidId))].slice(0, LIMITS.scopeItems) : [])
  if (s.type === 'folder' || s.type === 'session') {
    if (!isValidId(s.id)) return null
    return { type: 'some', local: false, folders: s.type === 'folder' ? [s.id] : [], sessions: s.type === 'session' ? [s.id] : [] }
  }
  if (s.type === 'local') return { type: 'some', local: true, folders: [], sessions: [] }
  if (s.type === 'some') {
    const scope: MacroScope = { type: 'some', local: s.local === true, folders: ids(s.folders), sessions: ids(s.sessions) }
    // Ничего не выбрано — значит везде.
    return scope.local || scope.folders.length || scope.sessions.length ? scope : { type: 'all' }
  }
  return { type: 'all' }
}

/**
 * Список макросов. strict — для данных из окна (любая ошибка — исключение),
 * иначе повреждённые записи пропускаются (чтение файла с диска).
 */
export function checkMacros(raw: unknown, strict: boolean): { macros: Macro[]; dropped: string[] } {
  if (!Array.isArray(raw)) {
    if (strict) throw new ValidationError('Список макросов повреждён.')
    return { macros: [], dropped: ['список макросов повреждён'] }
  }
  if (raw.length > LIMITS.maxMacros) {
    if (strict) throw new ValidationError('Слишком много макросов.')
  }
  const macros: Macro[] = []
  const dropped: string[] = []
  const ids = new Set<string>()
  const hotkeys = new Set<string>()
  for (const item of raw.slice(0, LIMITS.maxMacros)) {
    const m = checkMacro(item)
    if (typeof m === 'string' || ids.has(m.id)) {
      const why = typeof m === 'string' ? m : 'повторяющийся идентификатор'
      if (strict) throw new ValidationError(`Макрос: ${why}.`)
      dropped.push(why)
      continue
    }
    if (m.hotkey && hotkeys.has(m.hotkey)) m.hotkey = '' // одна клавиша — один макрос
    if (m.hotkey) hotkeys.add(m.hotkey)
    ids.add(m.id)
    macros.push(m)
  }
  return { macros, dropped }
}

export interface TreeCheckResult {
  tree: TreeNode[]
  /** Описания пропущенных записей (только в мягком режиме). */
  dropped: string[]
}

/**
 * Проверяет дерево сессий.
 * strict = true — любая ошибка бросает ValidationError (для данных из окна).
 * strict = false — повреждённые записи пропускаются (для чтения файла с диска).
 */
export function checkTree(raw: unknown, strict: boolean): TreeCheckResult {
  const dropped: string[] = []
  const seen = new Set<string>()
  let count = 0

  const reject = (what: string): null => {
    if (strict) throw new ValidationError(what)
    dropped.push(what)
    return null
  }

  const walk = (list: unknown, depth: number, where: string): TreeNode[] => {
    if (!Array.isArray(list)) {
      reject(`${where}: ожидался список`)
      return []
    }
    const out: TreeNode[] = []
    for (const item of list) {
      const node = checkNode(item, depth, where)
      if (node) out.push(node)
    }
    return out
  }

  const checkNode = (item: unknown, depth: number, where: string): TreeNode | null => {
    if (++count > LIMITS.maxNodes) return reject('слишком много записей')
    if (!isObject(item)) return reject(`${where}: запись повреждена`)
    const label = typeof item.name === 'string' ? `«${item.name.slice(0, 60)}»` : 'без названия'
    if (isValidId(item.id) && seen.has(item.id)) return reject(`${where}: повтор идентификатора у ${label}`)
    if (item.type === 'session') {
      const s = checkSession(item)
      if (typeof s === 'string') return reject(`${where}: сессия ${label} — ${s}`)
      seen.add(s.id)
      return s
    }
    if (item.type === 'folder') {
      if (!isValidId(item.id)) return reject(`${where}: папка ${label} — некорректный идентификатор`)
      const name = normalizeName(item.name)
      if (!name) return reject(`${where}: папка — некорректное название`)
      if (depth >= LIMITS.maxDepth) return reject(`${where}: папка «${name}» вложена слишком глубоко`)
      seen.add(item.id)
      const folder: FolderNode = {
        type: 'folder',
        id: item.id,
        name,
        expanded: item.expanded !== false,
        children: walk(item.children, depth + 1, `папка «${name}»`)
      }
      if (SERVER_MARKS.includes(item.mark as ServerMark)) folder.mark = item.mark as ServerMark
      return folder
    }
    return reject(`${where}: неизвестный тип записи у ${label}`)
  }

  const tree = walk(raw, 0, 'корень')
  return { tree, dropped }
}

const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback

const clampNumber = (v: unknown, min: number, max: number, fallback: number, step = 0): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  let n = Math.min(max, Math.max(min, v))
  if (step) n = Math.round(n / step) * step
  return Number(n.toFixed(4))
}

/** Настройки никогда не бросают ошибку: недопустимые значения заменяются значениями по умолчанию. */
export function normalizeSettings(raw: unknown): Settings {
  const d = DEFAULT_SETTINGS
  const r = isObject(raw) ? raw : {}
  const t = isObject(r.terminal) ? r.terminal : {}
  const f = isObject(r.files) ? r.files : {}
  const e = isObject(r.editor) ? r.editor : {}
  const m = isObject(r.monitor) ? r.monitor : {}
  const mc = isObject(r.macros) ? r.macros : {}
  const db = isObject(r.dashboard) ? r.dashboard : {}
  const st = isObject(r.systemThemes) ? r.systemThemes : {}
  const sf = isObject(r.safety) ? r.safety : {}
  const nt = isObject(r.notify) ? r.notify : {}
  const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback)
  const servers = Array.isArray(db.servers) ? [...new Set(db.servers.filter(isValidId))].slice(0, LIMITS.dashboardServers) : d.dashboard.servers
  return {
    theme: pick<ThemeChoice>(r.theme, [...THEME_IDS, 'system'], d.theme),
    systemThemes: {
      light: pick<ThemeId>(st.light, THEME_IDS, d.systemThemes.light),
      dark: pick<ThemeId>(st.dark, THEME_IDS, d.systemThemes.dark)
    },
    accent: isHexColor(r.accent) ? r.accent.toLowerCase() : null,
    glass: bool(r.glass, d.glass),
    layout: pick<LayoutId>(r.layout, ['stacked', 'classic', 'ide'], d.layout),
    sidebarWidth: clampNumber(r.sidebarWidth, 200, 520, d.sidebarWidth, 1),
    terminal: {
      font: pick<TerminalFont>(t.font, ['cascadia', 'jetbrains', 'consolas'], d.terminal.font),
      fontSize: clampNumber(t.fontSize, 9, 28, d.terminal.fontSize, 0.5),
      lineHeight: clampNumber(t.lineHeight, 1, 1.8, d.terminal.lineHeight, 0.05),
      cursorStyle: pick<CursorStyle>(t.cursorStyle, ['block', 'bar', 'underline'], d.terminal.cursorStyle),
      cursorBlink: typeof t.cursorBlink === 'boolean' ? t.cursorBlink : d.terminal.cursorBlink,
      scrollback: clampNumber(t.scrollback, 500, 200_000, d.terminal.scrollback, 1),
      copyOnSelect: typeof t.copyOnSelect === 'boolean' ? t.copyOnSelect : d.terminal.copyOnSelect,
      rightClickPaste: typeof t.rightClickPaste === 'boolean' ? t.rightClickPaste : d.terminal.rightClickPaste,
      defaultShell: typeof t.defaultShell === 'string' && t.defaultShell.length <= 200 ? t.defaultShell : d.terminal.defaultShell,
      scheme: pick<ThemeId | 'theme'>(t.scheme, [...THEME_IDS, 'theme'], d.terminal.scheme),
      highlight: bool(t.highlight, d.terminal.highlight)
    },
    files: {
      showHidden: bool(f.showHidden, d.files.showHidden),
      followTerminal: bool(f.followTerminal, d.files.followTerminal),
      confirmMove: bool(f.confirmMove, d.files.confirmMove)
    },
    editor: {
      wordWrap: bool(e.wordWrap, d.editor.wordWrap)
    },
    monitor: {
      statusBar: bool(m.statusBar, d.monitor.statusBar)
    },
    macros: {
      showBar: bool(mc.showBar, d.macros.showBar)
    },
    dashboard: {
      enabled: bool(db.enabled, d.dashboard.enabled),
      servers: [...servers],
      range: pick<DashboardRange>(db.range, ['1h', '6h', '24h'], d.dashboard.range)
    },
    safety: {
      confirmProd: bool(sf.confirmProd, d.safety.confirmProd)
    },
    notify: {
      commands: bool(nt.commands, d.notify.commands),
      servers: bool(nt.servers, d.notify.servers)
    }
  }
}

/** Абсолютный путь на сервере (POSIX). Возвращает нормализованный путь или null. */
export function normalizeRemotePath(v: unknown): string | null {
  if (typeof v !== 'string' || !v.startsWith('/') || v.length > 4096 || v.includes('\0')) return null
  const parts: string[] = []
  for (const part of v.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}

/** Имя нового файла или папки: без «/», не «.» и не «..». */
export function checkFileName(v: unknown): string | null {
  if (typeof v !== 'string') return 'Введите имя'
  const name = v.trim()
  if (!name) return 'Введите имя'
  if (name === '.' || name === '..') return 'Такое имя нельзя использовать'
  if (name.includes('/')) return 'Имя не может содержать «/»'
  if (name.includes('\0') || CONTROL_RE.test(name)) return 'Имя содержит недопустимые символы'
  if (new TextEncoder().encode(name).length > 255) return 'Слишком длинное имя'
  return null
}
