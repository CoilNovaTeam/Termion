// Туннели одного SSH-подключения: порт на компьютере → адрес за сервером (ssh -L),
// порт на сервере → адрес на компьютере (ssh -R) и прокси SOCKS5 на компьютере (ssh -D).
// Порты слушаются только на 127.0.0.1: туннель доступен лишь программам этого компьютера.

import net from 'node:net'
import type { AcceptConnection, Client, ClientChannel, RejectConnection, TcpConnectionDetails } from 'ssh2'
import type { Tunnel, TunnelStatus } from '@shared/types'

const LOOPBACK = '127.0.0.1'
/** Как часто сообщать окну число открытых соединений (при всплеске — не чаще). */
const OPEN_COUNT_DELAY = 150

// ---------- SOCKS5 ----------

export const SOCKS = {
  /** Коды ответа на запрос (RFC 1928). */
  ok: 0x00,
  failure: 0x01,
  notAllowed: 0x02,
  hostUnreachable: 0x04,
  refused: 0x05,
  commandNotSupported: 0x07,
  addressNotSupported: 0x08
} as const

/** Приветствие клиента: версия и способы входа. null — данных пока мало. */
export function parseSocksGreeting(buf: Buffer): { size: number; noAuth: boolean } | 'bad' | null {
  if (buf.length < 2) return null
  if (buf[0] !== 5) return 'bad'
  const size = 2 + buf[1]
  if (buf.length < size) return null
  return { size, noAuth: buf.subarray(2, size).includes(0x00) }
}

export type SocksRequest =
  | { size: number; host: string; port: number }
  /** Запрос понятен, но выполнить его нельзя: код ответа клиенту. */
  | { size: number; reply: number }

/** Запрос CONNECT. null — данных пока мало, 'bad' — это не SOCKS5. */
export function parseSocksRequest(buf: Buffer): SocksRequest | 'bad' | null {
  if (buf.length < 4) return null
  if (buf[0] !== 5) return 'bad'
  const cmd = buf[1]
  const atyp = buf[3]
  let host: string
  let at: number
  if (atyp === 0x01) {
    if (buf.length < 10) return null
    host = [...buf.subarray(4, 8)].join('.')
    at = 8
  } else if (atyp === 0x03) {
    if (buf.length < 5) return null
    const len = buf[4]
    if (buf.length < 5 + len + 2) return null
    host = buf.subarray(5, 5 + len).toString('latin1')
    at = 5 + len
  } else if (atyp === 0x04) {
    if (buf.length < 22) return null
    const groups: string[] = []
    for (let i = 0; i < 8; i++) groups.push(buf.readUInt16BE(4 + i * 2).toString(16))
    host = groups.join(':')
    at = 20
  } else {
    return { size: buf.length, reply: SOCKS.addressNotSupported }
  }
  const size = at + 2
  if (cmd !== 0x01) return { size, reply: SOCKS.commandNotSupported }
  const port = buf.readUInt16BE(at)
  if (!host || !port) return { size, reply: SOCKS.addressNotSupported }
  return { size, host, port }
}

/** Ответ на запрос; адрес привязки не сообщаем (0.0.0.0:0) — клиентам он не нужен. */
export function socksReply(code: number): Buffer {
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0])
}

/** Почему сервер не открыл соединение — в код ответа SOCKS. */
export function socksCode(err: unknown): number {
  const e = err as { reason?: number; message?: string }
  if (e?.reason === 1) return SOCKS.notAllowed
  if (e?.reason === 2) return /refused/i.test(String(e.message)) ? SOCKS.refused : SOCKS.hostUnreachable
  return SOCKS.failure
}

/**
 * Сторона сервера SOCKS5: приветствие (только без пароля) и запрос CONNECT. Как соединиться,
 * решает connect: ok() — соединение готово (клиенту уходит «успех», дальше данные идут как есть),
 * fail(err) — не получилось (клиенту уходит код ошибки).
 */
