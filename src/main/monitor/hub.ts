// Сбор сведений для обзора серверов.
//
// Источник сведений о сервере:
//  • если к нему открыта вкладка — её подключение (второе подключение не нужно);
//  • иначе — своё фоновое подключение без терминала. Оно входит только тем, что уже
//    сохранено (ключи, агент, сохранённый пароль), и ничего не спрашивает: незнакомый или
//    изменившийся ключ сервера не принимается, пароль не подбирается. В таких случаях сервер
//    помечается «нужен вход», и повторов нет, пока пользователь не подключится сам
//    или не нажмёт «Повторить», — чтобы не попасть под блокировку (fail2ban).
//
// Опрос: пока обзор на экране — раз в 5 секунд, иначе — раз в минуту (график копится).
// Недоступный сервер пробуем снова через 30 с, 1, 2, 5 минут.

import type { Client } from 'ssh2'
import type { MonitorNeed, MonitorServer, MonitorUpdate, PromptPayload, SessionNode } from '@shared/types'
import { ConnectError } from '../ssh/errors'
import { ProbeError, ServerProbe } from '../ssh/serverStats'
import { SshSession, type SshDeps } from '../ssh/session'
import type { MonitorHistory } from './history'

export interface ProbeSource {
  client: Client
  probe: ServerProbe
}

export interface HubTimings {
  /** Опрос, пока обзор на экране. */
  fast: number
  /** Опрос, когда обзор скрыт (другая вкладка, окно свёрнуто). */
  slow: number
  /** Паузы перед повторным подключением к недоступному серверу. */
  retry: number[]
  /** Сколько фоновых подключений устанавливать одновременно. */
  maxConnecting: number
  /** Через сколько снова пробовать сервер, который не выполняет команды. */
  unsupportedRetry: number
  /** Как часто проверять, кого пора опрашивать. */
  tick: number
}

export const DEFAULT_TIMINGS: HubTimings = {
  fast: 5000,
  slow: 60_000,
  retry: [30_000, 60_000, 120_000, 300_000],
  maxConnecting: 3,
  unsupportedRetry: 10 * 60_000,
  tick: 500
}

export interface HubDeps {
  findSession(id: string): SessionNode | null
  ssh: Omit<SshDeps, 'prompt' | 'events'>
  /** Открытая вкладка с этим сервером, через которую можно брать сведения. */
  tabSource(sessionId: string): ProbeSource | null
  history: MonitorHistory
  emit(update: MonitorUpdate): void
  timings?: Partial<HubTimings>
  now?(): number
}

interface Background {
  ssh: SshSession
  probe: ServerProbe | null
  /** С какими параметрами сессии подключались — если их изменили, переподключаемся. */
  key: string
  need: MonitorNeed | null
  error: string | null
}

interface Target {
  server: MonitorServer
  bg: Background | null
  due: number
  busy: boolean
  failures: number
  /** «Нужен вход» снят вручную (кнопка «Повторить» или вход во вкладке) — можно пробовать. */
  allowLogin: boolean
  /** Когда был последний удачный замер. */
  sampledAt: number
}

/** Замеры чаще не делаем: за доли секунды счётчики ЦП и сети почти не меняются, значения скачут. */
const MIN_SAMPLE_GAP = 2000

const sessionKey = (s: SessionNode) => [s.host, s.port, s.username, s.auth, s.keyPath, JSON.stringify(s.via ?? null)].join('\n')

const NEED_TEXT: Record<MonitorNeed, string> = {
  'hostkey-new': 'Ключ сервера ещё не подтверждён. Подключитесь один раз и подтвердите его.',
  'hostkey-changed': 'Ключ сервера изменился! Подключитесь вручную и проверьте, что это ваш сервер.',
  password: 'Пароль не сохранён. Подключитесь и отметьте «Сохранить пароль».',
  'password-wrong': 'Сохранённый пароль не подошёл. Подключитесь и введите новый.',
  passphrase: 'Нужна фраза-пароль ключа. Подключитесь и сохраните её.',
  'keyboard-interactive': 'Сервер просит дополнительный вход (код, 2FA) — фоновое подключение так не умеет.'
}

