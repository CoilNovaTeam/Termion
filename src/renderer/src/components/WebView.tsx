// Вкладка веб-панели: страница сервера во встроенном браузере (<webview>), строка адреса,
// поиск по странице, масштаб и понятные сообщения, если страница не открылась.
// Все запросы страницы идут через подключение вкладки-терминала (см. src/main/web).

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { WebProblem } from '@shared/types'
import { normalizeWebUrl, parseWebAddress, swapScheme, webLabel } from '@shared/web'
import { api, errorText } from '../api'
import { activateTab, confirmAction, copyText, hideMenu, openDialog, patchTab, reconnect, showMenu, toast } from '../store/actions'
import { useApp, type MenuEntry, type TerminalTab, type WebTab } from '../store/app'
import { bindContents, forgetWeb, linkFor, onWebCommand, onWebZoom, openFromTab, webLinks, type WebCommand } from '../store/web'
import { Icon, type IconName } from './Icon'

/** То, что нужно от элемента <webview> (типы Electron в окно не подключены). */
interface WebviewElement extends HTMLElement {
  getWebContentsId(): number
  getURL(): string
  canGoBack(): boolean
  canGoForward(): boolean
  goBack(): void
  goForward(): void
  reload(): void
  reloadIgnoringCache(): void
  stop(): void
  loadURL(url: string): Promise<void>
  findInPage(text: string, options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean }): number
  stopFindInPage(action: 'clearSelection' | 'keepSelection' | 'activateSelection'): void
  getZoomLevel(): number
  setZoomLevel(level: number): void
  undo(): void
  redo(): void
  cut(): void
  copy(): void
  paste(): void
  selectAll(): void
}

interface ContextParams {
  x: number
  y: number
  linkURL: string
  selectionText: string
  isEditable: boolean
  editFlags: { canUndo: boolean; canRedo: boolean; canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean }
}

interface Failure {
  code: number
  description: string
  url: string
  problem: WebProblem | null
}

interface CoverAction {
  label: string
  icon?: IconName
  primary?: boolean
  run: () => void
}

/** Что показать поверх страницы: подключение, ошибка, страница упала. */
interface Cover {
  icon: IconName
  spin?: boolean
  title: string
  text?: string
  actions?: CoverAction[]
}

const ZOOM_MIN = -3
const ZOOM_MAX = 4
const zoomPercent = (level: number) => Math.round(Math.pow(1.2, level) * 100)

/** Код ошибки Chromium → что сказать и предложить ли другую схему (http ↔ https). */
function explain(f: Failure): { text: string; swap: string | null } {
  const swap = swapScheme(f.url)
  const https = f.url.startsWith('https:')
  if (f.problem) return { text: f.problem.text, swap: null }
  switch (f.code) {
    case -107: // SSL_PROTOCOL_ERROR
    case -113: // SSL_VERSION_OR_CIPHER_MISMATCH
      return { text: 'По HTTPS страница не ответила — похоже, здесь обычный HTTP.', swap: https ? swap : null }
    case -324: // EMPTY_RESPONSE
    case -100: // CONNECTION_CLOSED
    case -101: // CONNECTION_RESET
      return { text: https ? 'Сервер закрыл соединение, ничего не ответив.' : 'Сервер закрыл соединение, ничего не ответив. Возможно, страница работает по HTTPS.', swap: https ? null : swap }
    case -105: // NAME_NOT_RESOLVED
    case -137: // NAME_RESOLUTION_FAILED
      return { text: 'Сервер не знает такого имени.', swap: null }
    case -7: // TIMED_OUT
    case -118: // CONNECTION_TIMED_OUT
      return { text: 'Страница не ответила вовремя.', swap: null }
    case -120: // SOCKS_CONNECTION_FAILED
    case -130: // PROXY_CONNECTION_FAILED
      return { text: 'Не удалось соединиться через сервер.', swap: null }
    default:
      return { text: `Страница не открылась: ${f.description || `ошибка ${f.code}`}.`, swap: null }
  }
}

