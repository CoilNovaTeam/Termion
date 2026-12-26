// Путь страниц веб-панели через сервер.
//
// Прокси SOCKS5 на 127.0.0.1 (порт выбирает система): каждое соединение страницы становится
// отдельным каналом SSH к тому адресу, который назвала страница, — так же, как ssh -D. Поэтому
// 127.0.0.1 и localhost на странице — это сам сервер, а имена разрешает сервер.
// Для браузера компьютера — простой проброс порта (как ssh -L) к одному адресу.

import net from 'node:net'
import type { Client, ClientChannel } from 'ssh2'
import type { WebProblem } from '@shared/types'
import { acceptSocks, join, type Pipe } from '../ssh/tunnels'

const LOOPBACK = '127.0.0.1'
/** Сколько помнить неудачу по адресу (чтобы объяснить, почему страница не открылась). */
const FAILURE_TTL = 60_000

/** Готовое подключение сервера в эту минуту (оно может смениться после переподключения). */
export type ClientSource = () => Client | null

/** «127.0.0.1:3000», «[::1]:3000». */
export function hostPort(host: string, port: number): string {
  return `${host.includes(':') ? `[${host}]` : host}:${port}`
}

/** Ошибка канала SSH (direct-tcpip) — в понятную причину. */
export function classifyFailure(err: unknown): { kind: WebProblem['kind']; detail: string } {
  const e = err as { reason?: number; message?: string; offline?: boolean }
  if (e?.offline) return { kind: 'offline', detail: '' }
  // ssh2 добавляет к пояснению сервера своё «(SSH) Channel open failure:» — оно ничего не объясняет.
  const message = String(e?.message ?? err ?? '')
    .replace(/^\(SSH\) Channel open failure:\s*/i, '')
    .trim()
  if (e?.reason === 1 || /prohibited/i.test(message)) return { kind: 'denied', detail: message }
  if (/refused/i.test(message)) return { kind: 'refused', detail: message }
  if (/not connected|no connection|closed/i.test(message) && e?.reason === undefined) return { kind: 'offline', detail: message }
  return { kind: 'unreachable', detail: message }
}

/** Причина по-русски: что случилось и что с этим делать. */
export function describeProblem(kind: WebProblem['kind'], host: string, port: number, detail = ''): WebProblem {
  const where = hostPort(host, port)
  switch (kind) {
    case 'offline':
      return { kind, text: 'Нет подключения к серверу.' }
    case 'denied':
      return {
        kind,
        text: 'Сервер не разрешает пересылать соединения через SSH (в настройках sshd — AllowTcpForwarding no). Без этого страницы сервера через SSH не открыть.'
      }
    case 'refused':
      return { kind, text: `На сервере никто не слушает ${where}. Проверьте адрес и что программа на сервере запущена.` }
    case 'unreachable': {
      const why = /name or service|not known|getaddrinfo|resolve/i.test(detail)
        ? 'сервер не знает такого имени'
        : /no route|unreachable/i.test(detail)
          ? 'нет пути до этого адреса'
          : /timed? ?out/i.test(detail)
            ? 'адрес не отвечает'
            : detail.replace(/^open failed:?\s*/i, '').trim()
      if (!why) return { kind, text: `Сервер не смог соединиться с ${where}. Проверьте адрес и что программа на сервере запущена.` }
      return { kind, text: `Сервер не смог соединиться с ${where}: ${why}.` }
    }
  }
}

interface Failure {
  kind: WebProblem['kind']
  detail: string
  at: number
}

export class PanelProxy {
  private server: net.Server | null = null
  private readonly forwards = new Map<string, { server: net.Server; port: number }>()
  private readonly pipes = new Set<Pipe>()
  private readonly failures = new Map<string, Failure>()
  private stopped = false
  port = 0

  constructor(private readonly client: ClientSource) {}

