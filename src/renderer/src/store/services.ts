// Вкладка «Службы»: службы systemd и контейнеры Docker сервера вкладки-терминала.
// Сами данные живут в компоненте вкладки; здесь — открытие вкладки, подписи и порядок.

import { newId } from '@shared/tree'
import type { DockerContainer, ServiceAction, ServiceUnit } from '@shared/types'
import { activateTab, addTab, terminalTab } from './actions'
import { getState, isServices } from './app'

/** Открыть службы сервера этой вкладки (или перейти к уже открытым). */
export function openServices(ownerId: string): void {
  const owner = terminalTab(ownerId)
  if (!owner || owner.local) return
  const existing = getState().tabs.find((t) => isServices(t) && t.ownerId === ownerId)
  if (existing) {
    activateTab(existing.id)
    return
  }
  addTab({ kind: 'services', id: newId(), ownerId, title: `Службы · ${owner.title}` })
}

/** Ctrl+Shift+R во вкладке служб — обновить список. */
const refreshers = new Map<string, () => void>()

export function onServicesRefresh(tabId: string, fn: () => void): () => void {
  refreshers.set(tabId, fn)
  return () => {
    if (refreshers.get(tabId) === fn) refreshers.delete(tabId)
  }
}

export function refreshServices(tabId: string): void {
  refreshers.get(tabId)?.()
}

// ---------- подписи ----------

export type Tone = 'ok' | 'warn' | 'err' | 'off' | 'busy'

export function unitState(u: ServiceUnit): { text: string; tone: Tone } {
  if (u.enabled === 'masked' || u.load === 'masked') return { text: 'заблокирована', tone: 'off' }
  switch (u.active) {
    case 'active':
      return u.sub === 'exited' ? { text: 'выполнена', tone: 'ok' } : u.sub === 'running' ? { text: 'работает', tone: 'ok' } : { text: u.sub || 'работает', tone: 'ok' }
    case 'failed':
      return { text: 'ошибка', tone: 'err' }
    case 'activating':
      return { text: 'запускается', tone: 'busy' }
    case 'deactivating':
      return { text: 'останавливается', tone: 'busy' }
    case 'reloading':
      return { text: 'перечитывает настройки', tone: 'busy' }
    case 'inactive':
      return { text: 'остановлена', tone: 'off' }
    default:
      return { text: u.sub || 'неизвестно', tone: 'off' }
  }
}

export const isUnitUp = (u: ServiceUnit) => u.active === 'active' || u.active === 'activating' || u.active === 'reloading'

const ENABLED: Record<string, string> = {
  enabled: 'автозапуск',
  'enabled-runtime': 'автозапуск до перезагрузки',
  disabled: 'вручную',
  static: 'по зависимости',
  masked: 'заблокирована',
  'masked-runtime': 'заблокирована',
  indirect: 'косвенно',
  generated: 'создана системой',
  alias: 'псевдоним',
  transient: 'временная'
}

export function enabledText(state: string | null): string {
  return state ? (ENABLED[state] ?? state) : ''
}

/** Код выхода из «Exited (1) 2 days ago». */
export const exitCode = (status: string): number | null => {
  const m = /^Exited \((-?\d+)\)/i.exec(status)
  return m ? Number(m[1]) : null
}

export function containerStateText(c: DockerContainer): { text: string; tone: Tone } {
  switch (c.state) {
    case 'running':
      if (c.health === 'unhealthy') return { text: 'работает, проверка не проходит', tone: 'warn' }
      if (c.health === 'starting') return { text: 'запускается', tone: 'busy' }
      return { text: c.health === 'healthy' ? 'работает, здоров' : 'работает', tone: 'ok' }
    case 'exited': {
      const code = exitCode(c.status)
      return code && code !== 0 && code !== 137 && code !== 143 ? { text: `упал, код ${code}`, tone: 'err' } : { text: 'остановлен', tone: 'off' }
    }
    case 'paused':
      return { text: 'на паузе', tone: 'warn' }
    case 'restarting':
      return { text: 'перезапускается', tone: 'err' }
    case 'created':
      return { text: 'создан, не запускался', tone: 'off' }
    case 'dead':
      return { text: 'сломан', tone: 'err' }
    case 'removing':
      return { text: 'удаляется', tone: 'busy' }
    default:
      return { text: c.status || 'неизвестно', tone: 'off' }
  }
}

export const isContainerUp = (c: DockerContainer) => c.state === 'running' || c.state === 'restarting' || c.state === 'paused'

/** Сначала то, что требует внимания, потом работающее, потом остальное; внутри — по имени. */
const RANK: Record<Tone, number> = { err: 0, warn: 1, busy: 2, ok: 3, off: 4 }

export function sortUnits(list: ServiceUnit[]): ServiceUnit[] {
  return [...list].sort((a, b) => RANK[unitState(a).tone] - RANK[unitState(b).tone] || a.name.localeCompare(b.name))
}

export function sortContainers(list: DockerContainer[]): DockerContainer[] {
  return [...list].sort((a, b) => RANK[containerStateText(a).tone] - RANK[containerStateText(b).tone] || a.name.localeCompare(b.name))
}

export type ServiceFilter = 'all' | 'up' | 'down' | 'problem'

export function matchFilter(tone: Tone, up: boolean, filter: ServiceFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'problem') return tone === 'err' || tone === 'warn'
  if (filter === 'up') return up
  return !up
}

const DONE: Record<ServiceAction, [string, string]> = {
  start: ['запущена', 'запущен'],
  stop: ['остановлена', 'остановлен'],
  restart: ['перезапущена', 'перезапущен'],
  enable: ['будет запускаться сама', ''],
  disable: ['больше не запускается сама', '']
}

export function actionDone(kind: 'systemd' | 'docker', name: string, action: ServiceAction): string {
  return kind === 'systemd' ? `Служба «${name}» ${DONE[action][0]}` : `Контейнер «${name}» ${DONE[action][1]}`
}

export const ACTION_LABEL: Record<ServiceAction, string> = {
  start: 'Запустить',
  stop: 'Остановить',
  restart: 'Перезапустить',
  enable: 'Включить автозапуск',
  disable: 'Выключить автозапуск'
}

/** Служба SSH: остановишь — не войдёшь. */
export const isSshUnit = (name: string) => /^(ssh|sshd|openssh-server|openssh)\.service$/.test(name)
