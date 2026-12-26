// Прокси в окне: список (без паролей — они хранятся в главном процессе), маршруты сессий,
// адреса для копирования. Создание и удаление на сервере выполняет главный процесс.

import { findSession, updateNode, walk } from '@shared/tree'
import type { ProxyItem, ProxySaveRequest, SessionFallback, SessionNode, SessionRoute, TreeNode } from '@shared/types'
import { sameRoute } from '@shared/validate'
import { api } from '../api'
import { getState, setState } from './app'
import { setTree } from './actions'

export async function loadProxies(): Promise<void> {
  const proxies = await api.proxies.list()
  setState({ proxies })
}

function upsert(item: ProxyItem): void {
  setState((s) => ({
    proxies: s.proxies.some((p) => p.id === item.id) ? s.proxies.map((p) => (p.id === item.id ? item : p)) : [...s.proxies, item]
  }))
}

/** Прокси появился после создания на сервере. */
export function addCreatedProxy(item: ProxyItem): void {
  upsert(item)
}

export async function saveProxy(req: ProxySaveRequest): Promise<ProxyItem> {
  const item = await api.proxies.save(req)
  upsert(item)
  return item
}

/** Сессии, которые подключаются через этот прокси. */
export function proxyUsers(tree: readonly TreeNode[], proxyId: string): SessionNode[] {
  const out: SessionNode[] = []
  walk(tree, (n) => {
    if (n.type === 'session' && n.via?.type === 'proxy' && n.via.proxyId === proxyId) out.push(n)
  })
  return out
}

/** Сессии, которые подключаются через этот сервер. */
export function jumpUsers(tree: readonly TreeNode[], sessionId: string): SessionNode[] {
  const out: SessionNode[] = []
  walk(tree, (n) => {
    if (n.type === 'session' && n.via?.type === 'jump' && n.via.sessionId === sessionId) out.push(n)
  })
  return out
}

/** Поставить маршрут сессиям (null — напрямую). Одной записью дерева. */
export async function setRoutes(sessionIds: readonly string[], via: SessionRoute | null): Promise<void> {
  let next = getState().tree
  for (const id of sessionIds) {
    next = updateNode(next, id, (n) => {
      if (n.type !== 'session') return n
      const updated: SessionNode = { ...n }
      if (via && !(via.type === 'jump' && via.sessionId === n.id)) updated.via = via
      else delete updated.via
      // Запасной путь, совпавший с новым основным, больше не нужен.
      if (sameRoute(updated.fallback, updated.via)) delete updated.fallback
      return updated
    })
  }
  if (next !== getState().tree) await setTree(next)
}

/** Запасной путь сессии (null — убрать). Совпадающий с основным или через саму себя не ставится. */
export async function setFallback(sessionId: string, fallback: SessionFallback | null): Promise<void> {
  const next = updateNode(getState().tree, sessionId, (n) => {
    if (n.type !== 'session') return n
    const updated: SessionNode = { ...n }
    const self = fallback?.type === 'jump' && fallback.sessionId === n.id
    if (!fallback || self || sameRoute(fallback, n.via)) delete updated.fallback
    else updated.fallback = fallback
    return updated
  })
  if (next !== getState().tree) await setTree(next)
}

/** Сделать запасной путь основным, а прежний основной — запасным. */
export async function swapRoutes(sessionId: string): Promise<void> {
  const next = updateNode(getState().tree, sessionId, (n) => {
    if (n.type !== 'session' || !n.fallback) return n
    const updated: SessionNode = { ...n }
    const oldVia: SessionFallback = n.via ?? { type: 'direct' }
    if (n.fallback.type === 'direct') delete updated.via
    else updated.via = n.fallback
    updated.fallback = oldVia
    return updated
  })
  if (next !== getState().tree) await setTree(next)
}

/** Убрать прокси из списка; сессии, которые шли через него, будут подключаться напрямую. */
export async function removeProxy(id: string): Promise<void> {
  await api.proxies.remove(id)
  await forgetProxy(id)
}

/** Прокси уже удалён с сервера и из списка в главном процессе — убрать его и в окне. */
export async function forgetProxy(id: string): Promise<void> {
  setState((s) => ({ proxies: s.proxies.filter((p) => p.id !== id) }))
  const next = detachRoutes(getState().tree, (r) => r.type === 'proxy' && r.proxyId === id)
  if (next !== getState().tree) await setTree(next)
}

