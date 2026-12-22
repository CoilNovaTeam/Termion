// Маршрут до сервера, к которому не подключиться напрямую.
//
// proxy — TCP-соединение через прокси SOCKS5 или HTTP (см. net/proxyClient);
// jump  — Termion входит на промежуточный сервер (обычной SSH-сессией без оболочки,
//         со всеми вопросами о ключе и пароле) и просит его соединиться с нужным
//         адресом (direct-tcpip, как ssh -J). У промежуточного сервера может быть свой
//         маршрут — цепочка собирается рекурсивно, петли и слишком длинные цепочки
//         отклоняются.
//
// Получившийся поток отдаётся ssh2 вместо обычного сокета: ключ и вход нужного
// сервера проверяются как при прямом подключении.

import type { Duplex } from 'node:stream'
import type { NoticeLevel, PromptPayload, PromptResponse, ProxyDef, SessionNode } from '@shared/types'
import { LIMITS } from '@shared/validate'
import { dialViaProxy, formatAddress } from '../net/proxyClient'
import { ConnectError } from './errors'
import { SshSession, type SshDeps } from './session'

export interface RouteHandle {
  sock: Duplex
  /** Закрыть маршрут: сокет и промежуточные подключения. */
  close(): void
}

export interface RouteContext {
  /** Сессии, через которые уже строится этот маршрут, начиная с нужной, — против петель. */
  chain: readonly string[]
  prompt(payload: PromptPayload): Promise<PromptResponse>
  notice(level: NoticeLevel, text: string): void
  signal: AbortSignal
  /** Зависимости нужной сессии — с ними же входим на промежуточные серверы. */
  deps: SshDeps
}

export type RouteOpener = (session: SessionNode, ctx: RouteContext) => Promise<RouteHandle>

export interface RouterDeps {
  findSession(id: string): SessionNode | null
  findProxy(id: string): ProxyDef | null
  proxyPassword(id: string): string | null
  /** Время на соединение через прокси и на direct-tcpip, мс. */
  timeout?: number
}

const DEFAULT_TIMEOUT = 15_000
let hopSeq = 0

export { routeProblem } from '@shared/route'

export function createRouter(r: RouterDeps): RouteOpener {
  const timeout = r.timeout ?? DEFAULT_TIMEOUT

  return async function openRoute(session, ctx) {
    const via = session.via
    if (!via) throw new ConnectError('Для этой сессии не задан маршрут.', 'route')
    const target = formatAddress(session.host, session.port)

    if (via.type === 'proxy') {
      const proxy = r.findProxy(via.proxyId)
      if (!proxy) throw new ConnectError(`Прокси для «${session.name}» удалён — выберите другой в настройках сессии.`, 'route')
      const password = proxy.username ? r.proxyPassword(proxy.id) : ''
      if (password === null) throw new ConnectError(`Нет пароля прокси «${proxy.name}» — введите его в окне «Прокси».`, 'route')
      ctx.notice('info', `Через прокси «${proxy.name}» (${formatAddress(proxy.host, proxy.port)})…`)
      const sock = await dialViaProxy({ ...proxy, password }, session.host, session.port, { timeout, signal: ctx.signal })
      return { sock, close: () => sock.destroy() }
    }

    if (ctx.chain.includes(via.sessionId)) throw new ConnectError('Маршрут замкнулся: сервер подключается через сам себя.', 'route')
    if (ctx.chain.length > LIMITS.routeHops) throw new ConnectError(`Слишком длинная цепочка серверов: не больше ${LIMITS.routeHops}.`, 'route')
    const jump = r.findSession(via.sessionId)
    if (!jump) throw new ConnectError(`Промежуточный сервер для «${session.name}» удалён — выберите другой в настройках сессии.`, 'route')

    ctx.notice('info', `Через сервер «${jump.name}»…`)
    const hop = await loginHop(jump, ctx)
    try {
      const sock = await forward(hop, jump, session.host, session.port, timeout, ctx.signal)
      // Промежуточное подключение умерло — умирает и канал, а за ним и нужная сессия.
      return {
        sock,
        close: () => {
          sock.destroy()
          hop.dispose()
        }
      }
    } catch (err) {
      hop.dispose()
      throw err instanceof ConnectError ? err : new ConnectError(`Сервер «${jump.name}» не смог соединиться с ${target}: ${(err as Error).message}`, 'route')
    }
  }
}

/** Войти на промежуточный сервер. Его сообщения идут в терминал нужной сессии с пометкой. */
function loginHop(jump: SessionNode, ctx: RouteContext): Promise<SshSession> {
  return new Promise<SshSession>((resolve, reject) => {
    let settled = false
    const done = (err: Error | null) => {
      if (settled) return
      settled = true
      ctx.signal.removeEventListener('abort', onAbort)
      if (err) {
        hop.dispose()
        reject(err)
      } else {
        resolve(hop)
      }
    }
    const onAbort = () => done(new ConnectError('Подключение отменено.', 'cancelled'))
    let lastError = ''
    const hop: SshSession = new SshSession(
      `hop-${++hopSeq}`,
      jump,
      {
        ...ctx.deps,
        prompt: ctx.prompt,
        events: {
          data: () => undefined,
          info: () => undefined,
          notice: (level, text) => {
            if (level === 'error') lastError = text
            ctx.notice(level, `${jump.name}: ${text}`)
          },
          state: (state) => {
            if (state === 'connected') done(null)
            else if (state === 'failed' || state === 'closed') {
              done(new ConnectError(`Не удалось войти на промежуточный сервер «${jump.name}»${lastError ? `: ${lowerFirst(lastError)}` : '.'}`, 'route'))
            }
          }
        }
      },
      { cols: 80, rows: 24, shell: false, chain: [...ctx.chain, jump.id] }
    )
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    hop.start()
  })
}

function forward(hop: SshSession, jump: SessionNode, host: string, port: number, timeout: number, signal: AbortSignal): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    const client = hop.readyClient
    if (!client) return reject(new ConnectError(`Подключение к «${jump.name}» закрылось.`, 'route'))
    let finished = false
    const stop = (err: Error) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(err)
    }
    const timer = setTimeout(
      () => stop(new ConnectError(`Сервер «${jump.name}» не смог соединиться с ${formatAddress(host, port)} за ${Math.round(timeout / 1000)} с.`, 'route')),
      timeout
    )
    const onAbort = () => stop(new ConnectError('Подключение отменено.', 'cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    client.forwardOut('127.0.0.1', 0, host, port, (err, channel) => {
      if (finished) {
        // Опоздавший ответ после отмены или таймаута: канал никому не нужен.
        channel?.destroy()
        return
      }
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (err) {
        const why = /refused|Connection refused/i.test(err.message) ? 'соединение отклонено' : /unreachable|No route/i.test(err.message) ? 'адрес недоступен' : err.message
        reject(new ConnectError(`Сервер «${jump.name}» не смог соединиться с ${formatAddress(host, port)}: ${why}.`, 'route'))
        return
      }
      resolve(channel)
    })
  })
}

const lowerFirst = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1)
