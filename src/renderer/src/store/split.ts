// Терминалы рядом: 2–4 вкладки-терминала на экране одновременно и ввод сразу во все.
// Раскладка помнит свои вкладки: переключились на другую — она одна на весь экран,
// вернулись к любой из раскладки — снова рядом.

import { nodeMark } from '@shared/marks'
import { activateTab, confirmAction, terminalTab, toast } from './actions'
import { getState, isTerminal, setState, useApp, type AppState } from './app'

export const SPLIT_MAX = 4

/** Раскладка, если на экране сейчас она (активная вкладка — одна из её терминалов). */
export function splitShown(s: Pick<AppState, 'split' | 'activeTabId'>): string[] | null {
  return s.split && s.activeTabId && s.split.ids.includes(s.activeTabId) ? s.split.ids : null
}

/** Положение терминала в раскладке, в процентах окна: 2 — колонки, 3 — три колонки, 4 — сетка 2×2. */
export function splitRect(index: number, count: number): { left: string; top: string; width: string; height: string } {
  if (count === 4) {
    const col = index % 2
    const row = Math.floor(index / 2)
    return { left: `${col * 50}%`, top: `${row * 50}%`, width: '50%', height: '50%' }
  }
  const w = 100 / count
  return { left: `${index * w}%`, top: '0%', width: `${w}%`, height: '100%' }
}

/** Показать вкладку рядом с активным терминалом. */
export function splitWith(tabId: string): void {
  const s = getState()
  const active = s.tabs.find((t) => t.id === s.activeTabId)
  if (!isTerminal(active) || active.id === tabId || !terminalTab(tabId)) return
  const base = splitShown(s) ?? [active.id]
  if (base.includes(tabId)) return
  if (base.length >= SPLIT_MAX) {
    toast(`Рядом помещается до ${SPLIT_MAX} терминалов`, 'info')
    return
  }
  setState({ split: { ids: [...base, tabId], broadcast: s.split && splitShown(s) ? s.split.broadcast : false } })
  activateTab(active.id)
}

/** Убрать вкладку из раскладки (она останется открытой). */
export function unsplit(tabId: string): void {
  const split = getState().split
  if (!split) return
  const ids = split.ids.filter((id) => id !== tabId)
  setState({ split: ids.length >= 2 ? { ...split, ids } : null })
  const active = getState().activeTabId
  if (active) activateTab(active)
}

/** Разъединить: каждый терминал снова на весь экран. */
export function closeSplit(): void {
  setState({ split: null })
  const active = getState().activeTabId
  if (active) activateTab(active)
}

/** Боевые серверы среди вкладок (названия) — для предупреждений. */
export function prodTabs(ids: readonly string[]): string[] {
  const { tree } = getState()
  const out: string[] = []
  for (const id of ids) {
    const tab = terminalTab(id)
    if (tab && !tab.local && nodeMark(tree, tab.sessionId) === 'prod') out.push(tab.title)
  }
  return out
}

/** Ввод во все терминалы раскладки. На боевых серверах — только после подтверждения. */
export function toggleBroadcast(): void {
  const split = getState().split
  if (!split) return
  if (split.broadcast) {
    setState({ split: { ...split, broadcast: false } })
    return
  }
  const prod = prodTabs(split.ids)
  const enable = () => {
    const cur = getState().split
    if (cur) setState({ split: { ...cur, broadcast: true } })
    toast('Ввод идёт во все терминалы рядом', 'info', 2400)
  }
  if (prod.length && getState().settings.safety.confirmProd) {
    confirmAction({
      title: 'Ввод во все терминалы?',
      message: `Среди них ${prod.length > 1 ? 'боевые серверы' : 'боевой сервер'}: ${prod.map((t) => `«${t}»`).join(', ')}. Всё, что вы наберёте, выполнится и там.`,
      confirmLabel: 'Включить',
      danger: true,
      icon: 'warn',
      onConfirm: enable
    })
    return
  }
  enable()
}

/** Куда ещё отправить ввод из вкладки: остальные терминалы раскладки, если включён ввод во все. */
export function broadcastTargets(tabId: string): string[] {
  const s = getState()
  if (!s.split?.broadcast || !s.split.ids.includes(tabId) || !splitShown(s)) return []
  return s.split.ids.filter((id) => id !== tabId)
}

/** Закрытые вкладки уходят из раскладки; меньше двух — раскладки нет. */
export function watchSplit(): void {
  useApp.subscribe((s, prev) => {
    if (s.tabs === prev.tabs || !s.split) return
    const ids = s.split.ids.filter((id) => s.tabs.some((t) => t.id === id && isTerminal(t)))
    if (ids.length === s.split.ids.length) return
    setState({ split: ids.length >= 2 ? { ...s.split, ids } : null })
  })
}