  /** Открыть порт прокси; ответ — номер порта на 127.0.0.1. */
  async start(): Promise<number> {
    this.server = await listen((sock) => {
      acceptSocks(sock, (host, port, ok, fail) => {
        this.open(host, port).then(
          (ch) => {
            if (this.stopped || sock.destroyed) {
              ch.destroy()
              sock.destroy()
              return
            }
            this.track(ch)
            ok()
            join(sock, ch)
          },
          (err: unknown) => fail(err)
        )
      })
    }, this)
    this.port = (this.server.address() as net.AddressInfo).port
    return this.port
  }

  /**
   * Простой порт на 127.0.0.1, ведущий к одному адресу за сервером (для браузера компьютера).
   * Один на адрес, пока открыт прокси.
   */
  async localPort(host: string, port: number): Promise<number> {
    if (this.stopped) throw new Error('Нет подключения к серверу.')
    const key = hostPort(host, port)
    const known = this.forwards.get(key)
    if (known) return known.port
    const server = await listen((sock) => {
      sock.pause()
      this.open(host, port).then(
        (ch) => {
          if (this.stopped || sock.destroyed) {
            ch.destroy()
            sock.destroy()
            return
          }
          this.track(ch)
          join(sock, ch)
        },
        () => sock.destroy()
      )
    }, this)
    if (this.stopped) {
      server.close()
      throw new Error('Нет подключения к серверу.')
    }
    const local = (server.address() as net.AddressInfo).port
    this.forwards.set(key, { server, port: local })
    return local
  }

  /** Канал SSH к адресу за сервером. Неудача запоминается, удача — стирает прошлую. */
  open(host: string, port: number): Promise<ClientChannel> {
    const key = hostPort(host, port)
    const failed = (err: unknown) => {
      const { kind, detail } = classifyFailure(err)
      this.failures.set(key, { kind, detail, at: Date.now() })
      if (this.failures.size > 200) this.failures.delete(this.failures.keys().next().value as string)
      return err
    }
    const client = this.client()
    if (!client) return Promise.reject(failed(Object.assign(new Error('Нет подключения к серверу.'), { offline: true })))
    return new Promise<ClientChannel>((resolve, reject) => {
      try {
        client.forwardOut(LOOPBACK, 0, host, port, (err, ch) => {
          if (err) return reject(failed(err))
          this.failures.delete(key)
          resolve(ch)
        })
      } catch (err) {
        reject(failed(Object.assign(err instanceof Error ? err : new Error(String(err)), { offline: true })))
      }
    })
  }

  /** Почему последний раз не удалось соединиться с адресом (если это было недавно). */
  problem(host: string, port: number): WebProblem | null {
    if (!this.client()) return describeProblem('offline', host, port)
    const f = this.failures.get(hostPort(host, port))
    if (!f || Date.now() - f.at > FAILURE_TTL) return null
    return describeProblem(f.kind, host, port, f.detail)
  }

  /** Закрыть порты и все соединения. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.server?.close()
    this.server = null
    for (const f of this.forwards.values()) f.server.close()
    this.forwards.clear()
    for (const pipe of this.pipes) pipe.destroy()
    this.pipes.clear()
  }

  get isStopped(): boolean {
    return this.stopped
  }

  /** Учёт соединений: при остановке закрываются все. */
  track(pipe: Pipe): void {
    if (this.stopped) {
      pipe.destroy()
      return
    }
    this.pipes.add(pipe)
    pipe.once('close', () => this.pipes.delete(pipe))
  }
}

/** Слушать 127.0.0.1 на свободном порту. Каждое входящее соединение учитывается прокси. */
function listen(onSocket: (sock: net.Socket) => void, proxy: PanelProxy): Promise<net.Server> {
  return new Promise<net.Server>((resolve, reject) => {
    const server = net.createServer((sock) => {
      sock.on('error', () => undefined)
      if (proxy.isStopped) return sock.destroy()
      proxy.track(sock)
      onSocket(sock)
    })
    server.once('error', (err) => reject(new Error(`Не удалось открыть порт на компьютере: ${err.message}`)))
    server.listen({ port: 0, host: LOOPBACK, exclusive: true }, () => {
      server.on('error', () => undefined)
      resolve(server)
    })
  })
}
