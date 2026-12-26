// Веб-панели серверов: открыть страницу через сервер, сохранённые в сессии панели,
// команды для вкладки (обновить, назад, найти, масштаб) и события страниц из главного процесса.

import { findSession, newId, updateNode } from '@shared/tree'
import type { SessionNode, TreeNode, WebKeyEvent, WebLink } from '@shared/types'
import { checkWebLink, LIMITS } from '@shared/validate'
import { normalizeWebUrl, webLabel } from '@shared/web'
import { api } from '../api'
import { activateTab, addTab, openSession, reconnect, setTree, terminalTab, toast } from './actions'
import { getState, isTerminal, isWeb, setState, type TerminalTab, type WebTab } from './app'

// ---------- открыть ----------

/** Вкладка-терминал сервера, через которую открыть страницу: подключённая, иначе любая, иначе новая. */
function ownerFor(sessionId: string): string | null {
  const terms = getState().tabs.filter((t): t is TerminalTab => isTerminal(t) && !t.local && t.sessionId === sessionId)
  const active = getState().tabs.find((t) => t.id === getState().activeTabId)
  const pick =
    (isTerminal(active) && active.sessionId === sessionId && active.state === 'connected' ? active : null) ??
    terms.find((t) => t.state === 'connected') ??
    terms.find((t) => t.state === 'connecting' || t.state === 'authenticating' || t.state === 'idle') ??
    terms[0]
  if (pick) {
    if (pick.state === 'failed' || pick.state === 'closed') reconnect(pick.id)
    return pick.id
  }
  return openSession(sessionId)
}

/** Открыть страницу сервера во вкладке. Нет подключения — сначала откроется вкладка сервера. */
export function openWeb(sessionId: string, url: string, opts: { linkId?: string | null; title?: string; ownerId?: string } = {}): string | null {
  const href = normalizeWebUrl(url)
  if (!href) {
    toast('Адрес не похож на адрес страницы', 'error')
    return null
  }
  const ownerId = opts.ownerId && terminalTab(opts.ownerId) ? opts.ownerId : ownerFor(sessionId)
  if (!ownerId) {
    toast('Сессия не найдена — возможно, её удалили', 'error')
    return null
  }
  const id = newId()
  // Новая вкладка — сразу после вкладки сервера (или после последней его веб-панели).
  activateLast(ownerId)
  addTab({
    kind: 'web',
    id,
    ownerId,
    sessionId,
    title: opts.title || webLabel(href),
    start: href,
    url: href,
    linkId: opts.linkId ?? null,
    loading: true
  })
  return id
}

/** Сделать активной последнюю вкладку этого сервера, чтобы новая встала рядом с ней. */
function activateLast(ownerId: string): void {
  const tabs = getState().tabs
  let last = tabs.findIndex((t) => t.id === ownerId)
  tabs.forEach((t, i) => {
    if (t.kind !== 'terminal' && t.ownerId === ownerId) last = i
  })
  if (last >= 0) setState({ activeTabId: tabs[last].id })
}

/** Открыть сохранённую панель сессии. */
export function openWebLink(sessionId: string, link: WebLink): void {
  openWeb(sessionId, link.url, { linkId: link.id, title: link.name })
}

/** Ссылка из страницы «в новом окне» — новой вкладкой того же сервера. */
export function openFromTab(tabId: string, url: string): void {
  const tab = webTab(tabId)
  if (tab) openWeb(tab.sessionId, url, { ownerId: tab.ownerId })
}

export const webTab = (tabId: string | null | undefined): WebTab | undefined => {
  const tab = getState().tabs.find((t) => t.id === tabId)
  return isWeb(tab) ? tab : undefined
}

// ---------- сохранённые в сессии ----------

export function webLinks(tree: TreeNode[], sessionId: string): WebLink[] {
  return findSession(tree, sessionId)?.web ?? []
}

/** Сохранённая панель с тем же адресом (без учёта последней «/»). */
export function linkFor(tree: TreeNode[], sessionId: string, url: string): WebLink | undefined {
  const norm = (u: string) => u.replace(/\/$/, '')
  return webLinks(tree, sessionId).find((l) => norm(l.url) === norm(url))
}

async function saveLinks(sessionId: string, links: WebLink[]): Promise<void> {
  const tree = getState().tree
  if (!findSession(tree, sessionId)) throw new Error('Сессия не найдена.')
  await setTree(
    updateNode(tree, sessionId, (n) => {
      const next = { ...(n as SessionNode) }
      if (links.length) next.web = links
      else delete next.web
      return next
    })
  )
}

/** Сохранить панель (новую или изменённую). Ответ — её id. */
export async function saveWebLink(sessionId: string, editId: string | null, name: string, url: string): Promise<string> {
  const list = webLinks(getState().tree, sessionId)
  const link = checkWebLink({ id: editId ?? newId(), name, url })
  if (typeof link === 'string') throw new Error(link === 'некорректный адрес' ? 'Адрес не похож на адрес страницы.' : 'Название — до 120 знаков.')
  const exists = list.some((l) => l.id === link.id)
  if (!exists && list.length >= LIMITS.webLinks) throw new Error(`У сессии уже ${LIMITS.webLinks} сохранённых панелей — удалите ненужные.`)
  await saveLinks(sessionId, exists ? list.map((l) => (l.id === link.id ? link : l)) : [...list, link])
  // Открытые вкладки с этим адресом теперь «сохранённые».
  setState((s) => ({
    tabs: s.tabs.map((t) => (isWeb(t) && t.sessionId === sessionId && (t.linkId === link.id || (!t.linkId && linkMatches(t.url, link.url))) ? { ...t, linkId: link.id } : t))
  }))
  return link.id
}

