// Уведомления: долгая команда закончилась во вкладке, которая не на экране; сервер с обзора
// перестал отвечать или его диск заполнился. Окно на переднем плане — сообщение внутри окна,
// иначе — уведомление Windows (щелчок по нему открывает нужную вкладку или обзор).

import { pointValues } from '@shared/dashboard'
import { findSession, newId } from '@shared/tree'
import type { MonitorServer } from '@shared/types'
import { api } from '../api'
import { formatDuration } from '../format'
import { activateTab, terminalTab, toast } from './actions'
import { getState, setState, useApp } from './app'
import { showDashboard } from './dashboard'
import { splitShown } from './split'

/** Команда короче — не повод отвлекать. */
export const LONG_COMMAND_MS = 10_000
/** Диск заполнен — предупреждаем от 90 %, снова — только после того, как место освободят (ниже 85 %). */
const DISK_ALERT = 90
const DISK_CLEAR = 85

const actions = new Map<string, () => void>()

function notify(title: string, body: string, label: string, run: () => void, kind: 'info' | 'error' = 'info'): void {
  if (document.hasFocus()) {
    toast(`${title}. ${body}`, kind, 8000, { label, run })
    return
  }
  const id = newId()
  actions.set(id, run)
  if (actions.size > 30) actions.delete(actions.keys().next().value as string)
  api.app.notify({ id, title, body })
}

/** Вкладки, которые сейчас видно (одна или несколько рядом). */
function visibleTabs(): string[] {
  const s = getState()
  return splitShown(s) ?? (s.activeTabId ? [s.activeTabId] : [])
}

/** Команда, запущенная Enter, закончилась (снова видно приглашение оболочки). */
export function onCommandDone(tabId: string, ms: number): void {
  if (ms < LONG_COMMAND_MS || !getState().settings.notify.commands) return
  const tab = terminalTab(tabId)
  if (!tab) return
  const onScreen = visibleTabs().includes(tabId)
  if (onScreen && document.hasFocus()) return
  if (!onScreen) setState((s) => ({ badges: { ...s.badges, [tabId]: true } }))
  notify(`«${tab.title}»: команда завершилась`, `Выполнялась ${formatDuration(ms)}`, 'Перейти', () => activateTab(tabId))
}

/** Отметка «команда завершилась» снимается, когда вкладку открыли. */
export function clearBadge(tabId: string): void {
  if (getState().badges[tabId]) {
    setState((s) => {
      const badges = { ...s.badges }
      delete badges[tabId]
      return { badges }
    })
  }
}

// ---------- серверы с обзора ----------

const wasOnline = new Set<string>()
const diskWarned = new Set<string>()

/** Занятое место на корневом диске, % (как на обзоре). */
function rootDisk(server: MonitorServer): number | null {
  return server.stats ? pointValues(server.stats).disk : null
}

function checkServer(server: MonitorServer): void {
  const s = getState()
  const id = server.sessionId
  if (!s.settings.dashboard.enabled || !s.settings.dashboard.servers.includes(id)) return
  const session = findSession(s.tree, id)
  if (!session) return
  const enabled = s.settings.notify.servers
  if (server.status === 'online') {
    wasOnline.add(id)
    const disk = rootDisk(server)
    if (disk !== null && disk >= DISK_ALERT && !diskWarned.has(id)) {
      diskWarned.add(id)
      if (enabled) notify(`«${session.name}»: диск заполнен на ${Math.round(disk)} %`, 'Освободите место, пока не перестали работать службы', 'Обзор', showDashboard, 'error')
    } else if (disk !== null && disk < DISK_CLEAR) {
      diskWarned.delete(id)
    }
  } else if (server.status === 'offline' && wasOnline.has(id)) {
    wasOnline.delete(id)
    if (enabled) notify(`«${session.name}» не отвечает`, server.message ?? 'Связь с сервером пропала', 'Обзор', showDashboard, 'error')
  }
}

export function startNotifications(): void {
  api.app.onNotifyClick((id) => {
    const run = actions.get(id)
    actions.delete(id)
    run?.()
  })
  useApp.subscribe((s, prev) => {
    if (s.monitor === prev.monitor) return
    for (const [id, server] of Object.entries(s.monitor)) if (server !== prev.monitor[id]) checkServer(server)
  })
}
