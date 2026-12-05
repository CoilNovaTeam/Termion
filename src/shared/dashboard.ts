// Обзор серверов: какие серверы показывать, что предложить добавить и как копить поминутную историю для графиков.
// Чистые функции без Electron — используются главным процессом и окном, покрыты тестами.

import type { MonitorPoint, ServerStats, TreeNode, UsageMap } from './types'
import { sessionIds } from './tree'

const DAY = 24 * 3600_000

/** Подсказки «что добавить на обзор» — по числу подключений за последние 30 дней. */
export const FREQUENT_WINDOW = 30 * DAY
/** Сколько помнить подключений к одной сессии и за какой срок. */
export const USAGE_KEEP = 100
export const USAGE_WINDOW = 90 * DAY

/** Одна точка графика — минута; история — за сутки. */
export const POINT_MS = 60_000
export const HISTORY_MS = DAY
/** Перерыв в данных длиннее этого — на графике разрыв (программа была закрыта, сервер недоступен). */
export const GAP_MS = 3 * POINT_MS

/** Серверы на обзоре: те, что добавил пользователь, если такие сессии ещё есть. */
export function dashboardIds(tree: readonly TreeNode[], servers: readonly string[]): string[] {
  const exists = new Set(sessionIds(tree))
  return servers.filter((id) => exists.has(id))
}

/**
 * Что предложить добавить на обзор: сессии, к которым вы подключались, — сначала частые
 * (больше подключений за 30 дней), при равенстве — недавние. Это только подсказка:
 * пока пользователь сам не добавит сервер, Termion к нему в фоне не подключается.
 */
export function suggestServers(tree: readonly TreeNode[], usage: UsageMap, exclude: readonly string[], now: number, limit: number): string[] {
  const skip = new Set(exclude)
  return sessionIds(tree)
    .filter((id) => !skip.has(id) && (usage[id]?.length ?? 0) > 0)
    .map((id) => {
      const visits = usage[id]
      return { id, last: Math.max(...visits), recent: visits.filter((t) => t > now - FREQUENT_WINDOW).length }
    })
    .sort((a, b) => b.recent - a.recent || b.last - a.last)
    .slice(0, limit)
    .map((r) => r.id)
}

/** Добавить подключение в историю: старше 90 дней и сверх 100 последних — забываются. */
export function addVisit(visits: readonly number[] | undefined, at: number): number[] {
  return [...(visits ?? []).filter((t) => t > at - USAGE_WINDOW), at].slice(-USAGE_KEEP)
}

/** Значения для графика из одного замера. */
export function pointValues(stats: ServerStats): Omit<MonitorPoint, 't' | 'n'> {
  const root = stats.disks.find((d) => d.mount === '/') ?? stats.disks[0]
  const rates = stats.net.filter((n) => n.rxRate !== null || n.txRate !== null)
  const sum = (pick: (n: (typeof rates)[number]) => number | null) =>
    rates.length ? rates.reduce((acc, n) => acc + (pick(n) ?? 0), 0) : null
  return {
    cpu: stats.cpu,
    mem: stats.mem && stats.mem.total > 0 ? ((stats.mem.total - stats.mem.available) / stats.mem.total) * 100 : null,
    disk: root && root.used + root.avail > 0 ? (root.used / (root.used + root.avail)) * 100 : null,
    rx: sum((n) => n.rxRate),
    tx: sum((n) => n.txRate),
    load: stats.load ? stats.load[0] : null
  }
}

const AVERAGED = ['cpu', 'mem', 'rx', 'tx', 'load'] as const

/**
 * Добавить замер в историю: замеры одной минуты усредняются в одну точку (диск — последнее
 * значение). Точки старше суток выбрасываются. Возвращает точку текущей минуты.
 */
export function addSample(series: MonitorPoint[], at: number, values: Omit<MonitorPoint, 't' | 'n'>): MonitorPoint {
  const t = Math.floor(at / POINT_MS) * POINT_MS
  const last = series[series.length - 1]
  let point: MonitorPoint
  if (last && last.t === t) {
    const n = last.n + 1
    point = { ...last, n, disk: values.disk ?? last.disk }
    for (const key of AVERAGED) {
      const v = values[key]
      const old = last[key]
      point[key] = v === null ? old : old === null ? v : old + (v - old) / n
    }
    series[series.length - 1] = point
  } else {
    point = { t, n: 1, ...values }
    if (last && last.t > t) return point // часы перевели назад — не ломаем порядок
    series.push(point)
  }
  const cutoff = at - HISTORY_MS
  let drop = 0
  while (drop < series.length && series[drop].t < cutoff) drop++
  if (drop) series.splice(0, drop)
  return point
}

/** Заменить или добавить точку (окно получает текущую минуту много раз, пока она идёт). */
export function upsertPoint(series: readonly MonitorPoint[], point: MonitorPoint, now: number): MonitorPoint[] {
  const cutoff = now - HISTORY_MS
  const kept = series.filter((p) => p.t >= cutoff && p.t !== point.t)
  kept.push(point)
  if (kept.length > 1 && kept[kept.length - 2].t > point.t) kept.sort((a, b) => a.t - b.t)
  return kept
}

const finiteOrNull = (v: unknown, max: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null

/** Точка из файла истории; повреждённая — null. */
export function checkPoint(raw: unknown): MonitorPoint | null {
  if (!Array.isArray(raw) || raw.length !== 8) return null
  const [t, n, cpu, mem, disk, rx, tx, load] = raw as unknown[]
  if (typeof t !== 'number' || !Number.isFinite(t) || typeof n !== 'number' || !(n >= 1)) return null
  return {
    t,
    n: Math.floor(n),
    cpu: finiteOrNull(cpu, 100),
    mem: finiteOrNull(mem, 100),
    disk: finiteOrNull(disk, 100),
    rx: finiteOrNull(rx, 1e12),
    tx: finiteOrNull(tx, 1e12),
    load: finiteOrNull(load, 1e6)
  }
}

/** Компактная запись точки в файл: массив вместо объекта (история — до 1440 точек на сервер). */
export const packPoint = (p: MonitorPoint): Array<number | null> => [
  p.t,
  p.n,
  round(p.cpu),
  round(p.mem),
  round(p.disk),
  round(p.rx, 0),
  round(p.tx, 0),
  round(p.load, 2)
]

function round(v: number | null, digits = 1): number | null {
  if (v === null) return null
  const k = 10 ** digits
  return Math.round(v * k) / k
}