export function WebView({ tab, active }: { tab: WebTab; active: boolean }) {
  const owner = useApp((s) => s.tabs.find((t): t is TerminalTab => t.id === tab.ownerId && t.kind === 'terminal'))
  const connId = owner?.state === 'connected' ? owner.connId : null
  const linked = useApp((s) => (tab.linkId ? webLinks(s.tree, tab.sessionId).find((l) => l.id === tab.linkId) : linkFor(s.tree, tab.sessionId, tab.url)))
  const [partition, setPartition] = useState<string | null>(null)
  const [attachError, setAttachError] = useState<string | null>(null)
  const [nav, setNav] = useState({ back: false, forward: false })
  const [fail, setFail] = useState<Failure | null>(null)
  const [crashed, setCrashed] = useState(false)
  const [address, setAddress] = useState(tab.url)
  const [find, setFind] = useState(false)
  const [zoom, setZoom] = useState(0)
  const [view, setView] = useState<WebviewElement | null>(null)
  const viewRef = useRef<WebviewElement | null>(null)
  const addrRef = useRef<HTMLInputElement>(null)
  const editingRef = useRef(false)
  const failRef = useRef<Failure | null>(null)
  const urlRef = useRef(tab.url)
  // Первый адрес задаёт src один раз: дальше страница ходит сама, а src не трогаем (иначе — перезагрузка).
  const [startUrl] = useState(tab.start)
  failRef.current = fail

  // Путь через сервер — при каждом (пере)подключении вкладки-терминала.
  useEffect(() => {
    if (!connId) return
    let cancelled = false
    setAttachError(null)
    api.web.attach(tab.id, connId).then(
      (r) => {
        if (!cancelled) setPartition(r.partition)
      },
      (err) => {
        if (!cancelled) setAttachError(errorText(err))
      }
    )
    return () => {
      cancelled = true
    }
  }, [connId, tab.id])
  useEffect(() => () => api.web.detach(tab.id), [tab.id])

  // Подключение вернулось — страницу, которая не открылась, пробуем снова.
  const hadConn = useRef(!!connId)
  useEffect(() => {
    const was = hadConn.current
    hadConn.current = !!connId
    if (!connId || was || !viewRef.current) return
    const f = failRef.current
    if (f || crashed) {
      setFail(null)
      setCrashed(false)
      viewRef.current.loadURL(f?.url ?? urlRef.current).catch(() => undefined)
    }
  }, [connId, crashed])

  const setUrl = useCallback(
    (url: string) => {
      urlRef.current = url
      patchTab<WebTab>(tab.id, { url })
      if (!editingRef.current) setAddress(url)
    },
    [tab.id]
  )

  const syncNav = () => {
    const el = viewRef.current
    if (el) setNav({ back: el.canGoBack(), forward: el.canGoForward() })
  }

  const go = (url: string) => {
    const el = viewRef.current
    if (!el) return
    setFail(null)
    setCrashed(false)
    el.loadURL(url).catch(() => undefined)
    el.focus()
  }

  const openFind = () => {
    setFind(true)
  }

  const setZoomLevel = (level: number) => {
    const el = viewRef.current
    if (!el) return
    const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, level))
    el.setZoomLevel(next)
    setZoom(next)
  }

  const runCommand = (cmd: WebCommand) => {
    const el = viewRef.current
    switch (cmd) {
      case 'focus':
        requestAnimationFrame(() => viewRef.current?.focus())
        return
      case 'address':
        addrRef.current?.focus()
        addrRef.current?.select()
        return
      case 'find':
        if (el) openFind()
        return
    }
    if (!el) return
    switch (cmd) {
      case 'reload':
      case 'reload-hard':
        if (failRef.current) go(failRef.current.url)
        else if (cmd === 'reload-hard') el.reloadIgnoringCache()
        else el.reload()
        break
      case 'back':
        if (el.canGoBack()) el.goBack()
        break
      case 'forward':
        if (el.canGoForward()) el.goForward()
        break
      case 'zoom-in':
        setZoomLevel(el.getZoomLevel() + 0.5)
        break
      case 'zoom-out':
        setZoomLevel(el.getZoomLevel() - 0.5)
        break
      case 'zoom-reset':
        setZoomLevel(0)
        break
    }
  }
  const commandRef = useRef(runCommand)
  commandRef.current = runCommand
  useEffect(() => onWebCommand(tab.id, (cmd) => commandRef.current(cmd)), [tab.id])
  useEffect(() => onWebZoom(tab.id, setZoom), [tab.id])

  // ---------- меню страницы ----------

  const pageMenu = (p: ContextParams) => {
    const el = viewRef.current
    if (!el) return
    const items: MenuEntry[] = []
    const link = p.linkURL ? normalizeWebUrl(p.linkURL) : null
    if (link) {
      items.push(
        { label: 'Открыть ссылку в новой вкладке', icon: 'browser', onSelect: () => openFromTab(tab.id, link) },
        { label: 'Копировать адрес ссылки', icon: 'link', onSelect: () => copyText(link, 'Адрес ссылки скопирован') },
        'separator'
      )
    }
    if (p.isEditable) {
      items.push(
        { label: 'Отменить', hint: 'Ctrl+Z', disabled: !p.editFlags.canUndo, onSelect: () => el.undo() },
        { label: 'Вырезать', hint: 'Ctrl+X', disabled: !p.editFlags.canCut, onSelect: () => el.cut() },
        { label: 'Копировать', icon: 'copy', hint: 'Ctrl+C', disabled: !p.editFlags.canCopy, onSelect: () => el.copy() },
        { label: 'Вставить', icon: 'paste', hint: 'Ctrl+V', disabled: !p.editFlags.canPaste, onSelect: () => el.paste() },
        { label: 'Выделить всё', icon: 'selectAll', hint: 'Ctrl+A', onSelect: () => el.selectAll() },
        'separator'
      )
    } else if (p.selectionText) {
      items.push({ label: 'Копировать', icon: 'copy', hint: 'Ctrl+C', onSelect: () => el.copy() }, 'separator')
    }
    items.push(
      { label: 'Назад', icon: 'back', hint: 'Alt+←', disabled: !el.canGoBack(), onSelect: () => el.goBack() },
      { label: 'Вперёд', icon: 'forward', hint: 'Alt+→', disabled: !el.canGoForward(), onSelect: () => el.goForward() },
      { label: 'Обновить', icon: 'refresh', hint: 'F5', onSelect: () => runCommand('reload') },
      { label: 'Найти на странице', icon: 'search', hint: 'Ctrl+Shift+F', onSelect: openFind },
      { label: 'Копировать адрес страницы', icon: 'copy', onSelect: () => copyText(el.getURL(), 'Адрес скопирован') }
    )
    // Координаты щелчка Electron отдаёт уже относительно окна, а не страницы.
    showMenu(p.x, p.y, items)
  }
  const pageMenuRef = useRef(pageMenu)
  pageMenuRef.current = pageMenu

  // ---------- события страницы ----------

  useEffect(() => {
    const el = view
    if (!el) return
    viewRef.current = el
    let unbind = () => undefined as void
    const handlers: Array<[string, (e: Event) => void]> = [
      [
        'dom-ready',
        () => {
          unbind()
          unbind = bindContents(tab.id, el.getWebContentsId(), el)
          setZoom(el.getZoomLevel())
          syncNav()
        }
      ],
      ['did-start-loading', () => patchTab<WebTab>(tab.id, { loading: true })],
      [
        'did-stop-loading',
        () => {
          patchTab<WebTab>(tab.id, { loading: false })
          syncNav()
        }
      ],
      [
        'did-navigate',
        (e) => {
          const ev = e as Event & { url: string; httpResponseCode?: number }
          setUrl(ev.url)
          setFail(null)
          setCrashed(false)
          syncNav()
        }
      ],
      [
        'did-navigate-in-page',
        (e) => {
          const ev = e as Event & { url: string; isMainFrame: boolean }
          if (ev.isMainFrame) setUrl(ev.url)
          syncNav()
        }
      ],
      [
        'page-title-updated',
        (e) => {
          const title = (e as Event & { title: string }).title?.trim()
          if (title) patchTab<WebTab>(tab.id, { title: title.length > 80 ? `${title.slice(0, 79)}…` : title })
        }
      ],
      [
        'did-fail-load',
        (e) => {
          const ev = e as Event & { errorCode: number; errorDescription: string; validatedURL: string; isMainFrame: boolean }
          if (!ev.isMainFrame || ev.errorCode === -3) return // -3: переход отменён (новый адрес, «стоп»)
          const url = normalizeWebUrl(ev.validatedURL) ?? urlRef.current
          setFail({ code: ev.errorCode, description: ev.errorDescription, url, problem: null })
          // Как в браузере: в строке адреса и на вкладке — адрес, который не открылся.
          setUrl(url)
          patchTab<WebTab>(tab.id, { loading: false, title: webLabel(url) })
          api.web.problem(tab.id, url).then(
            (problem) => setFail((f) => (f && f.url === url ? { ...f, problem } : f)),
            () => undefined
          )
        }
      ],
      ['render-process-gone', () => setCrashed(true)],
      ['context-menu', (e) => pageMenuRef.current((e as Event & { params: ContextParams }).params)],
      // Щелчок по странице закрывает меню Termion (событие мыши до окна не доходит).
      ['focus', () => hideMenu()]
    ]
    for (const [name, fn] of handlers) el.addEventListener(name, fn)
    return () => {
      for (const [name, fn] of handlers) el.removeEventListener(name, fn)
      unbind()
      if (viewRef.current === el) viewRef.current = null
    }
  }, [view, tab.id, setUrl])

  // ---------- действия панели ----------

  const onAddress = (e: FormEvent) => {
    e.preventDefault()
    const url = parseWebAddress(address)
    if (!url) {
      toast('Адрес не похож на адрес страницы. Например: 127.0.0.1:3000 или localhost:8080/admin', 'error', 5000)
      return
    }
    addrRef.current?.blur()
    go(url)
  }

  const onAddressKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      setAddress(urlRef.current)
      viewRef.current?.focus()
    }
  }

  const external = async () => {
    try {
      const local = await api.web.external(tab.id, urlRef.current)
      toast(`Открыто в браузере: ${webLabel(local)}. Адрес работает, пока открыта эта вкладка.`, 'success', 6000)
    } catch (err) {
      toast(errorText(err), 'error', 6000)
    }
  }

  const save = () => {
    if (linked) openDialog({ type: 'web-link', sessionId: tab.sessionId, editId: linked.id, name: linked.name, url: linked.url })
    else openDialog({ type: 'web-link', sessionId: tab.sessionId, editId: null, name: tab.title || webLabel(tab.url), url: tab.url })
  }

  const moreMenu = (x: number, y: number) => {
    const items: MenuEntry[] = [
      { label: 'Найти на странице', icon: 'search', hint: 'Ctrl+Shift+F', disabled: !view, onSelect: openFind },
      { label: 'Крупнее', icon: 'plus', hint: 'Ctrl+=', disabled: !view || zoom >= ZOOM_MAX, onSelect: () => runCommand('zoom-in') },
      { label: 'Мельче', icon: 'minus', hint: 'Ctrl+−', disabled: !view || zoom <= ZOOM_MIN, onSelect: () => runCommand('zoom-out') },
      { label: `Обычный размер${zoom ? ` (сейчас ${zoomPercent(zoom)}%)` : ''}`, hint: 'Ctrl+0', disabled: !view || zoom === 0, onSelect: () => runCommand('zoom-reset') },
      'separator',
      { label: 'Копировать адрес', icon: 'copy', onSelect: () => copyText(urlRef.current, 'Адрес скопирован') },
      { label: 'Открыть в браузере компьютера', icon: 'external', disabled: !connId, onSelect: () => void external() },
      { label: 'Перейти к терминалу', icon: 'term', onSelect: () => activateTab(tab.ownerId) },
      'separator',
      {
        label: 'Забыть входы на страницах этого сервера…',
        icon: 'eraser',
        onSelect: () =>
          confirmAction({
            title: 'Забыть входы?',
            message: `Termion удалит cookies, входы и сохранённые данные всех страниц сервера «${owner?.title ?? ''}». На страницах с паролем нужно будет войти заново.`,
            confirmLabel: 'Забыть',
            danger: true,
            icon: 'eraser',
            onConfirm: async () => {
              try {
                await forgetWeb(tab.sessionId)
              } catch (err) {
                toast(errorText(err), 'error', 6000)
              }
            }
          })
      }
    ]
    showMenu(x, y, items)
  }

  // ---------- что показать ----------

  const state = owner?.state
  const connecting = state === 'connecting' || state === 'authenticating' || state === 'idle'
  const failure = fail ? explain(fail) : null
  const offlineBanner = !!partition && !connId && !!owner

  let cover: Cover | null = null
  if (!owner) cover = { icon: 'unplug', title: 'Вкладка сервера закрыта — страницу показывать неоткуда.' }
  else if (!partition) {
    if (attachError) cover = { icon: 'warn', title: 'Страница не открылась', text: attachError, actions: [{ label: 'Переподключиться', icon: 'refresh', primary: true, run: () => reconnect(owner.id) }] }
    else if (connecting || connId) cover = { icon: 'refresh', spin: true, title: `Подключаюсь к «${owner.title}»…` }
    else
      cover = {
        icon: 'plug',
        title: `Нет подключения к «${owner.title}».`,
        actions: [{ label: 'Переподключиться', icon: 'refresh', primary: true, run: () => reconnect(owner.id) }]
      }
  } else if (crashed) {
    cover = { icon: 'warn', title: 'Страница перестала работать', actions: [{ label: 'Обновить', icon: 'refresh', primary: true, run: () => go(urlRef.current) }] }
  } else if (failure && fail) {
    const actions: CoverAction[] = [{ label: 'Повторить', icon: 'refresh', primary: !failure.swap, run: () => go(fail.url) }]
    if (failure.swap) actions.unshift({ label: `Открыть по ${failure.swap.startsWith('https') ? 'HTTPS' : 'HTTP'}`, icon: 'arrowLink', primary: true, run: () => go(failure.swap!) })
    actions.push({ label: 'Изменить адрес', icon: 'edit', run: () => runCommand('address') })
    if (fail.problem?.kind === 'refused') actions.push({ label: 'Найти страницы на сервере…', icon: 'search', run: () => openDialog({ type: 'web', sessionId: tab.sessionId }) })
    cover = { icon: 'warn', title: 'Страница не открылась', text: failure.text, actions }
  }

  return (
    <div className={`wv${active ? ' active' : ''}`} data-web={tab.id}>
      <div className="wv-bar">
        <button className="icon-btn" title="Назад (Alt+←)" aria-label="Назад" disabled={!nav.back} onClick={() => runCommand('back')}>
          <Icon name="back" />
        </button>
        <button className="icon-btn" title="Вперёд (Alt+→)" aria-label="Вперёд" disabled={!nav.forward} onClick={() => runCommand('forward')}>
          <Icon name="forward" />
        </button>
        {tab.loading && view ? (
          <button className="icon-btn" title="Остановить" aria-label="Остановить" onClick={() => viewRef.current?.stop()}>
            <Icon name="x" />
          </button>
        ) : (
          <button className="icon-btn" title="Обновить (F5)" aria-label="Обновить" disabled={!view} onClick={() => runCommand('reload')}>
            <Icon name="refresh" />
          </button>
        )}
        <form className="wv-addr" onSubmit={onAddress}>
          <span
            className="wv-via"
            title={`Страница открыта через сервер «${owner?.title ?? ''}»: все её запросы идут через него, 127.0.0.1 и localhost — это сам сервер`}
          >
            <Icon name="server" size={13} />
            <span>{owner?.title ?? '—'}</span>
          </span>
          <input
            ref={addrRef}
            className="mono"
            value={address}
            spellCheck={false}
            aria-label="Адрес страницы на сервере"
            onChange={(e) => setAddress(e.target.value)}
            onFocus={(e) => {
              editingRef.current = true
              e.currentTarget.select()
            }}
            onBlur={() => {
              editingRef.current = false
              setAddress(urlRef.current)
            }}
            onKeyDown={onAddressKey}
          />
        </form>
        {zoom !== 0 && (
          <button className="btn xs wv-zoom" title="Масштаб страницы. Щелчок — обычный размер (Ctrl+0)" onClick={() => runCommand('zoom-reset')}>
            {zoomPercent(zoom)}%
          </button>
        )}
        <button
          className={`icon-btn${linked ? ' on' : ''}`}
          title={linked ? `Сохранена в сессии как «${linked.name}»` : 'Сохранить в сессии — открывать в один щелчок'}
          aria-label={linked ? 'Сохранённая панель' : 'Сохранить в сессии'}
          onClick={save}
        >
          <Icon name={linked ? 'starOn' : 'star'} />
        </button>
        <button className="icon-btn" title="Открыть в браузере компьютера" aria-label="Открыть в браузере" disabled={!connId} onClick={() => void external()}>
          <Icon name="external" />
        </button>
        <button
          className="icon-btn"
          title="Ещё"
          aria-label="Ещё"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            moreMenu(r.right - 240, r.bottom + 4)
          }}
        >
          <Icon name="more" />
        </button>
      </div>
      <div className={`wv-progress${tab.loading && view && !fail ? ' on' : ''}`} />
      {offlineBanner && (
        <div className="wv-offline" role="status">
          <Icon name="unplug" size={14} />
          <span>Нет подключения к «{owner?.title}» — страница не обновляется.</span>
          <button className="btn xs primary" onClick={() => owner && reconnect(owner.id)} disabled={connecting}>
            <Icon name="refresh" />
            {connecting ? 'Подключаюсь…' : 'Переподключиться'}
          </button>
        </div>
      )}
      <div className="wv-body">
        {partition && <webview ref={(el) => setView(el as unknown as WebviewElement | null)} className="wv-page" src={startUrl} partition={partition} />}
        {find && view && <WebFind view={view} onClose={() => setFind(false)} />}
        {cover && (
          <div className="wv-cover">
            <div className="empty-panel wv-empty">
              <Icon name={cover.icon} className={cover.spin ? 'spin' : undefined} />
              <b>{cover.title}</b>
              {cover.text && <p>{cover.text}</p>}
              {fail && <span className="mono wv-fail-url">{webLabel(fail.url)}</span>}
              {cover.actions && (
                <div className="ep-actions">
                  {cover.actions.map((a) => (
                    <button key={a.label} className={`btn sm${a.primary ? ' primary' : ''}`} onClick={a.run}>
                      {a.icon && <Icon name={a.icon} />}
                      {a.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** Поиск по странице: Enter — дальше, Shift+Enter — назад, Esc — закрыть. */
function WebFind({ view, onClose }: { view: WebviewElement; onClose: () => void }) {
  const [text, setText] = useState('')
  const [caseSensitive, setCase] = useState(false)
  const [result, setResult] = useState<{ index: number; count: number } | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
    const onFound = (e: Event) => {
      const r = (e as Event & { result: { activeMatchOrdinal: number; matches: number; finalUpdate: boolean } }).result
      setResult({ index: r.activeMatchOrdinal, count: r.matches })
    }
    view.addEventListener('found-in-page', onFound)
    return () => {
      view.removeEventListener('found-in-page', onFound)
      view.stopFindInPage('keepSelection')
    }
  }, [view])

  useEffect(() => {
    if (!text) {
      view.stopFindInPage('clearSelection')
      setResult(null)
      return
    }
    view.findInPage(text, { matchCase: caseSensitive })
    // Поиск забирает фокус в страницу — возвращаем его в строку поиска.
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [text, caseSensitive, view])

  const step = (back: boolean) => {
    if (!text) return
    view.findInPage(text, { forward: !back, findNext: true, matchCase: caseSensitive })
    requestAnimationFrame(() => inputRef.current?.focus())
  }
  const close = () => {
    view.stopFindInPage('keepSelection')
    onClose()
    view.focus()
  }
  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (e.key === 'Enter' || e.key === 'F3') {
      e.preventDefault()
      step(e.shiftKey)
    }
  }
  const count = !result || !text ? '' : result.count === 0 ? 'нет' : `${result.index} из ${result.count}`
  return (
    <div className="tsearch wv-find" onMouseDown={(e) => e.stopPropagation()}>
      <Icon name="search" />
      <input ref={inputRef} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder="Найти на странице" spellCheck={false} aria-label="Найти на странице" />
      <span className={`ts-count${result?.count === 0 && text ? ' none' : ''}`}>{count}</span>
      <button className={`ts-opt${caseSensitive ? ' on' : ''}`} title="Учитывать регистр" aria-pressed={caseSensitive} onClick={() => setCase(!caseSensitive)}>
        Aa
      </button>
      <button className="ts-btn" title="Предыдущее (Shift+Enter)" onClick={() => step(true)}>
        <Icon name="up" size={14} />
      </button>
      <button className="ts-btn down" title="Следующее (Enter)" onClick={() => step(false)}>
        <Icon name="up" size={14} />
      </button>
      <button className="ts-btn" title="Закрыть (Esc)" onClick={close}>
        <Icon name="x" size={14} />
      </button>
    </div>
  )
}
