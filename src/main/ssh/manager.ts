// Менеджер подключений: создаёт SSH-сессии по запросу окна, пересылает события
// и вопросы пользователю, принимает ответы, даёт доступ к файлам (SFTP) и передачам.
// Все данные из окна проверяются.

import type { Client } from 'ssh2'
import { IPC } from '@shared/ipc'
import type { NoticeLevel, PromptPayload, PromptResponse, ServerStats, SessionNode, StatsMode, TunnelStatus } from '@shared/types'
import { newId } from '@shared/tree'
import { LIMITS, isValidId } from '@shared/validate'
import { LocalTerminal } from '../local/localTerminal'
import type { ShellSpec } from '../local/shells'
import { RemoteFs, RemoteFsError } from './remoteFs'
import { ServerProbe } from './serverStats'
import { ServerServices } from './services'
import { SshSession, type SshDeps } from './session'
import { TransferManager } from './transfers'
import { TunnelSet } from './tunnels'

/** Получатель событий — окно (WebContents). Интерфейс упрощён для тестов. */
export interface Owner {
  readonly id: number
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
}

export interface ManagerDeps extends Omit<SshDeps, 'prompt' | 'events'> {
  findSession(id: string): SessionNode | null
  /** Вкладка вошла на сервер (для истории подключений и обзора серверов). */
  onConnected?(sessionId: string): void
}

/** То, что умеет и SSH-сессия, и терминал компьютера. */
interface Terminal {
  readonly isActive: boolean
  start(): void
  write(data: string | Buffer): void
  resize(cols: number, rows: number): void
  ack(bytes: number): void
  dispose(): void
}

interface Connection {
  term: Terminal
  /** Сессия SSH-подключения; null — терминал компьютера. */
  sessionId: string | null
  /** null — терминал компьютера (файлов сервера и сведений о сервере у него нет). */
  ssh: SshSession | null
  owner: Owner
  fs: RemoteFs | null
  transfers: TransferManager | null
  probe: ServerProbe | null
  /** Службы и Docker сервера (появляются при первом обращении). */
  services?: ServerServices
  /** Туннели подключения (появляются после входа). */
  tunnels: TunnelSet | null
}

interface PendingPrompt {
  connId: string
  owner: Owner
  kind: PromptPayload['kind']
  resolve(response: PromptResponse): void
  reject(err: Error): void
}

const MAX_WRITE = 4 * 1024 * 1024
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

const clampSize = (n: unknown, min: number, max: number, fallback: number): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback

export class ConnectionManager {
  private readonly conns = new Map<string, Connection>()
  private readonly prompts = new Map<string, PendingPrompt>()
  /** Служебные подключения по id задачи (чтобы окно могло отменить ожидание входа). */
  private readonly jobs = new Map<string, string>()

  constructor(private readonly deps: ManagerDeps) {}

  connect(owner: Owner, connId: unknown, sessionId: unknown, cols: unknown, rows: unknown): void {
    if (!isValidId(connId) || this.conns.has(connId)) throw new Error('Некорректный идентификатор подключения.')
    if (!isValidId(sessionId)) throw new Error('Некорректный идентификатор сессии.')
    const session = this.deps.findSession(sessionId)
    if (!session) throw new Error('Сессия не найдена — возможно, её удалили.')

    const send = (channel: string, payload: unknown) => {
      if (!owner.isDestroyed()) owner.send(channel, payload)
    }
    const { findSession: _ignored, onConnected, ...sshDeps } = this.deps
    const conn: Connection = { term: null as unknown as Terminal, sessionId, ssh: null, owner, fs: null, transfers: null, probe: null, tunnels: null }
    const ssh = new SshSession(
      connId,
      session,
      {
        ...sshDeps,
        prompt: (payload) => this.ask(owner, connId, payload),
        events: {
          data: (chunk) => send(IPC.evSshData, { connId, data: chunk }),
          state: (state) => {
            if (state === 'connected') this.attachFiles(connId, conn, send)
            send(IPC.evSshState, { connId, state })
            if (state === 'connected') {
              onConnected?.(sessionId)
              this.attachTunnels(connId, conn, send)
            }
            if (state === 'closed' || state === 'failed') this.release(connId)
          },
          notice: (level, text) => send(IPC.evSshNotice, { connId, level, text }),
          info: (info) => send(IPC.evSshInfo, { connId, info })
        }
      },
      { cols: clampSize(cols, 2, 2000, 80), rows: clampSize(rows, 1, 1000, 24) }
    )
    conn.ssh = ssh
    conn.term = ssh
    this.conns.set(connId, conn)
    ssh.start()
  }

