// Прокси: создание на сервере, проверка с этого компьютера, удаление с сервера.
// Все данные из окна проверяются здесь; пароли прокси хранятся в secrets.json.

import type {
  ProxyChangeResult,
  ProxyCheckResult,
  ProxyCreateProblem,
  ProxyCreateResult,
  ProxyDef,
  ProxyItem,
  ProxyProgress,
  ProxyStepId,
  SessionNode
} from '@shared/types'
import { newId } from '@shared/tree'
import { formatMs } from '@shared/route'
import {
  LIMITS,
  PROXY_KINDS,
  checkProxy,
  isValidId,
  normalizeHost,
  normalizeName,
  normalizePort,
  normalizeProxyUser,
  managedProxyPasswordProblem,
  proxyPasswordProblem
} from '@shared/validate'
import { ProxyError, formatAddress, probeProxy } from '../net/proxyClient'
import type { ConnectionManager, Owner } from '../ssh/manager'
import type { ProxiesStore } from '../store/proxies'
import type { SecretsStore } from '../store/secrets'
import { changeScript, installScript, obtainPrivilege, proxyConfig, proxyUnitName, removeScript, runChange, runInstall, runRemove } from './provision'

export interface ProxyServiceDeps {
  proxies: ProxiesStore
  secrets: SecretsStore
  findSession(id: string): SessionNode | null
  manager: Pick<ConnectionManager, 'withServer' | 'cancelJob'>
  /** Время на проверку прокси с этого компьютера, мс. */
  checkTimeout?: number
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Порт для нового прокси: только непривилегированные, чтобы прокси не мешал системным службам. */
export const PROXY_PORT_MIN = 1024

export function problemText(problem: ProxyCreateProblem, ctx: { user: string; port: number }): string {
  switch (problem) {
    case 'sudo-password':
      return `Нужны права администратора. Введите пароль sudo пользователя «${ctx.user}».`
    case 'sudo-wrong':
      return 'Пароль sudo не подошёл.'
    case 'no-sudo':
      return `У пользователя «${ctx.user}» нет прав администратора (sudo). Войдите на сервер под root или пользователем с sudo.`
    case 'no-python':
      return 'На сервере нет Python 3.6 или новее. Поставьте его (apt install python3 или dnf install python3) и попробуйте снова.'
    case 'no-systemd':
      return 'На сервере нет systemd, а прокси Termion работает как служба systemd.'
    case 'port-busy':
      return `Порт ${ctx.port} на сервере уже занят. Выберите другой.`
    case 'failed':
      return 'Не удалось поставить прокси. Подробности — в журнале ниже.'
  }
}

export class ProxyService {
  private readonly checkTimeout: number

  constructor(private readonly deps: ProxyServiceDeps) {
    this.checkTimeout = deps.checkTimeout ?? 8000
  }

