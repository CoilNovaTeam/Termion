// Веб-панели серверов в окне Termion.
//
// Страница открывается во вкладке (<webview>) в отдельном хранилище браузера для каждого
// сервера: cookies и входы одного сервера не видны страницам другого. Все запросы хранилища
// идут через прокси этого сервера (см. proxy.ts) — и 127.0.0.1, и localhost тоже. Пока
// у сервера нет открытых вкладок, прокси хранилища указывает на закрытый порт: страница не
// может случайно уйти напрямую с компьютера.
//
// Страницам ничего не разрешено, кроме записи в буфер обмена (кнопки «Копировать»): ни
// уведомлений, ни камеры, ни новых окон (ссылка «в новом окне» открывается вкладкой Termion).

import { app, session as electronSession, shell, type Session, type WebContents } from 'electron'
import { promises as fsp } from 'node:fs'
import { basename, join } from 'node:path'
import type { Client } from 'ssh2'
import { IPC } from '@shared/ipc'
import { newId } from '@shared/tree'
import type { WebAttachResult, WebProblem } from '@shared/types'
import { isValidId, LIMITS } from '@shared/validate'
import { isInnerHost, normalizeWebUrl, webTarget } from '@shared/web'
import { PanelProxy, describeProblem } from './proxy'

const PREFIX = 'wp-'
/** Прокси «никуда»: на этом порту никто не слушает, соединения не будет. */
const CLOSED_PROXY = 'socks5://127.0.0.1:9'
/** Без этого правила Chromium ходит на 127.0.0.1 и localhost мимо прокси — то есть на сам компьютер. */
const BYPASS = '<-loopback>'
const AUTH_TIMEOUT = 5 * 60_000
/** Сколько новых окон страница может открыть за POPUP_WINDOW мс. */
const POPUP_LIMIT = 4
const POPUP_WINDOW = 10_000

export const partitionOf = (sessionId: string): string => `persist:${PREFIX}${sessionId}`

function sessionIdOf(partition: unknown): string | null {
  if (typeof partition !== 'string' || !partition.startsWith(`persist:${PREFIX}`)) return null
  const id = partition.slice(`persist:${PREFIX}`.length)
  return isValidId(id) ? id : null
}

interface Route {
  sessionId: string
  partition: string
  ses: Session
  proxy: PanelProxy | null
  starting: Promise<void> | null
  tabs: Set<string>
}

interface PendingAuth {
  contentsId: number
  callback: (username?: string, password?: string) => void
  timer: NodeJS.Timeout
}

export interface WebPanelsDeps {
  /** Готовое подключение вкладки этого сервера (любое из открытых). */
  clientFor(sessionId: string): Client | null
  /** Сервер вкладки-терминала (только готового подключения этого окна). */
  sessionOfConn(ownerId: number, connId: unknown): string | null
  /** Окно, которому сообщать о запросах страниц. */
  host(): WebContents | null
  devTools: boolean
}

/** Сочетания, которые на странице должна обработать программа (остальное — странице). */
export function isForwardedKey(input: Pick<Electron.Input, 'type' | 'code' | 'control' | 'shift' | 'alt' | 'meta'>): boolean {
  if (input.type !== 'keyDown' || input.meta) return false
  const { code, control: ctrl, shift, alt } = input
  if (!ctrl && !alt && !shift) return code === 'F5' || code === 'F6'
  if (alt && !ctrl && !shift) return code === 'ArrowLeft' || code === 'ArrowRight'
  if (!ctrl || alt) return false
  if (code === 'Tab') return true
  if (shift) return ['KeyP', 'KeyN', 'KeyT', 'KeyW', 'KeyD', 'KeyR', 'KeyF', 'Equal'].includes(code)
  return ['KeyP', 'KeyR', 'KeyL', 'Comma', 'PageUp', 'PageDown', 'F5', 'Equal', 'Minus', 'Digit0', 'NumpadAdd', 'NumpadSubtract', 'Numpad0'].includes(code)
}

/** Подпись браузера без «Electron» и «Termion»: некоторые страницы не пускают незнакомые браузеры. */
export function plainUserAgent(ua: string): string {
  return ua.replace(/\s(Electron|termion|Termion)\/\S+/g, '')
}

