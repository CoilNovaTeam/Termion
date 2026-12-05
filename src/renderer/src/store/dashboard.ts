// Обзор серверов на стартовом экране: какие серверы показывать (только добавленные
// пользователем), передача списка в главный процесс (он подключается и опрашивает), приём
// обновлений, добавление и порядок серверов.

import { dashboardIds, suggestServers, upsertPoint } from '@shared/dashboard'
import { findSession } from '@shared/tree'
import type { DashboardSettings } from '@shared/types'
import { LIMITS } from '@shared/validate'
import { api } from '../api'
import { toast, updateSettings } from './actions'
import { getState, setState, useApp, type AppState } from './app'

const NONE: string[] = []
let cache: { tree: AppState['tree']; settings: DashboardSettings; ids: string[] } | null = null

/** Серверы на обзоре в порядке показа. Пересчитывается только при изменении входных данных. */
export function dashboardServers(s: Pick<AppState, 'tree' | 'settings'>): string[] {
  const d = s.settings.dashboard
  if (!d.enabled) return NONE
  if (cache && cache.tree === s.tree && cache.settings === d) return cache.ids
  cache = { tree: s.tree, settings: d, ids: dashboardIds(s.tree, d.servers) }
  return cache.ids
}

/** Подсказки «что добавить»: сессии, с которыми вы работали чаще и недавно. Ни к чему не подключаются. */
export function dashboardSuggestions(s: Pick<AppState, 'tree' | 'usage' | 'settings'>, limit: number): string[] {
  return suggestServers(s.tree, s.usage, s.settings.dashboard.servers, Date.now(), limit)
}

/** Обзор показывается вместо вкладки: включён, есть сессии и не выбрана ни одна вкладка. */
export function dashboardShown(s: Pick<AppState, 'activeTabId' | 'tree' | 'settings'>): boolean {
  return s.settings.dashboard.enabled && s.activeTabId === null && s.tree.length > 0
}

let sentKey = ''
let known = new Set<string>()

/** Сообщить главному процессу, какие серверы опрашивать и виден ли обзор. */
function sync(): void {
  const s = getState()
  if (!s.ready) return
  const ids = dashboardServers(s)
  const visible = dashboardShown(s) && document.visibilityState === 'visible'
  const key = `${ids.join(',')}|${visible}`
  if (key === sentKey) return
  sentKey = key
  api.monitor.watch(ids, visible)
  const added = ids.filter((id) => !known.has(id))
  known = new Set(ids)
  if (!added.length) return
  void api.monitor.snapshot(added).then(
    (snap) =>
      setState((st) => {
        const monitor = { ...st.monitor }
        for (const server of snap.servers) monitor[server.sessionId] ??= server
        return { monitor, monitorHistory: { ...st.monitorHistory, ...snap.history } }
      }),
    () => undefined
  )
}

let started = false

export function startDashboard(): void {
  if (started) return
  started = true
  api.monitor.onUpdate(({ server, point }) =>
    setState((s) => ({
      monitor: { ...s.monitor, [server.sessionId]: server },
      monitorHistory: point
        ? { ...s.monitorHistory, [server.sessionId]: upsertPoint(s.monitorHistory[server.sessionId] ?? [], point, Date.now()) }
        : s.monitorHistory
    }))
  )
  useApp.subscribe(sync)
  document.addEventListener('visibilitychange', sync)
  sync()
}

/** История подключений изменилась (вошли на сервер во вкладке). */
export function refreshUsage(): void {
  void api.usage.load().then((u) => setState({ usage: u.visits, recentFiles: u.files }), () => undefined)
}

export function showDashboard(): void {
  setState({ activeTabId: null, serverPanel: false })
}

export function setDashboard(patch: Partial<DashboardSettings>): void {
  updateSettings((s) => ({ ...s, dashboard: { ...s.dashboard, ...patch } }))
}

export function isOnDashboard(sessionId: string): boolean {
  return getState().settings.dashboard.servers.includes(sessionId)
}

/** Добавить сервер на обзор. С этого момента Termion собирает о нём сведения (в фоне, если нет вкладки). */
export function addToDashboard(sessionId: string, announce = false): void {
  const { servers } = getState().settings.dashboard
  if (servers.includes(sessionId)) return
  if (servers.length >= LIMITS.dashboardServers) {
    toast(`На обзоре уже ${LIMITS.dashboardServers} серверов — уберите лишние`, 'error')
    return
  }
  setDashboard({ servers: [...servers, sessionId] })
  const name = findSession(getState().tree, sessionId)?.name
  if (announce && name) toast(`«${name}» — на обзоре серверов`, 'success')
}

export function removeFromDashboard(sessionId: string): void {
  const { servers } = getState().settings.dashboard
  setDashboard({ servers: servers.filter((id) => id !== sessionId) })
}

export function toggleDashboard(sessionId: string, announce = false): void {
  if (isOnDashboard(sessionId)) removeFromDashboard(sessionId)
  else addToDashboard(sessionId, announce)
}

/** Сдвинуть карточку на одно место среди видимых (удалённые сессии в списке не мешают). */
export function moveOnDashboard(sessionId: string, step: -1 | 1): void {
  const s = getState()
  const visible = dashboardServers(s)
  const i = visible.indexOf(sessionId)
  const j = i + step
  if (i < 0 || j < 0 || j >= visible.length) return
  const order = [...visible]
  ;[order[i], order[j]] = [order[j], order[i]]
  const hidden = s.settings.dashboard.servers.filter((id) => !visible.includes(id))
  setDashboard({ servers: [...order, ...hidden] })
}

export function retryServer(sessionId: string): void {
  api.monitor.retry(sessionId)
}