/**
 * Убрать из сессий маршруты, которые ведут через удалённое (прокси или сервер): основной путь
 * становится «напрямую», запасной просто пропадает (и если совпал с новым основным — тоже).
 */
export function detachRoutes(tree: TreeNode[], dead: (route: SessionRoute) => boolean): TreeNode[] {
  let next = tree
  walk(tree, (n) => {
    if (n.type !== 'session') return
    const viaDead = !!n.via && dead(n.via)
    const fallbackDead = !!n.fallback && n.fallback.type !== 'direct' && dead(n.fallback)
    if (!viaDead && !fallbackDead) return
    next = updateNode(next, n.id, (m) => {
      if (m.type !== 'session') return m
      const updated: SessionNode = { ...m }
      if (viaDead) delete updated.via
      if (fallbackDead || sameRoute(updated.fallback, updated.via)) delete updated.fallback
      return updated
    })
  })
  return next
}

const hostPart = (host: string) => (host.includes(':') ? `[${host}]` : host)

/** Адрес прокси для браузера и программ: socks5://… или http://…, по желанию с логином и паролем. */
export function proxyUrl(p: Pick<ProxyItem, 'host' | 'port' | 'username'>, scheme: 'socks5' | 'http', password?: string | null): string {
  const auth = password != null && p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(password)}@` : ''
  return `${scheme}://${auth}${hostPart(p.host)}:${p.port}`
}

export const proxyAddress = (p: Pick<ProxyItem, 'host' | 'port'>) => `${hostPart(p.host)}:${p.port}`

/** Ссылка целиком, но со скрытым паролем — чтобы показать, что именно будет скопировано. */
export function proxyUrlMasked(p: Pick<ProxyItem, 'host' | 'port' | 'username'>, scheme: 'socks5' | 'http'): string {
  return p.username ? `${scheme}://${encodeURIComponent(p.username)}:••••••@${proxyAddress(p)}` : proxyUrl(p, scheme)
}

/** Прокси Termion понимает оба вида; у своего — только тот, что указан. */
export const proxySchemes = (p: ProxyItem): Array<'socks5' | 'http'> => (p.managed ? ['socks5', 'http'] : [p.kind])

/** Подпись маршрута сессии: «через прокси «X»», «через «bastion»» или null — напрямую. */
export function routeLabel(session: SessionNode, tree: readonly TreeNode[], proxies: readonly ProxyItem[]): string | null {
  const via = session.via
  if (!via) return null
  if (via.type === 'proxy') {
    const p = proxies.find((x) => x.id === via.proxyId)
    return p ? `через прокси «${p.name}»` : 'через удалённый прокси'
  }
  const hop = findSession(tree, via.sessionId)
  return hop ? `через сервер «${hop.name}»` : 'через удалённый сервер'
}

/** Подпись запасного пути: «запасной путь — напрямую», «запасной путь через сервер «X»» или null. */
export function fallbackLabel(session: SessionNode, tree: readonly TreeNode[], proxies: readonly ProxyItem[]): string | null {
  const fallback = session.fallback
  if (!fallback) return null
  if (fallback.type === 'direct') return 'запасной путь — напрямую'
  return `запасной путь ${routeLabel({ ...session, via: fallback }, tree, proxies)}`
}

// ---------- генераторы для нового прокси ----------

const PW_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function randomInt(max: number): number {
  // Без перекоса: отбрасываем значения из неполного последнего «круга».
  const limit = Math.floor(0x1_0000_0000 / max) * max
  const buf = new Uint32Array(1)
  for (;;) {
    crypto.getRandomValues(buf)
    if (buf[0] < limit) return buf[0] % max
  }
}

/** Пароль из 20 знаков без похожих символов (0/O, 1/l/I): его удобно и диктовать, и вставлять. */
export function generateProxyPassword(length = 20): string {
  let out = ''
  for (let i = 0; i < length; i++) out += PW_ALPHABET[randomInt(PW_ALPHABET.length)]
  return out
}

/** Случайный порт 20000–32767: выше портов обычных служб и ниже временных портов Linux (32768–60999). */
export function randomProxyPort(taken: ReadonlySet<number> = new Set()): number {
  for (;;) {
    const port = 20000 + randomInt(12768)
    if (!taken.has(port)) return port
  }
}