function needOf(p: PromptPayload): MonitorNeed {
  if (p.kind === 'password') return p.retry ? 'password-wrong' : 'password'
  return p.kind
}

let seq = 0

export class MonitorHub {
  private readonly t: HubTimings
  private readonly now: () => number
  private readonly targets = new Map<string, Target>()
  private timer: NodeJS.Timeout | null = null
  private fast = false
  private disposed = false

  constructor(private readonly deps: HubDeps) {
    this.t = { ...DEFAULT_TIMINGS, ...deps.timings }
    this.now = deps.now ?? Date.now
  }

  /** Какие серверы на обзоре и виден ли он сейчас (тогда опрос чаще). */
  watch(ids: readonly string[], fast: boolean): void {
    if (this.disposed) return
    const want = new Set(ids)
    for (const [id, target] of this.targets) {
      if (want.has(id)) continue
      this.dropBackground(target)
      this.targets.delete(id)
    }
    for (const id of want) {
      if (!this.targets.has(id)) this.targets.set(id, this.newTarget(id))
    }
    const speedUp = fast && !this.fast
    this.fast = fast
    if (speedUp) {
      const soon = this.now() + 300
      for (const target of this.targets.values()) {
        if (target.server.status !== 'online' && target.server.status !== 'connecting') continue
        target.due = Math.min(target.due, Math.max(soon, target.sampledAt + MIN_SAMPLE_GAP))
      }
    }
    if (this.targets.size && !this.timer) {
      this.timer = setInterval(() => this.tick(), this.t.tick)
      this.timer.unref?.()
    }
    if (!this.targets.size && this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.tick()
  }

  /** Текущее состояние серверов (для окна при открытии обзора). */
  servers(ids: readonly string[]): MonitorServer[] {
    return ids.map((id) => this.targets.get(id)?.server ?? this.newTarget(id).server)
  }

  /** «Повторить»: сразу, без паузы, и в том числе после «нужен вход». */
  retry(sessionId: string): void {
    const target = this.targets.get(sessionId)
    if (!target || target.busy) return
    this.dropBackground(target)
    target.failures = 0
    target.allowLogin = true
    target.due = 0
    this.update(target, { status: 'connecting', message: null, need: null, retryAt: null })
    this.tick()
  }

  /** К серверу подключились во вкладке: сведения пойдут через неё, «нужен вход» снимается. */
  tabConnected(sessionId: string): void {
    const target = this.targets.get(sessionId)
    if (!target) return
    target.allowLogin = true
    target.failures = 0
    if (target.server.status !== 'online') target.due = 0
    this.tick()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const target of this.targets.values()) this.dropBackground(target)
    this.targets.clear()
  }

  // ---------- опрос ----------

  private newTarget(sessionId: string): Target {
    return {
      server: { sessionId, status: 'connecting', message: null, need: null, retryAt: null, via: null, stats: null },
      bg: null,
      due: 0,
      busy: false,
      failures: 0,
      allowLogin: false,
      sampledAt: 0
    }
  }

  private tick(): void {
    if (this.disposed) return
    const now = this.now()
    for (const target of this.targets.values()) {
      if (target.busy || target.due > now) continue
      this.run(target)
    }
  }

  private run(target: Target): void {
    const id = target.server.sessionId
    const session = this.deps.findSession(id)
    if (!session) {
      this.dropBackground(target)
      target.due = Number.POSITIVE_INFINITY
      this.update(target, { status: 'offline', message: 'Сессия удалена.', retryAt: null, via: null })
      return
    }

    const tab = this.deps.tabSource(id)
    if (tab) {
      this.dropBackground(target) // вкладка есть — своё подключение не нужно
      void this.sample(target, tab, 'tab')
      return
    }

    const bg = target.bg
    if (bg && bg.key !== sessionKey(session)) {
      this.dropBackground(target) // адрес или способ входа изменили
    } else if (bg) {
      const client = bg.ssh.readyClient
      if (client) {
        bg.probe ??= new ServerProbe(client)
        void this.sample(target, { client, probe: bg.probe }, 'background')
      }
      return // подключение ещё устанавливается
    }

    if (target.server.status === 'login' && !target.allowLogin) {
      target.due = Number.POSITIVE_INFINITY
      return
    }
    if (this.connecting() >= this.t.maxConnecting) {
      target.due = this.now() + 1000
      return
    }
    this.connect(target, session)
  }

