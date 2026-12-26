// Диагностика подключения: почему не подключается к серверу и каким путём подключится.
//
// Для каждого пути (как настроено, запасной, через уже открытые серверы и те, что выбрал
// пользователь) — по шагам: имя сервера, порт, ответ SSH и устойчивость (несколько попыток).
// На сам сервер Termion не входит: только ждёт приветствие SSH («SSH-2.0-…»). Поэтому
// диагностика не тратит попытки входа и не попадает под fail2ban. На промежуточные серверы
// входит как обычно (если вкладка с ним открыта — через её подключение).

import { lookup } from 'node:dns/promises'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import type { Client } from 'ssh2'
import type { DiagAdvice, DiagPath, DiagReport, DiagStep, ProxyDef, SessionFallback, SessionNode } from '@shared/types'
import { formatMs } from '@shared/route'
import { isValidId } from '@shared/validate'
import { dialViaProxy, formatAddress, probeProxy, ProxyError } from '../net/proxyClient'
import type { ConnectionManager, Owner } from './manager'

export interface DiagDeps {
  findSession(id: string): SessionNode | null
  findProxy(id: string): ProxyDef | null
  proxyPassword(id: string): string | null
  manager: Pick<ConnectionManager, 'withServer' | 'cancelJob' | 'openServers'>
  /** Сколько попыток на путь (устойчивость) и сколько ждать каждый шаг, мс. */
  attempts?: number
  timeout?: number
}

/** Чем закончилась одна попытка дойти до SSH сервера. */
type Attempt =
  | { ok: true; tcpMs: number; sshMs: number; banner: string }
  | { ok: false; stage: 'tcp' | 'ssh'; why: 'refused' | 'timeout' | 'unreachable' | 'reset' | 'not-ssh' | 'closed' | 'other'; text: string }

const MAX_AUTO_EXTRA = 3

export class Diagnostics {
  private readonly attempts: number
  private readonly timeout: number
  private readonly jobs = new Map<string, { abort: AbortController; hops: string[] }>()

  constructor(private readonly deps: DiagDeps) {
    this.attempts = deps.attempts ?? 3
    this.timeout = deps.timeout ?? 6000
  }

  cancel(jobId: unknown): void {
    if (typeof jobId !== 'string') return
    const job = this.jobs.get(jobId)
    if (!job) return
    job.abort.abort()
    // Вход на промежуточный сервер мог ждать ответа на вопрос — отменяется и он.
    for (const hop of job.hops) this.deps.manager.cancelJob(hop)
  }

  async run(owner: Owner, raw: unknown, progress: (r: DiagReport) => void): Promise<DiagReport> {
    const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
    if (typeof r.jobId !== 'string' || !isValidId(r.jobId)) throw new Error('Некорректная задача.')
    if (!isValidId(r.sessionId)) throw new Error('Некорректная сессия.')
    const session = this.deps.findSession(r.sessionId)
    if (!session) throw new Error('Сессия не найдена — возможно, её удалили.')
    const jobId = r.jobId
    const abort = new AbortController()

    const chosen = Array.isArray(r.via) ? r.via.filter((id): id is string => isValidId(id)).slice(0, 4) : []
    const report: DiagReport = {
      jobId,
      sessionId: session.id,
      target: formatAddress(session.host, session.port),
      done: false,
      paths: this.plan(session, chosen),
      advice: null
    }
    const emit = () => progress(structuredClone(report))
    const hops = report.paths.map((_, i) => `${jobId}:hop${i}`)
    this.jobs.set(jobId, { abort, hops })
    emit()
    try {
      await Promise.all(report.paths.map((path, i) => this.runPath(owner, session, path, hops[i], abort.signal, emit)))
    } finally {
      this.jobs.delete(jobId)
    }
    report.advice = advise(report.paths)
    report.done = true
    emit()
    return report
  }