export class WebPanels {
  private readonly routes = new Map<string, Route>()
  private readonly tabs = new Map<string, string>()
  private readonly prepared = new WeakSet<Session>()
  private readonly auth = new Map<string, PendingAuth>()

  constructor(private readonly deps: WebPanelsDeps) {}

  /** Вкладка веб-панели открылась (или её сервер переподключился). */
  async attach(ownerId: number, tabId: unknown, connId: unknown): Promise<WebAttachResult> {
    if (!isValidId(tabId)) throw new Error('Некорректная вкладка.')
    const sessionId = this.deps.sessionOfConn(ownerId, connId)
    if (!sessionId) throw new Error('Нет подключения к серверу.')
    const prev = this.tabs.get(tabId)
    if (prev && prev !== sessionId) this.detach(tabId)
    const route = this.route(sessionId)
    route.tabs.add(tabId)
    this.tabs.set(tabId, sessionId)
    await this.ensureProxy(route)
    return { partition: route.partition }
  }

  /** Вкладка закрылась. Последняя вкладка сервера закрывает и путь через него. */
  detach(tabId: unknown): void {
    if (typeof tabId !== 'string') return
    const sessionId = this.tabs.get(tabId)
    if (!sessionId) return
    this.tabs.delete(tabId)
    const route = this.routes.get(sessionId)
    if (!route) return
    route.tabs.delete(tabId)
    if (!route.tabs.size) this.stopRoute(route)
  }

  /** Почему не открылся адрес — по последней попытке соединиться через сервер. */
  problem(tabId: unknown, url: unknown): WebProblem | null {
    const sessionId = typeof tabId === 'string' ? this.tabs.get(tabId) : undefined
    const target = typeof url === 'string' ? webTarget(url) : null
    if (!sessionId || !target) return null
    const route = this.routes.get(sessionId)
    if (!route?.proxy) return describeProblem('offline', target.host, target.port)
    return route.proxy.problem(target.host, target.port)
  }

  /** Открыть адрес в браузере компьютера: порт на 127.0.0.1 ведёт к нему через сервер. */
  async external(tabId: unknown, url: unknown): Promise<string> {
    const sessionId = typeof tabId === 'string' ? this.tabs.get(tabId) : undefined
    const href = normalizeWebUrl(url)
    const target = href ? webTarget(href) : null
    if (!sessionId || !href || !target) throw new Error('Некорректный адрес.')
    const route = this.routes.get(sessionId)
    if (!route?.proxy) throw new Error('Нет подключения к серверу.')
    const port = await route.proxy.localPort(target.host, target.port)
    const u = new URL(href)
    const local = `${u.protocol}//127.0.0.1:${port}${u.pathname}${u.search}${u.hash}`
    await shell.openExternal(local)
    return local
  }

  /** Забыть входы, cookies и данные страниц сервера. */
  async forget(sessionId: unknown): Promise<void> {
    if (!isValidId(sessionId)) throw new Error('Некорректная сессия.')
    const ses = electronSession.fromPartition(partitionOf(sessionId))
    this.prepare(ses)
    await ses.clearStorageData()
    await ses.clearAuthCache()
    await ses.clearCache()
  }

  /** Разрешить ли вставить страницу (will-attach-webview): только в хранилище с готовым путём через сервер. */
  allowAttach(prefs: Electron.WebPreferences, params: Record<string, string>): boolean {
    const sessionId = sessionIdOf(params.partition)
    const route = sessionId ? this.routes.get(sessionId) : undefined
    if (!route?.proxy) return false
    if (params.src && params.src !== 'about:blank' && !normalizeWebUrl(params.src)) return false
    delete prefs.preload
    // Новые окна страницы разрешены только затем, чтобы их видел setWindowOpenHandler (см. guard):
    // окно всегда отменяется, а ссылка открывается вкладкой Termion. Без этого ссылки «в новом
    // окне» (target="_blank") молча не открывались бы вовсе.
    ;(prefs as Record<string, unknown>).disablePopups = false
    Object.assign(prefs, {
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      navigateOnDragDrop: false,
      webviewTag: false,
      plugins: false,
      spellcheck: false,
      devTools: this.deps.devTools
    } satisfies Electron.WebPreferences)
    return true
  }