export function acceptSocks(
  sock: net.Socket,
  connect: (host: string, port: number, ok: () => void, fail: (err: unknown) => void) => void
): void {
  let buf = Buffer.alloc(0)
  let stage: 'greeting' | 'request' = 'greeting'
  const refuse = (code: number) => {
    sock.removeListener('data', onData)
    sock.end(socksReply(code))
  }
  const onData = (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk])
    if (buf.length > 1024) return sock.destroy()
    if (stage === 'greeting') {
      const hello = parseSocksGreeting(buf)
      if (hello === null) return
      if (hello === 'bad') return sock.destroy()
      buf = buf.subarray(hello.size)
      if (!hello.noAuth) {
        sock.removeListener('data', onData)
        sock.end(Buffer.from([5, 0xff]))
        return
      }
      sock.write(Buffer.from([5, 0]))
      stage = 'request'
    }
    const req = parseSocksRequest(buf)
    if (req === null) return
    if (req === 'bad') return sock.destroy()
    if ('reply' in req) return refuse(req.reply)
    sock.removeListener('data', onData)
    sock.pause()
    const rest = buf.subarray(req.size)
    if (rest.length) sock.unshift(rest)
    connect(
      req.host,
      req.port,
      () => sock.write(socksReply(SOCKS.ok)),
      (err) => {
        if (!sock.destroyed) sock.end(socksReply(socksCode(err)))
      }
    )
  }
  sock.on('data', onData)
}

// ---------- набор туннелей подключения ----------

export type Pipe = net.Socket | ClientChannel

interface Running {
  tunnel: Tunnel
  status: TunnelStatus
  server: net.Server | null
  /** Порт на сервере, который слушает туннель -R. */
  remotePort: number | null
  pipes: Set<Pipe>
  starting: Promise<void> | null
  stopped: boolean
  timer: NodeJS.Timeout | null
}

/** Понятная причина, по которой не открылся порт на компьютере. */
function listenError(err: unknown, port: number): string {
  const code = (err as NodeJS.ErrnoException)?.code
  if (code === 'EADDRINUSE') return `Порт ${port} на компьютере уже занят`
  if (code === 'EACCES') return `Нет прав на порт ${port} на компьютере`
  return `Не удалось открыть порт ${port} на компьютере: ${(err as Error)?.message ?? String(err)}`
}

/**
 * Соединить два потока в обе стороны. Одна сторона закрылась — вторую закрываем мягко
 * (дописав то, что уже в пути), а если она не закроется сама — через несколько секунд принудительно.
 */
export function join(a: Pipe, b: Pipe): void {
  const kill = () => {
    a.destroy()
    b.destroy()
  }
  const closed = (other: Pipe) => () => {
    if (other.destroyed) return
    other.end()
    setTimeout(() => other.destroy(), 5000).unref()
  }
  a.on('error', kill)
  b.on('error', kill)
  a.on('close', closed(b))
  b.on('close', closed(a))
  a.pipe(b)
  b.pipe(a)
}

export class TunnelSet {
  private readonly running = new Map<string, Running>()
  private disposed = false
  private listening = false

  constructor(
    private readonly client: Client,
    private readonly emit: (status: TunnelStatus) => void
  ) {}

  /** Туннели, которые включены, включаются или упали. */
  statuses(): TunnelStatus[] {
    return [...this.running.values()].map((r) => ({ ...r.status }))
  }