  /** Какие пути проверять: как настроено, запасной, выбранные серверы и открытые вкладки. */
  private plan(session: SessionNode, chosen: string[]): DiagPath[] {
    const paths: DiagPath[] = []
    const seen = new Set<string>()
    const add = (route: SessionFallback, role: DiagPath['role'], note = '') => {
      const key = route.type === 'direct' ? 'direct' : route.type === 'proxy' ? `proxy:${route.proxyId}` : `jump:${route.sessionId}`
      if (seen.has(key)) return
      seen.add(key)
      paths.push({ id: key, title: this.title(route) + note, role, route, state: 'wait', steps: stepsFor(route, this.name(route)), summary: null })
    }
    add(session.via ?? { type: 'direct' }, 'primary')
    if (session.fallback) add(session.fallback, 'fallback')
    for (const id of chosen) if (id !== session.id && this.deps.findSession(id)) add({ type: 'jump', sessionId: id }, 'extra')
    // Серверы, открытые во вкладках, проверяются сами: вход на них уже выполнен, новых входов нет.
    let auto = 0
    for (const id of this.deps.manager.openServers()) {
      if (auto >= MAX_AUTO_EXTRA || id === session.id) continue
      const before = paths.length
      add({ type: 'jump', sessionId: id }, 'extra', ' (открыт во вкладке)')
      if (paths.length > before) auto++
    }
    return paths
  }

  private name(route: SessionFallback): string {
    if (route.type === 'direct') return ''
    if (route.type === 'proxy') return this.deps.findProxy(route.proxyId)?.name ?? 'удалённый прокси'
    return this.deps.findSession(route.sessionId)?.name ?? 'удалённый сервер'
  }

  private title(route: SessionFallback): string {
    if (route.type === 'direct') return 'Напрямую с этого компьютера'
    return route.type === 'proxy' ? `Через прокси «${this.name(route)}»` : `Через сервер «${this.name(route)}»`
  }

  private async runPath(owner: Owner, session: SessionNode, path: DiagPath, hopJob: string, signal: AbortSignal, emit: () => void): Promise<void> {
    const step = (id: DiagStep['id'], state: DiagStep['state'], text?: string) => {
      const s = path.steps.find((x) => x.id === id)
      if (s) {
        s.state = state
        s.text = text
      }
      emit()
    }
    const skipRest = () => {
      for (const s of path.steps) if (s.state === 'wait' || s.state === 'active') s.state = 'skip'
    }
    const failPath = (summary: string) => {
      skipRest()
      path.state = 'fail'
      path.summary = summary
      emit()
    }
    path.state = 'running'
    emit()
    const { host, port } = session
    const route = path.route

    try {
      if (route.type === 'direct') {
        step('dns', 'active')
        let address = host
        if (net.isIP(host)) step('dns', 'ok', host)
        else {
          try {
            const found = await withTimeout(lookup(host, { all: true }), this.timeout, signal)
            address = found[0].address
            step('dns', 'ok', found.slice(0, 2).map((a) => a.address).join(', '))
          } catch (err) {
            step('dns', 'fail', `Имя «${host}» не найдено`)
            failPath(cancelled(err) ? 'Проверка отменена.' : `Адрес «${host}» не находится — проверьте имя сервера.`)
            return
          }
        }
        await this.attemptLoop(path, step, () => this.directAttempt(address, port, signal), signal)
        return
      }

      if (route.type === 'proxy') {
        const proxy = this.deps.findProxy(route.proxyId)
        if (!proxy) return failPath('Этого прокси больше нет в списке.')
        const password = proxy.username ? this.deps.proxyPassword(proxy.id) : ''
        if (password === null) return failPath(`Нет пароля прокси «${proxy.name}» — введите его в окне «Прокси».`)
        const target = { ...proxy, password }
        step('proxy', 'active')
        try {
          const probe = await probeProxy(target, null, { timeout: this.timeout, signal })
          step('proxy', 'ok', `${formatAddress(proxy.host, proxy.port)}, вход принят, ${formatMs(probe.ms)}`)
        } catch (err) {
          step('proxy', 'fail', (err as Error).message)
          failPath(`Прокси «${proxy.name}» не работает: ${lowerFirst((err as Error).message)}`)
          return
        }
        await this.attemptLoop(path, step, () => this.proxyAttempt(target, host, port, signal), signal)
        return
      }

      const jump = this.deps.findSession(route.sessionId)
      if (!jump) return failPath('Этого сервера больше нет в списке сессий.')
      step('hop', 'active', `${jump.username}@${jump.host}`)
      await this.deps.manager.withServer(
        owner,
        jump.id,
        async (client) => {
          step('hop', 'ok', `${jump.username}@${formatAddress(jump.host, jump.port)}`)
          await this.attemptLoop(path, step, () => this.forwardAttempt(client, host, port, signal), signal)
        },
        { jobId: hopJob }
      )
    } catch (err) {
      if (path.state !== 'running') return
      if (route.type === 'jump' && path.steps.find((s) => s.id === 'hop')?.state === 'active') {
        step('hop', 'fail', (err as Error).message)
        failPath(cancelled(err) ? 'Проверка отменена.' : `Не удалось войти на промежуточный сервер: ${lowerFirst((err as Error).message)}`)
        return
      }
      failPath(cancelled(err) ? 'Проверка отменена.' : (err as Error).message)
    }
  }