  /** Терминал компьютера: события те же, что у SSH, поэтому окну всё равно, что внутри. */
  openLocal(owner: Owner, connId: unknown, shell: ShellSpec, cols: unknown, rows: unknown): void {
    if (!isValidId(connId) || this.conns.has(connId)) throw new Error('Некорректный идентификатор подключения.')
    const send = (channel: string, payload: unknown) => {
      if (!owner.isDestroyed()) owner.send(channel, payload)
    }
    const term = new LocalTerminal(
      shell,
      {
        data: (chunk) => send(IPC.evSshData, { connId, data: chunk }),
        state: (state) => {
          send(IPC.evSshState, { connId, state })
          if (state === 'closed' || state === 'failed') this.release(connId)
        },
        notice: (level, text) => send(IPC.evSshNotice, { connId, level, text })
      },
      { cols: clampSize(cols, 2, 2000, 80), rows: clampSize(rows, 1, 1000, 24) }
    )
    this.conns.set(connId, { term, sessionId: null, ssh: null, owner, fs: null, transfers: null, probe: null, tunnels: null })
    term.start()
  }

  write(ownerId: number, connId: unknown, data: unknown, binary: unknown): void {
    const conn = this.get(ownerId, connId)
    if (!conn || typeof data !== 'string' || !data.length || data.length > MAX_WRITE) return
    conn.term.write(binary === true ? Buffer.from(data, 'latin1') : data)
  }

  resize(ownerId: number, connId: unknown, cols: unknown, rows: unknown): void {
    const conn = this.get(ownerId, connId)
    if (!conn) return
    conn.term.resize(clampSize(cols, 2, 2000, 80), clampSize(rows, 1, 1000, 24))
  }