const linkMatches = (a: string, b: string) => a.replace(/\/$/, '') === b.replace(/\/$/, '')

export async function removeWebLink(sessionId: string, linkId: string): Promise<void> {
  await saveLinks(
    sessionId,
    webLinks(getState().tree, sessionId).filter((l) => l.id !== linkId)
  )
  setState((s) => ({ tabs: s.tabs.map((t) => (isWeb(t) && t.linkId === linkId ? { ...t, linkId: null } : t)) }))
}

// ---------- команды вкладки ----------

export type WebCommand = 'reload' | 'reload-hard' | 'back' | 'forward' | 'address' | 'find' | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'focus'

const commands = new Map<string, (cmd: WebCommand) => void>()

/** Вкладка регистрирует, как выполнять команды (горячие клавиши, палитра, меню вкладки). */
export function onWebCommand(tabId: string, fn: (cmd: WebCommand) => void): () => void {
  commands.set(tabId, fn)
  return () => {
    if (commands.get(tabId) === fn) commands.delete(tabId)
  }
}

export function webCommand(tabId: string, cmd: WebCommand): void {
  commands.get(tabId)?.(cmd)
}

/** Какая страница (id содержимого) в какой вкладке — для событий из главного процесса. */
const contents = new Map<number, string>()
const elements = new Map<string, HTMLElement>()

export function bindContents(tabId: string, contentsId: number, el: HTMLElement): () => void {
  contents.set(contentsId, tabId)
  elements.set(tabId, el)
  return () => {
    if (contents.get(contentsId) === tabId) contents.delete(contentsId)
    if (elements.get(tabId) === el) elements.delete(tabId)
  }
}

export const tabOfContents = (contentsId: number): string | undefined => contents.get(contentsId)

/** Масштаб изменили колесом мыши на самой странице. */
const zoomWatchers = new Map<string, (level: number) => void>()

export function onWebZoom(tabId: string, fn: (level: number) => void): () => void {
  zoomWatchers.set(tabId, fn)
  return () => {
    if (zoomWatchers.get(tabId) === fn) zoomWatchers.delete(tabId)
  }
}

/** Сочетание, нажатое на странице, — как будто нажато в окне (его поймают горячие клавиши Termion). */
function replayKey(e: WebKeyEvent): void {
  const tabId = contents.get(e.contentsId)
  const el = tabId ? elements.get(tabId) : undefined
  if (!el) return
  el.dispatchEvent(
    new KeyboardEvent('keydown', { code: e.code, key: e.key, ctrlKey: e.ctrl, shiftKey: e.shift, altKey: e.alt, metaKey: e.meta, bubbles: true, cancelable: true })
  )
}

/** Подписки на события страниц: клавиши, новые окна, скачивания, вопросы о пароле. */
export function startWeb(): void {
  api.web.onKey(replayKey)
  api.web.onWindow(({ contentsId, url }) => {
    const tabId = contents.get(contentsId)
    if (tabId) openFromTab(tabId, url)
  })
  api.web.onDownload(({ name, path, state }) => {
    if (state === 'completed') toast(`Скачано: ${name}`, 'success', 6000, { label: 'Показать в папке', run: () => void api.app.showInFolder(path) })
    else if (state === 'interrupted') toast(`Скачивание прервалось: ${name}`, 'error', 6000)
  })
  api.web.onZoom(({ contentsId, level }) => {
    const tabId = contents.get(contentsId)
    if (tabId) zoomWatchers.get(tabId)?.(level)
  })
  api.web.onAuth((req) => setState((s) => ({ webAuth: [...s.webAuth, req] })))
  api.web.onAuthCancel((id) => setState((s) => ({ webAuth: s.webAuth.filter((r) => r.id !== id) })))
}

/** Ответить странице, которая спрашивает логин и пароль. */
export function answerAuth(id: string, credentials: { username: string; password: string } | null): void {
  api.web.authReply(id, credentials)
  setState((s) => ({ webAuth: s.webAuth.filter((r) => r.id !== id) }))
}

/** Перейти к вкладке веб-панели и поставить фокус в страницу. */
export function focusWeb(tabId: string): void {
  webCommand(tabId, 'focus')
}

/** Забыть входы на страницах сервера и обновить его открытые панели. */
export async function forgetWeb(sessionId: string): Promise<void> {
  await api.web.forget(sessionId)
  for (const t of getState().tabs) if (isWeb(t) && t.sessionId === sessionId) webCommand(t.id, 'reload-hard')
  toast('Входы на страницах этого сервера забыты', 'success')
}

/** Дублировать вкладку веб-панели: та же страница рядом. */
export function duplicateWeb(tabId: string): void {
  const tab = webTab(tabId)
  if (!tab) return
  const id = openWeb(tab.sessionId, tab.url, { ownerId: tab.ownerId, linkId: tab.linkId, title: tab.title })
  if (id) activateTab(id)
}