  /** Правила для каждой вставленной страницы: куда ей можно уйти и что она может. */
  guard(guest: WebContents): void {
    const send = (channel: string, payload: unknown) => {
      const host = this.deps.host()
      if (host && !host.isDestroyed()) host.send(channel, payload)
    }
    // Не больше нескольких новых вкладок подряд: страница не должна засыпать окно вкладками.
    let opened: number[] = []
    guest.setWindowOpenHandler(({ url }) => {
      const now = Date.now()
      opened = opened.filter((t) => now - t < POPUP_WINDOW)
      if (opened.length >= POPUP_LIMIT) return { action: 'deny' }
      opened.push(now)
      if (normalizeWebUrl(url)) send(IPC.evWebWindow, { contentsId: guest.id, url })
      else if (/^mailto:/i.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    guest.on('will-navigate', (event, url) => {
      if (normalizeWebUrl(url) || url === 'about:blank') return
      event.preventDefault()
      if (/^mailto:/i.test(url)) void shell.openExternal(url)
    })
    guest.on('before-input-event', (event, input) => {
      if (!isForwardedKey(input)) return
      event.preventDefault()
      send(IPC.evWebKey, {
        contentsId: guest.id,
        code: input.code,
        key: input.key,
        ctrl: input.control,
        shift: input.shift,
        alt: input.alt,
        meta: input.meta
      })
    })
    // Ctrl+колесо мыши — масштаб страницы.
    guest.on('zoom-changed', (_e, direction) => {
      const level = Math.max(-3, Math.min(4, guest.getZoomLevel() + (direction === 'in' ? 0.5 : -0.5)))
      guest.setZoomLevel(level)
      send(IPC.evWebZoom, { contentsId: guest.id, level })
    })
    guest.on('login', (event, _details, authInfo, callback) => {
      if (authInfo.isProxy) return
      event.preventDefault()
      const host = this.deps.host()
      if (!host || host.isDestroyed()) return callback()
      const id = newId()
      const timer = setTimeout(() => this.authReply(id, null), AUTH_TIMEOUT)
      this.auth.set(id, { contentsId: guest.id, callback, timer })
      send(IPC.evWebAuth, { id, contentsId: guest.id, host: authInfo.host, port: authInfo.port, realm: authInfo.realm.slice(0, 200) })
    })
    guest.once('destroyed', () => {
      for (const [id, p] of this.auth) if (p.contentsId === guest.id) this.authReply(id, null)
    })
  }

  /** Ответ на вопрос страницы о логине и пароле. null — отказаться. */
  authReply(id: unknown, raw: unknown): void {
    if (typeof id !== 'string') return
    const pending = this.auth.get(id)
    if (!pending) return
    this.auth.delete(id)
    clearTimeout(pending.timer)
    const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null
    const ok = (v: unknown): v is string => typeof v === 'string' && v.length <= LIMITS.passwordLength
    if (r && ok(r.username) && ok(r.password)) pending.callback(r.username, r.password)
    else {
      pending.callback()
      const host = this.deps.host()
      if (host && !host.isDestroyed()) host.send(IPC.evWebAuthCancel, id)
    }
  }

  /** Окно перезагрузилось или закрывается: закрыть все пути через серверы. */
  disposeAll(): void {
    for (const route of this.routes.values()) this.stopRoute(route)
    this.tabs.clear()
    for (const id of [...this.auth.keys()]) this.authReply(id, null)
  }

  // ---------- хранилища и прокси ----------

  private route(sessionId: string): Route {
    let route = this.routes.get(sessionId)
    if (!route) {
      const partition = partitionOf(sessionId)
      const ses = electronSession.fromPartition(partition)
      this.prepare(ses)
      route = { sessionId, partition, ses, proxy: null, starting: null, tabs: new Set() }
      this.routes.set(sessionId, route)
    }
    return route
  }

  private ensureProxy(route: Route): Promise<void> {
    if (route.proxy && !route.proxy.isStopped) return Promise.resolve()
    if (route.starting) return route.starting
    route.starting = (async () => {
      const proxy = new PanelProxy(() => this.deps.clientFor(route.sessionId))
      const port = await proxy.start()
      try {
        await route.ses.setProxy({ mode: 'fixed_servers', proxyRules: `socks5://127.0.0.1:${port}`, proxyBypassRules: BYPASS })
        await route.ses.closeAllConnections()
      } catch (err) {
        proxy.stop()
        throw err
      }
      if (!route.tabs.size || this.routes.get(route.sessionId) !== route) {
        // Вкладку закрыли, пока открывался порт. Хранилище закрываем, только если его не взял
        // новый путь (вкладку открыли снова) — иначе перебили бы его прокси.
        proxy.stop()
        if (!this.routes.has(route.sessionId)) await this.closeProxy(route.ses)
        return
      }
      route.proxy = proxy
    })().finally(() => {
      route.starting = null
    })
    return route.starting
  }

  private stopRoute(route: Route): void {
    route.proxy?.stop()
    route.proxy = null
    this.routes.delete(route.sessionId)
    void this.closeProxy(route.ses)
  }

  private async closeProxy(ses: Session): Promise<void> {
    try {
      await ses.setProxy({ mode: 'fixed_servers', proxyRules: CLOSED_PROXY, proxyBypassRules: BYPASS })
      await ses.closeAllConnections()
    } catch {
      // хранилище уже закрыто вместе с программой
    }
  }

  /** Один раз для каждого хранилища: разрешения, сертификаты, скачивания. */
  private prepare(ses: Session): void {
    if (this.prepared.has(ses)) return
    this.prepared.add(ses)
    // До первой страницы: никакого «напрямую» (по умолчанию было бы как в системе).
    void ses.setProxy({ mode: 'fixed_servers', proxyRules: CLOSED_PROXY, proxyBypassRules: BYPASS }).catch(() => undefined)
    const allowed = (permission: string) => permission === 'clipboard-sanitized-write'
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed(permission)))
    ses.setPermissionCheckHandler((_wc, permission) => allowed(permission))
    ses.setDevicePermissionHandler(() => false)
    // Самодельные сертификаты страниц внутри сервера принимаем: до сервера всё и так идёт
    // по SSH. Для адресов в интернете — обычная проверка Chromium.
    ses.setCertificateVerifyProc((req, callback) => callback(isInnerHost(req.hostname) ? 0 : -3))
    ses.setUserAgent(plainUserAgent(ses.getUserAgent()))
    ses.setSpellCheckerEnabled(false)
    ses.on('will-download', (_event, item, contents) => {
      const name = basename(item.getFilename() || 'download').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || 'download'
      item.setSaveDialogOptions({ title: 'Сохранить файл со страницы', defaultPath: join(app.getPath('downloads'), name) })
      item.once('done', (_e, state) => {
        const host = this.deps.host()
        const path = item.getSavePath()
        if (host && !host.isDestroyed() && path) host.send(IPC.evWebDownload, { contentsId: contents?.id ?? 0, name: basename(path), path, state })
      })
    })
  }
}

/**
 * Хранилища страниц удалённых сессий — удалить при запуске (пока их никто не открыл).
 * dir — папка служебных данных Chromium, sessionIds — все сессии, которые есть.
 * Имена папок сравниваем без учёта регистра: в Windows «wp-Ab» и «wp-ab» — одна папка.
 */
export async function removeStalePartitions(dir: string, sessionIds: Iterable<string>): Promise<number> {
  const base = join(dir, 'Partitions')
  let names: string[]
  try {
    names = await fsp.readdir(base)
  } catch {
    return 0
  }
  const alive = new Set([...sessionIds].map((id) => id.toLowerCase()))
  let removed = 0
  for (const name of names) {
    if (!name.toLowerCase().startsWith(PREFIX)) continue
    const id = name.slice(PREFIX.length)
    if (!isValidId(id) || alive.has(id.toLowerCase())) continue
    try {
      await fsp.rm(join(base, name), { recursive: true, force: true })
      removed++
    } catch {
      // файл занят — уберём в следующий раз
    }
  }
  return removed
}
