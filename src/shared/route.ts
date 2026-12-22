// Маршрут сессии (через прокси или через другой сервер): проверки, общие для окна и главного процесса.

import type { SessionNode } from './types'
import { LIMITS } from './validate'

/** Почему маршрут сессии нельзя построить (для окна настроек), или null. */
export function routeProblem(session: SessionNode, find: (id: string) => SessionNode | null, hasProxy: (id: string) => boolean): string | null {
  const seen = new Set<string>([session.id])
  let current: SessionNode = session
  for (let hops = 0; current.via; hops++) {
    if (current.via.type === 'proxy') return hasProxy(current.via.proxyId) ? null : `Прокси для «${current.name}» удалён.`
    if (hops >= LIMITS.routeHops) return `Слишком длинная цепочка серверов: не больше ${LIMITS.routeHops}.`
    const next = find(current.via.sessionId)
    if (!next) return `Промежуточный сервер для «${current.name}» удалён.`
    if (seen.has(next.id)) return `Маршрут замкнулся: «${next.name}» подключается через сам себя.`
    seen.add(next.id)
    current = next
  }
  return null
}

/** Время ответа для людей: «< 1 мс» вместо «0 мс» (на этом же компьютере или в той же сети). */
export function formatMs(ms: number): string {
  return ms < 1 ? '< 1 мс' : `${Math.round(ms)} мс`
}