  /** Поставить прокси Termion на сервер сессии и добавить его в список. */
  async create(owner: Owner, raw: unknown, progress: (p: ProxyProgress) => void): Promise<ProxyCreateResult> {
    const r = isRecord(raw) ? raw : {}
    if (typeof r.jobId !== 'string' || !isValidId(r.jobId)) throw new Error('Некорректная задача.')
    const jobId = r.jobId
    if (!isValidId(r.sessionId)) throw new Error('Некорректная сессия.')
    const session = this.deps.findSession(r.sessionId)
    if (!session) throw new Error('Сессия сервера не найдена — возможно, её удалили.')
    const name = normalizeName(r.name)
    if (!name) throw new Error('Введите название прокси.')
    const port = normalizePort(r.port)
    if (!port || port < PROXY_PORT_MIN) throw new Error(`Порт прокси — число от ${PROXY_PORT_MIN} до 65535.`)
    const username = normalizeProxyUser(r.username)
    if (!username) throw new Error('Введите логин прокси (без пробелов и двоеточия).')
    const password = typeof r.password === 'string' ? r.password : ''
    const bad = managedProxyPasswordProblem(password)
    if (bad) throw new Error(bad)
    const sudoPassword = typeof r.sudoPassword === 'string' && r.sudoPassword.length <= LIMITS.passwordLength ? r.sudoPassword : undefined
    if (this.deps.proxies.list.length >= LIMITS.proxies) throw new Error(`Не больше ${LIMITS.proxies} прокси.`)
    if (!this.deps.secrets.canStore) throw new Error('Шифрование Windows недоступно — пароль прокси негде сохранить.')

    const step = (s: ProxyStepId, state: ProxyProgress['state'], text?: string) => progress({ jobId, step: s, state, text })
    const fail = (problem: ProxyCreateProblem, log = ''): ProxyCreateResult => ({
      proxy: null,
      problem,
      message: problemText(problem, { user: session.username, port }),
      log
    })
    const unit = proxyUnitName(port)

    step('connect', 'active', `Подключение к «${session.name}»…`)
    let installed: { firewall: 'ufw' | 'firewalld' | null } | ProxyCreateResult
    try {
      installed = await this.deps.manager.withServer(
        owner,
        session.id,
        async (client) => {
          step('connect', 'done', `${session.username}@${session.host}`)
          step('check', 'active')
          const priv = await obtainPrivilege(client, sudoPassword)
          if (!priv.ok) {
            step('check', 'error')
            return fail(priv.problem)
          }
          const script = installScript({ unit, port, config: proxyConfig(port, username, password) })
          const outcome = await runInstall(client, priv.privilege, script, (s, state, text) => step(s, state, text))
          if (!outcome.ok) return fail(outcome.problem ?? 'failed', outcome.log)
          return { firewall: outcome.firewall }
        },
        { jobId, onNotice: (level, text) => level !== 'error' && step('connect', 'active', text) }
      )
    } catch (err) {
      step('connect', 'error')
      return { proxy: null, problem: 'failed', message: (err as Error).message, log: '' }
    }
    if ('problem' in installed) return installed

    const proxy: ProxyDef = {
      id: newId(),
      name,
      kind: 'socks5',
      host: session.host,
      port,
      username,
      managed: { sessionId: session.id, unit, firewall: installed.firewall, createdAt: Date.now() }
    }
    await this.deps.secrets.setProxyPassword(proxy.id, password)
    await this.deps.proxies.put(proxy)

    // Проверка с этого компьютера: служба работает, но снаружи порт может закрывать брандмауэр хостинга.
    step('verify', 'active')
    try {
      const probe = await probeProxy({ ...proxy, password }, null, { timeout: this.checkTimeout })
      step('verify', 'done', `ответ за ${formatMs(probe.ms)}`)
      return { proxy: this.item(proxy), problem: null, message: null, log: '' }
    } catch (err) {
      step('verify', 'warn')
      const where = formatAddress(proxy.host, port)
      const closed = err instanceof ProxyError && (err.code === 'unreachable' || err.code === 'timeout')
      const via = closed ? this.routeName(session) : null
      const message = via
        ? `Прокси запущен на сервере, но с этого компьютера его не проверить: сам сервер отсюда доступен только через «${via}».`
        : closed
          ? `Прокси запущен на сервере, но с этого компьютера ${where} не открывается. Скорее всего, порт ${port} закрывает брандмауэр хостинга — откройте ${port}/TCP в панели управления сервером.`
          : `Прокси запущен на сервере, но проверка с этого компьютера не прошла: ${(err as Error).message}`
      return { proxy: this.item(proxy), problem: null, message, log: '' }
    }
  }

  /** Удалить прокси Termion с сервера и из списка. */
  async uninstall(owner: Owner, proxyId: unknown, rawSudo: unknown): Promise<{ problem: ProxyCreateProblem | null; message: string | null }> {
    if (!isValidId(proxyId)) throw new Error('Некорректный прокси.')
    const proxy = this.deps.proxies.find(proxyId)
    if (!proxy) throw new Error('Прокси не найден.')
    const managed = proxy.managed
    if (!managed) throw new Error('Этот прокси добавлен вручную — его можно только убрать из списка.')
    const session = this.deps.findSession(managed.sessionId)
    if (!session) throw new Error('Сессии сервера с этим прокси больше нет — прокси можно только убрать из списка.')
    const sudoPassword = typeof rawSudo === 'string' && rawSudo.length <= LIMITS.passwordLength ? rawSudo : undefined
    const result = await this.deps.manager.withServer(owner, session.id, async (client) => {
      const priv = await obtainPrivilege(client, sudoPassword)
      if (!priv.ok) return { problem: priv.problem, message: problemText(priv.problem, { user: session.username, port: proxy.port }) }
      const done = await runRemove(client, priv.privilege, removeScript({ unit: managed.unit, port: proxy.port, firewall: managed.firewall }))
      if (!done.ok) throw new Error('Сервер не подтвердил удаление прокси.')
      return { problem: null, message: null }
    })
    if (result.problem) return result
    await this.deps.proxies.remove(proxy.id)
    await this.deps.secrets.setProxyPassword(proxy.id, null)
    return result
  }