  private async sample(target: Target, source: ProbeSource, via: 'tab' | 'background'): Promise<void> {
    target.busy = true
    try {
      const stats = await source.probe.sample('light')
      if (!this.alive(target)) return
      const point = this.deps.history.add(target.server.sessionId, stats)
      target.failures = 0
      target.allowLogin = false
      target.sampledAt = this.now()
      target.due = this.now() + (this.fast ? this.t.fast : this.t.slow)
      this.update(target, { status: 'online', message: null, need: null, retryAt: null, via, stats }, point)
    } catch (err) {
      if (!this.alive(target)) return
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof ProbeError && err.unsupported) {
        target.due = this.now() + this.t.unsupportedRetry
        this.update(target, { status: 'unsupported', message, need: null, retryAt: target.due, via })
        return
      }
      // Подключение могло умереть молча — фоновое создадим заново.
      if (via === 'background') this.dropBackground(target)
      this.offline(target, message)
    } finally {
      target.busy = false
    }
  }

  private connect(target: Target, session: SessionNode): void {
    const bg: Background = { ssh: null as unknown as SshSession, probe: null, key: sessionKey(session), need: null, error: null }
    const ssh = new SshSession(
      `monitor-${++seq}`,
      session,
      {
        ...this.deps.ssh,
        // Фоновое подключение ничего не спрашивает: всё, что требует человека, — «нужен вход».
        prompt: async (payload) => {
          bg.need ??= needOf(payload)
          throw new ConnectError(NEED_TEXT[bg.need], 'needs-input')
        },
        events: {
          data: () => undefined,
          info: () => undefined,
          notice: (level, text) => {
            if (level === 'error') bg.error = text
          },
          state: (state) => this.onBackgroundState(target, bg, state)
        }
      },
      { cols: 80, rows: 24, shell: false }
    )
    bg.ssh = ssh
    target.bg = bg
    target.due = this.now() + 60_000 // ждём подключения; дальше решат события
    if (target.server.status !== 'online') this.update(target, { status: 'connecting', message: null, need: null, retryAt: null })
    ssh.start()
  }

  private onBackgroundState(target: Target, bg: Background, state: string): void {
    if (target.bg !== bg || !this.alive(target)) return
    if (state === 'connected') {
      target.due = 0
      this.tick()
      return
    }
    if (state !== 'failed' && state !== 'closed') return
    target.bg = null
    if (bg.need) {
      target.allowLogin = false
      target.due = Number.POSITIVE_INFINITY
      this.update(target, { status: 'login', message: NEED_TEXT[bg.need], need: bg.need, retryAt: null, via: null })
      return
    }
    this.offline(target, bg.error ?? (state === 'closed' ? 'Соединение закрыто.' : 'Не удалось подключиться.'))
  }

  private offline(target: Target, message: string): void {
    const pause = this.t.retry[Math.min(target.failures, this.t.retry.length - 1)]
    target.failures++
    target.due = this.now() + pause
    this.update(target, { status: 'offline', message, need: null, retryAt: target.due, via: null })
  }

  private connecting(): number {
    let n = 0
    for (const target of this.targets.values()) if (target.bg && !target.bg.ssh.readyClient) n++
    return n
  }

  private dropBackground(target: Target): void {
    const bg = target.bg
    if (!bg) return
    target.bg = null
    bg.ssh.dispose()
  }

  private alive(target: Target): boolean {
    return !this.disposed && this.targets.get(target.server.sessionId) === target
  }

  private update(target: Target, patch: Partial<MonitorServer>, point: MonitorUpdate['point'] = null): void {
    target.server = { ...target.server, ...patch }
    this.deps.emit({ server: target.server, point })
  }
}
