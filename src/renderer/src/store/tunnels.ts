// Туннели (проброс портов): описания хранятся в сессии, а включаются в подключении вкладки.
// Главный процесс берёт порты и адреса из сохранённой сессии — окно передаёт только id.

import { findSession, newId, updateNode } from '@shared/tree'
import type { SessionNode, Tunnel, TunnelStatus } from '@shared/types'
import { api, errorText } from '../api'
import { getState, isTerminal, setState, useApp, type TerminalTab } from './app'
import { setTree, toast } from './actions'

export function startTunnels(): void {
  api.ssh.onTunnel(({ connId, status }) =>
    setState((s) => ({ tunnels: { ...s.tunnels, [connId]: { ...s.tunnels[connId], [status.id]: status } } }))
  )
  // Подключение закрылось или вкладку закрыли — его туннелей больше нет.
  useApp.subscribe((s, prev) => {
    if (s.tabs === prev.tabs) return
    const live = new Set(s.tabs.filter(isTerminal).map((t) => t.connId))
    const gone = Object.keys(s.tunnels).filter((id) => !live.has(id))
    if (!gone.length) return
    const tunnels = { ...s.tunnels }
    for (const id of gone) delete tunnels[id]
    setState({ tunnels })
  })
}

/** Вкладка, в подключении которой включать туннели сессии: активная, иначе первая подключённая. */
export function tunnelTab(sessionId: string): TerminalTab | null {
  const s = getState()
  const tabs = s.tabs.filter((t): t is TerminalTab => isTerminal(t) && !t.local && t.sessionId === sessionId && t.state === 'connected')
  return tabs.find((t) => t.id === s.activeTabId) ?? tabs[0] ?? null
}

export function tunnelStatus(tab: TerminalTab | null, tunnelId: string): TunnelStatus | null {
  if (!tab?.connId) return null
  return getState().tunnels[tab.connId]?.[tunnelId] ?? null
}

/** Сколько туннелей сессии работает в подключении вкладки. */
export function tunnelsOn(tab: TerminalTab): number {
  const map = tab.connId ? getState().tunnels[tab.connId] : undefined
  return map ? Object.values(map).filter((t) => t.state === 'on').length : 0
}

export async function startTunnel(tab: TerminalTab, tunnelId: string): Promise<void> {
  if (!tab.connId || tab.state !== 'connected') {
    toast('Сначала подключитесь к серверу', 'info')
    return
  }
  try {
    await api.ssh.tunnelStart(tab.connId, tunnelId)
  } catch (err) {
    toast(errorText(err), 'error', 6000)
  }
}

export function stopTunnel(tab: TerminalTab, tunnelId: string): void {
  if (tab.connId) api.ssh.tunnelStop(tab.connId, tunnelId)
}

/** Сохранить список туннелей сессии (сразу в sessions.json — главный процесс читает их оттуда). */
export async function saveTunnels(sessionId: string, tunnels: Tunnel[]): Promise<void> {
  const tree = getState().tree
  if (!findSession(tree, sessionId)) throw new Error('Сессия не найдена.')
  await setTree(
    updateNode(tree, sessionId, (n) => {
      const next = { ...(n as SessionNode) }
      if (tunnels.length) next.tunnels = tunnels
      else delete next.tunnels
      return next
    })
  )
}

export function newTunnel(): Tunnel {
  return { id: newId(), kind: 'local', name: '', listenPort: 0, host: 'localhost', port: 0, auto: false }
}

/** «localhost:5432 → db:5432» — что куда ведёт. */
export function tunnelRoute(t: Tunnel): string {
  if (t.kind === 'socks') return `SOCKS5 на localhost:${t.listenPort}`
  const target = `${t.host.includes(':') ? `[${t.host}]` : t.host}:${t.port}`
  return t.kind === 'local' ? `localhost:${t.listenPort} → ${target}` : `сервер localhost:${t.listenPort} → ${target}`
}