  /**
   * Сменить логин и пароль прокси Termion на сервере. На сервере перезапускается служба —
   * подключения, которые сейчас идут через прокси, обрываются.
   */
  async changeLogin(owner: Owner, raw: unknown): Promise<ProxyChangeResult> {
    const r = isRecord(raw) ? raw : {}
    if (!isValidId(r.id)) throw new Error('Некорректный прокси.')
    const proxy = this.deps.proxies.find(r.id)
    if (!proxy) throw new Error('Прокси не найден.')
    const managed = proxy.managed
    if (!managed) throw new Error('Этот прокси добавлен вручную — логин и пароль меняются в окне прокси.')
    const session = this.deps.findSession(managed.sessionId)
    if (!session) throw new Error('Сессии сервера с этим прокси больше нет — сменить пароль на сервере не получится.')
    const username = normalizeProxyUser(r.username)
    if (!username) throw new Error('Введите логин прокси (без пробелов и двоеточия).')
    const password = typeof r.password === 'string' ? r.password : ''
    const bad = managedProxyPasswordProblem(password)
    if (bad) throw new Error(bad)
    if (!this.deps.secrets.canStore) throw new Error('Шифрование Windows недоступно — пароль прокси негде сохранить.')
    const sudoPassword = typeof r.sudoPassword === 'string' && r.sudoPassword.length <= LIMITS.passwordLength ? r.sudoPassword : undefined

    const result = await this.deps.manager.withServer(owner, session.id, async (client): Promise<ProxyChangeResult> => {
      const priv = await obtainPrivilege(client, sudoPassword)
      if (!priv.ok) return { proxy: null, problem: priv.problem, message: problemText(priv.problem, { user: session.username, port: proxy.port }) }
      const done = await runChange(client, priv.privilege, changeScript({ unit: managed.unit, config: proxyConfig(proxy.port, username, password) }))
      if (done.ok) return { proxy: null, problem: null, message: null }
      const message =
        done.problem === 'missing'
          ? 'На сервере нет этого прокси: похоже, его удалили вручную. Уберите его из списка и создайте заново.'
          : done.problem === 'start'
            ? `Прокси не запустился с новыми настройками — на сервере оставлены прежние логин и пароль.${done.log ? `\n${done.log}` : ''}`
            : done.problem === 'no-sudo'
              ? problemText('no-sudo', { user: session.username, port: proxy.port })
              : 'Сервер не подтвердил смену пароля.'
      return { proxy: null, problem: 'failed', message }
    })
    if (result.problem) return result
    const updated: ProxyDef = { ...proxy, username }
    await this.deps.secrets.setProxyPassword(proxy.id, password)
    await this.deps.proxies.put(updated)
    return { proxy: this.item(updated), problem: null, message: null }
  }

  /** Проверить прокси (сохранённый или черновик из окна) и, если задана сессия, путь до её сервера. */
  async check(rawDraft: unknown, rawSessionId: unknown): Promise<ProxyCheckResult> {
    const d = isRecord(rawDraft) ? rawDraft : {}
    const kind = PROXY_KINDS.find((k) => k === d.kind)
    const host = normalizeHost(d.host)
    const port = normalizePort(d.port)
    const username = normalizeProxyUser(d.username)
    if (!kind || !host || !port || username === null) return { ok: false, text: 'Заполните адрес, порт и логин прокси.', ms: null, code: 'protocol' }
    let password = typeof d.password === 'string' && d.password.length <= LIMITS.proxySecret * 4 ? d.password : null
    if (password === null && isValidId(d.id)) password = this.deps.secrets.getProxyPassword(d.id)
    if (username && password === null) return { ok: false, text: 'Введите пароль прокси.', ms: null, code: 'auth' }
    const session = isValidId(rawSessionId) ? this.deps.findSession(rawSessionId) : null
    try {
      const probe = await probeProxy({ kind, host, port, username, password: password ?? '' }, session ? { host: session.host, port: session.port } : null, {
        timeout: this.checkTimeout
      })
      if (session) {
        const banner = probe.banner?.startsWith('SSH-') ? 'SSH отвечает' : probe.banner ? `ответ «${probe.banner.slice(0, 40)}»` : 'соединение есть'
        return { ok: true, text: `«${session.name}» через прокси: ${banner}, ${formatMs(probe.ms)}`, ms: probe.ms }
      }
      return { ok: true, text: `Прокси работает, вход принят — ${formatMs(probe.ms)}`, ms: probe.ms }
    } catch (err) {
      if (err instanceof ProxyError) return { ok: false, text: err.message, ms: null, code: err.code }
      return { ok: false, text: (err as Error).message, ms: null, code: 'protocol' }
    }
  }