  /** Включить туннель. Уже включённый — ничего не делает; ошибка — исключение с понятным текстом. */
  start(tunnel: Tunnel): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('Нет подключения к серверу.'))
    const current = this.running.get(tunnel.id)
    if (current?.starting) return current.starting
    if (current && current.status.state === 'on') return Promise.resolve()
    if (current) this.release(current)

    const r: Running = {
      tunnel,
      status: { id: tunnel.id, state: 'starting', open: 0 },
      server: null,
      remotePort: null,
      pipes: new Set(),
      starting: null,
      stopped: false,
      timer: null
    }
    this.running.set(tunnel.id, r)
    this.emit({ ...r.status })
    r.starting = this.open(r).then(
      () => {
        r.starting = null
        if (r.stopped) return
        r.status = { ...r.status, state: 'on' }
        this.emit({ ...r.status })
      },
      (err: unknown) => {
        r.starting = null
        this.release(r)
        if (r.stopped) return
        const message = err instanceof Error ? err.message : String(err)
        r.status = { id: tunnel.id, state: 'error', error: message, open: 0 }
        r.stopped = true
        // Упавший туннель остаётся в списке с причиной, пока его не включат снова или не выключат.
        this.running.set(tunnel.id, r)
        this.emit({ ...r.status })
        throw new Error(message)
      }
    )
    return r.starting
  }

  /** Выключить туннель: закрыть порт и все соединения через него. */
  stop(id: string): void {
    const r = this.running.get(id)
    if (!r) return
    this.running.delete(id)
    r.stopped = true
    this.release(r)
    this.emit({ id, state: 'off', open: 0 })
  }

  /** Подключение закрывается — выключить всё. */
  dispose(): void {
    if (this.disposed) return
    for (const id of [...this.running.keys()]) this.stop(id)
    this.disposed = true
    if (this.listening) this.client.removeListener('tcp connection', this.onRemote)
    this.listening = false
  }

  // ---------- запуск ----------

  private async open(r: Running): Promise<void> {
    const { tunnel } = r
    if (tunnel.kind === 'remote') return this.openRemote(r)
    const server = net.createServer((sock) => {
      sock.on('error', () => undefined)
      if (r.stopped) return sock.destroy()
      this.track(r, sock)
      if (tunnel.kind === 'socks') this.serveSocks(r, sock)
      else this.forward(r, sock, tunnel.host, tunnel.port)
    })
    r.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', (err) => reject(new Error(listenError(err, tunnel.listenPort))))
      server.listen({ port: tunnel.listenPort, host: LOOPBACK, exclusive: true }, () => resolve())
    })
    server.on('error', () => undefined)
    if (r.stopped) {
      server.close()
      r.server = null
    }
  }

  private openRemote(r: Running): Promise<void> {
    const port = r.tunnel.listenPort
    if (!this.listening) {
      this.client.on('tcp connection', this.onRemote)
      this.listening = true
    }
    return new Promise<void>((resolve, reject) => {
      const refused = () => reject(new Error(`Сервер не разрешил проброс порта ${port} — порт занят или запрещён настройками сервера`))
      try {
        this.client.forwardIn(LOOPBACK, port, (err, bound) => {
          if (err) return refused()
          r.remotePort = bound || port
          // Выключили, пока сервер отвечал, — сразу отказываемся от порта.
          if (r.stopped) this.unforward(r)
          resolve()
        })
      } catch {
        reject(new Error('Нет подключения к серверу.'))
      }
    })
  }

  // ---------- соединения ----------

  /** Соединение пришло на порт компьютера — ведём его через сервер к host:port. */
  private forward(r: Running, sock: net.Socket, host: string, port: number, onOpen?: (ch: ClientChannel) => void, onFail?: (err: unknown) => void): void {
    const fail = (err: unknown) => {
      if (onFail) onFail(err)
      else sock.destroy()
    }
    try {
      this.client.forwardOut(LOOPBACK, sock.remotePort ?? 0, host, port, (err, ch) => {
        if (err) return fail(err)
        if (r.stopped || sock.destroyed) {
          ch.destroy()
          sock.destroy()
          return
        }
        this.track(r, ch)
        onOpen?.(ch)
        join(sock, ch)
      })
    } catch (err) {
      fail(err)
    }
  }

  /** SOCKS5: приветствие, запрос CONNECT, затем обычная пересылка через сервер. */
  private serveSocks(r: Running, sock: net.Socket): void {
    acceptSocks(sock, (host, port, ok, fail) => this.forward(r, sock, host, port, ok, fail))
  }

  /** Соединение пришло на порт сервера (-R) — ведём его к адресу на компьютере. */
  private readonly onRemote = (details: TcpConnectionDetails, accept: AcceptConnection<ClientChannel>, reject: RejectConnection): void => {
    const r = [...this.running.values()].find((x) => x.tunnel.kind === 'remote' && !x.stopped && x.remotePort === details.destPort)
    if (!r) return reject()
    const ch = accept()
    this.track(r, ch)
    const sock = net.connect(r.tunnel.port, r.tunnel.host)
    this.track(r, sock)
    join(ch, sock)
  }

  // ---------- учёт и освобождение ----------

  private track(r: Running, pipe: Pipe): void {
    r.pipes.add(pipe)
    this.countChanged(r)
    pipe.once('close', () => {
      if (r.pipes.delete(pipe)) this.countChanged(r)
    })
  }

  /** Число открытых соединений (пара «компьютер — сервер» считается за одно). */
  private countChanged(r: Running): void {
    if (r.timer || r.stopped) return
    r.timer = setTimeout(() => {
      r.timer = null
      if (r.stopped || this.running.get(r.tunnel.id) !== r) return
      const open = Math.ceil(r.pipes.size / 2)
      if (open === r.status.open) return
      r.status = { ...r.status, open }
      this.emit({ ...r.status })
    }, OPEN_COUNT_DELAY)
  }

  private unforward(r: Running): void {
    if (r.remotePort === null) return
    const port = r.tunnel.listenPort
    r.remotePort = null
    try {
      this.client.unforwardIn(LOOPBACK, port)
    } catch {
      // подключение уже закрыто — сервер сам освободил порт
    }
  }

  private release(r: Running): void {
    if (r.timer) clearTimeout(r.timer)
    r.timer = null
    // Порт ещё открывается — закроет его сам запуск, увидев, что туннель выключили.
    if (!r.starting) {
      r.server?.close()
      r.server = null
    }
    this.unforward(r)
    for (const pipe of r.pipes) pipe.destroy()
    r.pipes.clear()
  }
}