  /** Несколько попыток подряд: шаги «порт» и «SSH» — по лучшей, «устойчивость» — сколько прошло. */
  private async attemptLoop(
    path: DiagPath,
    step: (id: DiagStep['id'], state: DiagStep['state'], text?: string) => void,
    attempt: () => Promise<Attempt>,
    signal: AbortSignal
  ): Promise<void> {
    const results: Attempt[] = []
    step('tcp', 'active')
    for (let i = 0; i < this.attempts; i++) {
      if (signal.aborted) break
      step('stable', 'active', `попытка ${i + 1} из ${this.attempts}`)
      const r = await attempt()
      results.push(r)
      const good = results.filter((x): x is Extract<Attempt, { ok: true }> => x.ok)
      if (good.length) {
        const best = good.reduce((a, b) => (b.sshMs < a.sshMs ? b : a))
        step('tcp', 'ok', `соединение за ${formatMs(best.tcpMs)}`)
        step('ssh', 'ok', `${best.banner.replace(/^SSH-2\.0-/, '')}, ${formatMs(best.sshMs)}`)
      } else if (i === 0 && !r.ok) {
        step('tcp', r.stage === 'tcp' ? 'fail' : 'ok', r.stage === 'tcp' ? r.text : undefined)
        step('ssh', r.stage === 'ssh' ? 'fail' : 'skip', r.stage === 'ssh' ? r.text : undefined)
      }
    }
    if (signal.aborted) {
      for (const s of path.steps) if (s.state === 'wait' || s.state === 'active') s.state = 'skip'
      path.state = 'fail'
      path.summary = 'Проверка отменена.'
      return
    }
    const okCount = results.filter((x) => x.ok).length
    const total = results.length
    step('stable', okCount === total ? 'ok' : okCount ? 'warn' : 'fail', okCount === total ? `${total} из ${total} попыток` : `${okCount} из ${total} попыток`)
    const best = results.find((x): x is Extract<Attempt, { ok: true }> => x.ok)
    if (okCount === total && best) {
      path.state = 'ok'
      path.summary = `Сервер отвечает: ${best.banner.replace(/^SSH-2\.0-/, '')}.`
    } else if (okCount && best) {
      path.state = 'flaky'
      path.summary = `Сервер отвечает не всегда: прошло ${okCount} из ${total} попыток — связь теряет соединения.`
    } else {
      const first = results[0] as Extract<Attempt, { ok: false }>
      path.state = 'fail'
      path.summary = failureSummary(first)
    }
  }