  ack(ownerId: number, connId: unknown, bytes: unknown): void {
    const conn = this.get(ownerId, connId)
    if (!conn || typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return
    conn.term.ack(bytes)
  }

  disconnect(ownerId: number, connId: unknown): void {
    const conn = this.get(ownerId, connId)
    if (!conn) return
    conn.term.dispose()
    this.release(connId as string)
  }

  /** Закрыть все подключения окна (окно перезагрузилось или закрывается). */
  disposeOwner(ownerId: number): void {
    for (const [connId, conn] of this.conns) {
      if (conn.owner.id !== ownerId) continue
      conn.term.dispose()
      this.release(connId)
    }
  }

  disposeAll(): void {
    for (const [connId, conn] of this.conns) {
      conn.term.dispose()
      this.release(connId)
    }
  }

  /** Сколько открыто SSH-подключений и терминалов компьютера (для вопроса при выходе). */
  activeCount(): { connections: number; locals: number } {
    let connections = 0
    let locals = 0
    for (const conn of this.conns.values()) {
      if (!conn.term.isActive) continue
      if (conn.ssh) connections++
      else locals++
    }
    return { connections, locals }
  }

  /** Файлы сервера для подключения (только для своего окна и только после входа). */
  remoteFs(ownerId: number, connId: unknown): RemoteFs {
    const conn = this.get(ownerId, connId)
    if (!conn?.fs) throw new RemoteFsError('Нет подключения к серверу.', 'failed')
    return conn.fs
  }

  transfers(ownerId: number, connId: unknown): TransferManager {
    const conn = this.get(ownerId, connId)
    if (!conn?.transfers) throw new RemoteFsError('Нет подключения к серверу.', 'failed')
    return conn.transfers
  }

  /** Сведения о сервере (отдельный канал того же подключения, только чтение). */
  stats(ownerId: number, connId: unknown, mode: StatsMode): Promise<ServerStats> {
    const conn = this.get(ownerId, connId)
    const client = conn?.ssh?.readyClient
    if (!conn || !client) return Promise.reject(new Error('Нет подключения к серверу.'))
    conn.probe ??= new ServerProbe(client)
    return conn.probe.sample(mode)
  }

  /** Службы и Docker сервера вкладки (тем же подключением, отдельными каналами). */
  services(ownerId: number, connId: unknown): ServerServices {
    const conn = this.get(ownerId, connId)
    const client = conn?.ssh?.readyClient
    if (!conn || !client) throw new Error('Нет подключения к серверу.')
    conn.services ??= new ServerServices(client)
    return conn.services
  }

  /** Открытая вкладка с этим сервером — через её подключение обзор берёт сведения без второго входа. */
  tabSource(sessionId: string): { client: Client; probe: ServerProbe } | null {
    for (const conn of this.conns.values()) {
      const client = conn.sessionId === sessionId ? conn.ssh?.readyClient : null
      if (!client) continue
      conn.probe ??= new ServerProbe(client)
      return { client, probe: conn.probe }
    }
    return null
  }

  /** Сервер вкладки-терминала этого окна — только если подключение готово. */
  sessionOf(ownerId: number, connId: unknown): string | null {
    const conn = this.get(ownerId, connId)
    return conn?.sessionId && conn.ssh?.readyClient ? conn.sessionId : null
  }

  /** Готовое подключение любой вкладки этого сервера (для веб-панелей: вкладок может быть несколько). */
  readyClient(sessionId: string): Client | null {
    for (const conn of this.conns.values()) {
      const client = conn.sessionId === sessionId ? conn.ssh?.readyClient : null
      if (client) return client
    }
    return null
  }

  /** Серверы, к которым сейчас есть готовое подключение вкладки (id сессий, без повторов). */
  openServers(): string[] {
    const out = new Set<string>()
    for (const conn of this.conns.values()) if (conn.sessionId && conn.ssh?.readyClient) out.add(conn.sessionId)
    return [...out]
  }

  /**
   * Служебная работа на сервере (поставить или удалить прокси). Через подключение открытой
   * вкладки этого сервера, а если её нет — через своё подключение без терминала: вопросы
   * о ключе и пароле приходят в окно как обычно. Сообщения о ходе входа — в onNotice.
   */
  async withServer<T>(
    owner: Owner,
    sessionId: string,
    job: (client: Client) => Promise<T>,
    opts: { jobId?: string; onNotice?: (level: NoticeLevel, text: string) => void } = {}
  ): Promise<T> {
    const tab = this.tabSource(sessionId)
    if (tab) return job(tab.client)
    const session = this.deps.findSession(sessionId)
    if (!session) throw new Error('Сессия сервера не найдена — возможно, её удалили.')
    const connId = `work-${newId()}`
    const { findSession: _ignored, onConnected: _alsoIgnored, ...sshDeps } = this.deps
    let lastError = ''
    let cancel: (err: Error) => void = () => undefined
    const ready = new Promise<Client>((resolve, reject) => {
      cancel = reject
      const ssh = new SshSession(
        connId,
        session,
        {
          ...sshDeps,
          prompt: (payload) => this.ask(owner, connId, payload),
          events: {
            data: () => undefined,
            info: () => undefined,
            notice: (level, text) => {
              if (level === 'error') lastError = text
              opts.onNotice?.(level, text)
            },
            state: (state) => {
              if (state === 'connected' && ssh.readyClient) resolve(ssh.readyClient)
              else if (state === 'failed' || state === 'closed') reject(new Error(lastError || 'Не удалось подключиться к серверу.'))
            }
          }
        },
        { cols: 80, rows: 24, shell: false }
      )
      // Закрыли окно или отменили задачу — ожидание входа тоже заканчивается.
      const term: Terminal = {
        get isActive() {
          return ssh.isActive
        },
        start: () => ssh.start(),
        write: () => undefined,
        resize: () => undefined,
        ack: () => undefined,
        dispose: () => {
          ssh.dispose()
          reject(new Error('Отменено.'))
        }
      }
      this.conns.set(connId, { term, sessionId: null, ssh, owner, fs: null, transfers: null, probe: null, tunnels: null })
      if (opts.jobId) this.jobs.set(opts.jobId, connId)
      term.start()
    })
    try {
      return await job(await ready)
    } finally {
      cancel(new Error('Отменено.'))
      this.conns.get(connId)?.term.dispose()
      this.release(connId)
      if (opts.jobId) this.jobs.delete(opts.jobId)
    }
  }

  /** Отменить служебную задачу, пока идёт вход на сервер. */
  cancelJob(jobId: unknown): void {
    if (typeof jobId !== 'string') return
    const connId = this.jobs.get(jobId)
    const conn = connId ? this.conns.get(connId) : undefined
    if (!conn || !connId) return
    conn.term.dispose()
    this.release(connId)
  }

  /** Включить туннель сессии. Описание берётся из сохранённой сессии, а не из окна. */
  async tunnelStart(ownerId: number, connId: unknown, tunnelId: unknown): Promise<void> {
    const conn = this.get(ownerId, connId)
    if (!conn) throw new Error('Нет подключения к серверу.')
    if (!conn.ssh) throw new Error('У терминала компьютера нет туннелей.')
    if (!isValidId(tunnelId)) throw new Error('Некорректный туннель.')
    if (!conn.tunnels || !conn.ssh.readyClient) throw new Error('Нет подключения к серверу.')
    const session = conn.sessionId ? this.deps.findSession(conn.sessionId) : null
    const tunnel = session?.tunnels?.find((t) => t.id === tunnelId)
    if (!tunnel) throw new Error('Туннель не найден — возможно, его удалили из настроек сессии.')
    await conn.tunnels.start(tunnel)
  }

  tunnelStop(ownerId: number, connId: unknown, tunnelId: unknown): void {
    const conn = this.get(ownerId, connId)
    if (conn && isValidId(tunnelId)) conn.tunnels?.stop(tunnelId)
  }

  /** Состояние туннелей подключения: включённые, включающиеся и упавшие. */
  tunnels(ownerId: number, connId: unknown): TunnelStatus[] {
    return this.get(ownerId, connId)?.tunnels?.statuses() ?? []
  }

  cancelTransfer(ownerId: number, jobId: unknown): void {
    if (typeof jobId !== 'string') return
    for (const conn of this.conns.values()) {
      if (conn.owner.id === ownerId && conn.transfers?.cancel(jobId)) return
    }
  }

  respond(ownerId: number, promptId: unknown, raw: unknown): void {
    if (typeof promptId !== 'string') return
    const pending = this.prompts.get(promptId)
    if (!pending || pending.owner.id !== ownerId) return
    this.prompts.delete(promptId)
    pending.resolve(sanitizeResponse(pending.kind, raw))
  }

  private attachFiles(connId: string, conn: Connection, send: (channel: string, payload: unknown) => void): void {
    const client = conn.ssh?.readyClient
    if (!client || conn.fs) return
    conn.fs = new RemoteFs(client)
    conn.transfers = new TransferManager(connId, conn.fs, (job) => send(IPC.evTransfer, job))
  }

  /** После входа: набор туннелей подключения и запуск тех, что отмечены «включать сразу». */
  private attachTunnels(connId: string, conn: Connection, send: (channel: string, payload: unknown) => void): void {
    const client = conn.ssh?.readyClient
    if (!client || conn.tunnels || !conn.sessionId) return
    const tunnels = new TunnelSet(client, (status) => send(IPC.evSshTunnel, { connId, status }))
    conn.tunnels = tunnels
    for (const tunnel of this.deps.findSession(conn.sessionId)?.tunnels ?? []) {
      // Ошибка запуска уже ушла в окно событием туннеля.
      if (tunnel.auto) tunnels.start(tunnel).catch(() => undefined)
    }
  }

  private ask(owner: Owner, connId: string, payload: PromptPayload): Promise<PromptResponse> {
    if (owner.isDestroyed() || !this.conns.has(connId)) return Promise.reject(new Error('cancelled'))
    const promptId = newId()
    return new Promise<PromptResponse>((resolve, reject) => {
      this.prompts.set(promptId, { connId, owner, kind: payload.kind, resolve, reject })
      owner.send(IPC.evSshPrompt, { ...payload, promptId, connId })
    })
  }

  private get(ownerId: number, connId: unknown): Connection | null {
    if (typeof connId !== 'string') return null
    const conn = this.conns.get(connId)
    return conn && conn.owner.id === ownerId ? conn : null
  }

  private release(connId: string): void {
    const conn = this.conns.get(connId)
    if (conn) {
      conn.services?.dispose()
      conn.tunnels?.dispose()
      conn.transfers?.cancelAll()
      conn.fs?.dispose()
    }
    this.conns.delete(connId)
    for (const [promptId, pending] of this.prompts) {
      if (pending.connId !== connId) continue
      this.prompts.delete(promptId)
      pending.reject(new Error('cancelled'))
      if (!pending.owner.isDestroyed()) pending.owner.send(IPC.evSshPromptCancel, promptId)
    }
  }
}

function sanitizeResponse(kind: PromptPayload['kind'], raw: unknown): PromptResponse {
  const r = isRecord(raw) ? raw : {}
  const text = (v: unknown): string | null => (typeof v === 'string' && v.length <= LIMITS.passwordLength ? v : null)
  switch (kind) {
    case 'hostkey-new':
    case 'hostkey-changed':
      return { kind: 'hostkey', accept: r.accept === true }
    case 'password':
    case 'passphrase':
      return { kind: 'secret', value: text(r.value), save: r.save === true }
    case 'keyboard-interactive': {
      if (!Array.isArray(r.values) || r.values.length > 32) return { kind: 'answers', values: null }
      const values = r.values.map(text)
      return { kind: 'answers', values: values.every((v) => v !== null) ? (values as string[]) : null }
    }
  }
}