  cancel(jobId: unknown): void {
    this.deps.manager.cancelJob(jobId)
  }

  list(): ProxyItem[] {
    return this.deps.proxies.list.map((p) => this.item(p))
  }

  /** Добавить свой прокси или изменить сохранённый. */
  async save(raw: unknown): Promise<ProxyItem> {
    const d = isRecord(raw) ? raw : {}
    const stored = d.id === null || d.id === undefined ? null : isValidId(d.id) ? this.deps.proxies.find(d.id) : undefined
    if (stored === undefined) throw new Error('Некорректный прокси.')
    if (d.id && !stored) throw new Error('Прокси не найден — возможно, его удалили.')
    if (!stored && this.deps.proxies.list.length >= LIMITS.proxies) throw new Error(`Не больше ${LIMITS.proxies} прокси.`)
    const checked = checkProxy({
      id: stored?.id ?? newId(),
      name: d.name,
      kind: d.kind,
      host: d.host,
      // У прокси на сервере порт — часть имени службы: его меняют, только создав прокси заново.
      port: stored?.managed ? stored.port : d.port,
      // Логин и пароль прокси на сервере меняются только на сервере (changeLogin), не здесь.
      username: stored?.managed ? stored.username : d.username,
      managed: stored?.managed ?? null
    })
    if (typeof checked === 'string') throw new Error(`Прокси: ${checked}.`)
    const password = stored?.managed || d.password === null || d.password === undefined ? null : typeof d.password === 'string' ? d.password : undefined
    if (password === undefined) throw new Error('Некорректный пароль.')
    if (checked.username) {
      if (password !== null) {
        const bad = proxyPasswordProblem(password)
        if (bad) throw new Error(bad)
        if (!this.deps.secrets.canStore) throw new Error('Шифрование Windows недоступно — пароль прокси негде сохранить.')
      } else if (!stored || !this.deps.secrets.hasProxyPassword(stored.id)) {
        throw new Error('Введите пароль прокси.')
      }
    }
    await this.deps.proxies.put(checked)
    if (!checked.username) await this.deps.secrets.setProxyPassword(checked.id, null)
    else if (password !== null) await this.deps.secrets.setProxyPassword(checked.id, password)
    return this.item(checked)
  }

  /** Убрать прокси из списка (с сервера он не удаляется — для этого uninstall). */
  async remove(id: unknown): Promise<void> {
    if (!isValidId(id)) throw new Error('Некорректный прокси.')
    await this.deps.proxies.remove(id)
    await this.deps.secrets.setProxyPassword(id, null)
  }

  /** Пароль прокси — по явной просьбе (показать или скопировать адрес с паролем). */
  reveal(id: unknown): string | null {
    if (!isValidId(id) || !this.deps.proxies.find(id)) throw new Error('Прокси не найден.')
    return this.deps.secrets.getProxyPassword(id)
  }

  /** Через что этот компьютер подключается к серверу (имя прокси или промежуточного сервера), если не напрямую. */
  private routeName(session: SessionNode): string | null {
    const via = session.via
    if (!via) return null
    if (via.type === 'jump') return this.deps.findSession(via.sessionId)?.name ?? null
    return this.deps.proxies.find(via.proxyId)?.name ?? null
  }

  private item(p: ProxyDef): ProxyItem {
    return { ...p, hasPassword: this.deps.secrets.hasProxyPassword(p.id) }
  }
}