  private directAttempt(host: string, port: number, signal: AbortSignal): Promise<Attempt> {
    return new Promise<Attempt>((resolve) => {
      const started = Date.now()
      const sock = net.connect({ host, port })
      let connected = false
      const done = (a: Attempt) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        sock.removeAllListeners('error')
        sock.on('error', () => undefined)
        if (!connected || !a.ok) sock.destroy()
        resolve(a)
      }
      const onAbort = () => done({ ok: false, stage: 'tcp', why: 'other', text: 'Проверка отменена' })
      const timer = setTimeout(() => done({ ok: false, stage: 'tcp', why: 'timeout', text: `нет ответа за ${Math.round(this.timeout / 1000)} с` }), this.timeout)
      signal.addEventListener('abort', onAbort, { once: true })
      sock.once('connect', () => {
        connected = true
        clearTimeout(timer)
        const tcpMs = Date.now() - started
        void readBanner(sock, this.timeout, signal).then((b) => {
          sock.destroy()
          done(b.ok ? { ok: true, tcpMs, sshMs: Date.now() - started, banner: b.banner } : { ok: false, stage: 'ssh', why: b.why, text: b.text })
        })
      })
      sock.once('error', (err: NodeJS.ErrnoException) => {
        if (connected) return
        done({ ok: false, stage: 'tcp', ...socketWhy(err) })
      })
    })
  }

  private async proxyAttempt(proxy: ProxyDef & { password: string }, host: string, port: number, signal: AbortSignal): Promise<Attempt> {
    const started = Date.now()
    let sock: net.Socket
    try {
      sock = await dialViaProxy(proxy, host, port, { timeout: this.timeout, signal })
    } catch (err) {
      const e = err as ProxyError
      const why = e.code === 'timeout' ? 'timeout' : /отклон|refused/i.test(e.message) ? 'refused' : 'other'
      return { ok: false, stage: 'tcp', why, text: e.message }
    }
    const tcpMs = Date.now() - started
    const b = await readBanner(sock, this.timeout, signal)
    sock.destroy()
    return b.ok ? { ok: true, tcpMs, sshMs: Date.now() - started, banner: b.banner } : { ok: false, stage: 'ssh', why: b.why, text: b.text }
  }

  private forwardAttempt(client: Client, host: string, port: number, signal: AbortSignal): Promise<Attempt> {
    return new Promise<Attempt>((resolve) => {
      const started = Date.now()
      let finished = false
      const timer = setTimeout(() => finish({ ok: false, stage: 'tcp', why: 'timeout', text: `нет ответа за ${Math.round(this.timeout / 1000)} с` }), this.timeout)
      const finish = (a: Attempt) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        resolve(a)
      }
      try {
        client.forwardOut('127.0.0.1', 0, host, port, (err, channel) => {
          if (finished) {
            channel?.destroy()
            return
          }
          if (err) {
            const why = /refused/i.test(err.message) ? 'refused' : /unreachable|No route/i.test(err.message) ? 'unreachable' : 'other'
            finish({ ok: false, stage: 'tcp', why, text: why === 'refused' ? 'соединение отклонено' : why === 'unreachable' ? 'адрес недоступен' : err.message })
            return
          }
          clearTimeout(timer)
          const tcpMs = Date.now() - started
          void readBanner(channel, this.timeout, signal).then((b) => {
            channel.destroy()
            finish(b.ok ? { ok: true, tcpMs, sshMs: Date.now() - started, banner: b.banner } : { ok: false, stage: 'ssh', why: b.why, text: b.text })
          })
        })
      } catch (err) {
        finish({ ok: false, stage: 'tcp', why: 'other', text: (err as Error).message })
      }
    })
  }
}

function stepsFor(route: SessionFallback, name: string): DiagStep[] {
  const tail: DiagStep[] = [
    { id: 'tcp', label: route.type === 'direct' ? 'Порт сервера' : route.type === 'proxy' ? 'Сервер через прокси' : `Сервер с «${name}»`, state: 'wait' },
    { id: 'ssh', label: 'Ответ SSH', state: 'wait' },
    { id: 'stable', label: 'Устойчивость', state: 'wait' }
  ]
  if (route.type === 'direct') return [{ id: 'dns', label: 'Имя сервера', state: 'wait' }, ...tail]
  if (route.type === 'proxy') return [{ id: 'proxy', label: `Прокси «${name}»`, state: 'wait' }, ...tail]
  return [{ id: 'hop', label: `Вход на «${name}»`, state: 'wait' }, ...tail]
}

type Banner = { ok: true; banner: string } | { ok: false; why: 'timeout' | 'not-ssh' | 'closed'; text: string }

/** Дождаться приветствия SSH («SSH-2.0-…»). До него сервер может прислать другие строки. */
export function readBanner(stream: Duplex, timeout: number, signal?: AbortSignal): Promise<Banner> {
  return new Promise<Banner>((resolve) => {
    let buf = ''
    let settled = false
    const finish = (b: Banner) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stream.off('data', onData)
      stream.off('close', onClose)
      stream.off('end', onClose)
      stream.off('error', onClose)
      signal?.removeEventListener('abort', onAbort)
      resolve(b)
    }
    const timer = setTimeout(() => finish({ ok: false, why: 'timeout', text: `порт открыт, но SSH не ответил за ${Math.round(timeout / 1000)} с` }), timeout)
    const onAbort = () => finish({ ok: false, why: 'closed', text: 'Проверка отменена' })
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1')
      const lines = buf.split(/\r?\n/)
      for (const line of lines.slice(0, -1)) {
        if (line.startsWith('SSH-')) return finish({ ok: true, banner: line.trim().slice(0, 120) })
      }
      const first = lines[0]
      if ((lines.length > 1 && !/^SSH-/.test(first) && looksLikeOtherProtocol(first)) || buf.length > 4096) {
        finish({ ok: false, why: 'not-ssh', text: `на порту не SSH: «${printable(first).slice(0, 60)}»` })
      }
    }
    const onClose = () => finish({ ok: false, why: 'closed', text: 'сервер закрыл соединение, ничего не ответив' })
    stream.on('data', onData)
    stream.once('close', onClose)
    stream.once('end', onClose)
    stream.once('error', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
    stream.resume()
  })
}

const looksLikeOtherProtocol = (line: string) => /^(HTTP\/|<|\{|220[ -]|\+OK|\* OK)/.test(line) || /[^\x20-\x7e\t]/.test(line)
const printable = (s: string) => s.replace(/[^\x20-\x7e]/g, '·')

function socketWhy(err: NodeJS.ErrnoException): { why: Extract<Attempt, { ok: false }>['why']; text: string } {
  switch (err.code) {
    case 'ECONNREFUSED':
      return { why: 'refused', text: 'соединение отклонено: порт закрыт' }
    case 'ETIMEDOUT':
      return { why: 'timeout', text: 'нет ответа' }
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return { why: 'unreachable', text: 'нет маршрута до сервера' }
    case 'ECONNRESET':
      return { why: 'reset', text: 'соединение сброшено' }
    default:
      return { why: 'other', text: err.message }
  }
}

function failureSummary(a: Extract<Attempt, { ok: false }>): string {
  if (a.stage === 'tcp') {
    if (a.why === 'refused') return 'Сервер на месте, но порт закрыт: SSH не запущен или слушает другой порт.'
    if (a.why === 'timeout') return 'Сервер не отвечает: выключен, неверный адрес или соединение режет сеть по пути.'
    if (a.why === 'unreachable') return 'До сервера нет маршрута: сеть его не видит.'
    return `Не удалось соединиться: ${a.text}.`
  }
  if (a.why === 'not-ssh') return `Соединение есть, но ${a.text} — проверьте порт в настройках сессии.`
  if (a.why === 'timeout') return 'Порт открыт, но SSH молчит: так бывает, когда соединение режут по пути (провайдер, фильтр) или сервер перегружен.'
  return `Соединение есть, но ${a.text}.`
}

/** Что делать — по итогам всех путей. */
export function advise(paths: DiagPath[]): DiagAdvice {
  const primary = paths.find((p) => p.role === 'primary')!
  const fallback = paths.find((p) => p.role === 'fallback')
  const others = paths.filter((p) => p !== primary)
  const stable = others.find((p) => p.state === 'ok')
  const route = (p: DiagPath) => ({ route: p.route, title: p.title.replace(/ \(открыт во вкладке\)$/, '') })

  if (primary.state === 'ok') {
    return {
      tone: 'ok',
      text: 'До сервера всё в порядке: он отвечает каждый раз. Если войти всё же не получается, дело во входе — ключе, пароле или пользователе (их диагностика не проверяет).',
      suggest: null
    }
  }
  if (primary.state === 'flaky') {
    if (fallback?.state === 'ok') return { tone: 'warn', text: 'Связь основным путём неустойчивая, но запасной путь работает — Termion переключится на него сам, если основной подведёт.', suggest: null }
    return {
      tone: 'warn',
      text: stable
        ? `Связь основным путём неустойчивая: часть попыток не проходит. ${stable.title.replace(/ \(открыт во вкладке\)$/, '')} сервер отвечает стабильно — сделайте этот путь запасным.`
        : 'Связь неустойчивая: часть попыток не проходит. Подключиться можно, но соединение может обрываться.',
      suggest: stable ? route(stable) : null
    }
  }
  if (fallback?.state === 'ok') {
    return { tone: 'warn', text: 'Основной путь не работает, но запасной работает — Termion подключится через него сам. Можно сделать его основным.', suggest: route(fallback) }
  }
  if (stable) {
    return { tone: 'warn', text: `${primary.title} сервер не отвечает, а ${lowerFirst(stable.title.replace(/ \(открыт во вкладке\)$/, ''))} — отвечает.`, suggest: route(stable) }
  }
  const flakyOther = others.find((p) => p.state === 'flaky')
  if (flakyOther) {
    return { tone: 'warn', text: `${primary.title} сервер не отвечает; ${lowerFirst(flakyOther.title.replace(/ \(открыт во вкладке\)$/, ''))} — отвечает, но не всегда.`, suggest: route(flakyOther) }
  }
  const hint = others.length ? '' : ' Если есть другой сервер, с которого этот может быть виден, проверьте через него.'
  return { tone: 'err', text: `${primary.summary ?? 'Сервер не отвечает.'}${hint}`, suggest: null }
}

function withTimeout<T>(promise: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    const onAbort = () => reject(new Error('cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        reject(e)
      }
    )
  })
}

const cancelled = (err: unknown) => (err instanceof Error && /cancel|отмен/i.test(err.message)) || (err instanceof ProxyError && err.code === 'cancelled')
const lowerFirst = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1)
