// Соединение с адресом через прокси: SOCKS5 (RFC 1928, вход по RFC 1929) или HTTP CONNECT.
// Возвращает обычный TCP-сокет, по которому дальше идут данные к адресу назначения.
// Имя сервера назначения передаётся прокси как есть: адрес ищет прокси, поэтому работают
// и имена, которые знает только сеть за прокси.

import net from 'node:net'
import type { ProxyKind } from '@shared/types'

export interface ProxyTarget {
  kind: ProxyKind
  host: string
  port: number
  username: string
  password: string
}

export type ProxyErrorCode =
  /** До прокси не достучаться: нет ответа, отказ, неверный адрес. */
  | 'unreachable'
  /** Прокси не принял логин или пароль. */
  | 'auth'
  /** Прокси на месте, но до адреса назначения дойти не смог. */
  | 'target'
  /** Ответ не похож на прокси этого вида. */
  | 'protocol'
  | 'timeout'
  | 'cancelled'

export class ProxyError extends Error {
  constructor(
    message: string,
    readonly code: ProxyErrorCode
  ) {
    super(message)
    this.name = 'ProxyError'
  }
}

export interface DialOptions {
  /** Время на соединение с прокси и ответ на запрос. */
  timeout?: number
  signal?: AbortSignal
  /** Прокси впервые ответил (для замера задержки до самого прокси). */
  onProxyReply?: () => void
}

const DEFAULT_TIMEOUT = 15_000
const MAX_HTTP_HEAD = 16 * 1024

const SOCKS_REPLIES: Record<number, string> = {
  0x01: 'общая ошибка прокси',
  0x02: 'прокси запрещает это соединение',
  0x03: 'сеть недоступна',
  0x04: 'адрес недоступен',
  0x05: 'соединение отклонено',
  0x06: 'истекло время ожидания',
  0x07: 'прокси не поддерживает такой запрос',
  0x08: 'прокси не понимает такой адрес'
}

export function formatAddress(host: string, port: number): string {
  return net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`
}

/** Адрес назначения для запроса SOCKS5: IPv4, IPv6 или имя. */
function socksAddress(host: string, port: number): Buffer {
  const portBuf = Buffer.from([port >> 8, port & 0xff])
  if (net.isIPv4(host)) return Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map(Number)), portBuf])
  if (net.isIPv6(host)) {
    const groups = expandIPv6(host)
    const buf = Buffer.alloc(16)
    groups.forEach((g, i) => buf.writeUInt16BE(g, i * 2))
    return Buffer.concat([Buffer.from([0x04]), buf, portBuf])
  }
  const name = Buffer.from(host, 'utf8')
  if (name.length > 255) throw new ProxyError('Слишком длинное имя сервера для SOCKS5.', 'protocol')
  return Buffer.concat([Buffer.from([0x03, name.length]), name, portBuf])
}

function expandIPv6(host: string): number[] {
  const [head, tail] = host.split('::')
  const parse = (s: string | undefined) => (s ? s.split(':').map((x) => parseInt(x, 16)) : [])
  const a = parse(head)
  const b = parse(tail)
  if (tail === undefined) return a
  return [...a, ...new Array(8 - a.length - b.length).fill(0), ...b]
}

/**
 * Читает из сокета по мере прихода данных. Шаги рукопожатия ждут нужное число байт;
 * то, что пришло сверх рукопожатия, возвращается в сокет (unshift) для SSH.
 */
class Reader {
  private buf: Buffer = Buffer.alloc(0)
  private waiter: (() => void) | null = null
  private ended: Error | null = null

  constructor(private readonly sock: net.Socket) {
    sock.on('data', this.onData)
    sock.once('end', this.onEnd)
    sock.once('close', this.onEnd)
  }

  private readonly onData = (chunk: Buffer) => {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    this.waiter?.()
  }

  private readonly onEnd = () => {
    this.ended ??= new ProxyError('Прокси закрыл соединение.', 'protocol')
    this.waiter?.()
  }

  /** Ждёт, пока test вернёт число байт (> 0), и отдаёт их. */
  async take(test: (buf: Buffer) => number): Promise<Buffer> {
    for (;;) {
      const n = test(this.buf)
      if (n > 0 && this.buf.length >= n) {
        const out = this.buf.subarray(0, n)
        this.buf = this.buf.subarray(n)
        return out
      }
      if (this.ended) throw this.ended
      await new Promise<void>((resolve) => (this.waiter = resolve))
      this.waiter = null
    }
  }

  exact(n: number): Promise<Buffer> {
    return this.take(() => n)
  }

  /** Перестать читать и вернуть непрочитанное в сокет. */
  release(): void {
    this.sock.off('data', this.onData)
    this.sock.off('end', this.onEnd)
    this.sock.off('close', this.onEnd)
    this.sock.pause()
    if (this.buf.length) this.sock.unshift(this.buf)
    this.buf = Buffer.alloc(0)
  }
}

async function socks5(sock: net.Socket, reader: Reader, proxy: ProxyTarget, host: string, port: number): Promise<void> {
  const withAuth = proxy.username !== ''
  sock.write(Buffer.from(withAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]))
  const hello = await reader.exact(2)
  if (hello[0] !== 0x05) throw new ProxyError('Это не SOCKS5-прокси: ответ другого вида.', 'protocol')
  if (hello[1] === 0xff) {
    throw new ProxyError(withAuth ? 'Прокси не принимает вход по логину и паролю.' : 'Прокси требует логин и пароль.', 'auth')
  }
  if (hello[1] === 0x02) {
    if (!withAuth) throw new ProxyError('Прокси требует логин и пароль.', 'auth')
    const user = Buffer.from(proxy.username, 'utf8')
    const pass = Buffer.from(proxy.password, 'utf8')
    if (user.length > 255 || pass.length > 255) throw new ProxyError('Слишком длинный логин или пароль для SOCKS5.', 'auth')
    sock.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
    const answer = await reader.exact(2)
    if (answer[1] !== 0x00) throw new ProxyError('Прокси не принял логин или пароль.', 'auth')
  } else if (hello[1] !== 0x00) {
    throw new ProxyError('Прокси предложил неизвестный способ входа.', 'protocol')
  }
  sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), socksAddress(host, port)]))
  const reply = await reader.take((b) => {
    if (b.length < 5) return 0
    if (b[3] === 0x01) return 10
    if (b[3] === 0x04) return 22
    if (b[3] === 0x03) return 7 + b[4]
    return 4
  })
  if (reply[0] !== 0x05) throw new ProxyError('Это не SOCKS5-прокси: ответ другого вида.', 'protocol')
  if (reply[1] !== 0x00) {
    const why = SOCKS_REPLIES[reply[1]] ?? `код ${reply[1]}`
    throw new ProxyError(`Прокси не смог соединиться с ${formatAddress(host, port)}: ${why}.`, 'target')
  }
}

async function httpConnect(sock: net.Socket, reader: Reader, proxy: ProxyTarget, host: string, port: number): Promise<void> {
  const target = formatAddress(host, port)
  const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`]
  if (proxy.username) {
    const token = Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64')
    lines.push(`Proxy-Authorization: Basic ${token}`)
  }
  sock.write(lines.join('\r\n') + '\r\n\r\n')
  const head = await reader.take((b) => {
    const end = b.indexOf('\r\n\r\n')
    if (end >= 0) return end + 4
    if (b.length > MAX_HTTP_HEAD) throw new ProxyError('Слишком длинный ответ прокси.', 'protocol')
    return 0
  })
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.toString('latin1'))
  if (!status) throw new ProxyError('Это не HTTP-прокси: ответ другого вида.', 'protocol')
  const code = Number(status[1])
  if (code === 200) return
  if (code === 407) throw new ProxyError(proxy.username ? 'Прокси не принял логин или пароль.' : 'Прокси требует логин и пароль.', 'auth')
  const why = code === 502 || code === 503 ? 'адрес недоступен' : code === 504 ? 'истекло время ожидания' : code === 403 ? 'прокси запрещает это соединение' : `ответ ${code}`
  throw new ProxyError(`Прокси не смог соединиться с ${target}: ${why}.`, 'target')
}

/** Сокет к host:port через прокси. Ошибки — ProxyError с понятным текстом. */
export function dialViaProxy(proxy: ProxyTarget, host: string, port: number, options: DialOptions = {}): Promise<net.Socket> {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT
  const signal = options.signal
  return new Promise<net.Socket>((resolve, reject) => {
    if (signal?.aborted) return reject(new ProxyError('Подключение отменено.', 'cancelled'))
    const sock = net.connect({ host: proxy.host, port: proxy.port })
    sock.setNoDelay(true)
    let settled = false
    const finish = (err: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      sock.off('error', onError)
      if (err) {
        sock.destroy()
        reject(err)
      } else {
        resolve(sock)
      }
    }
    const where = formatAddress(proxy.host, proxy.port)
    const timer = setTimeout(
      () => finish(new ProxyError(connected ? `Прокси ${where} не ответил за ${Math.round(timeout / 1000)} с.` : `Прокси ${where} не отвечает.`, 'timeout')),
      timeout
    )
    const onAbort = () => finish(new ProxyError('Подключение отменено.', 'cancelled'))
    const onError = (err: NodeJS.ErrnoException) => {
      if (!connected) {
        const why = err.code === 'ECONNREFUSED' ? 'порт закрыт' : err.code === 'ENOTFOUND' ? 'адрес не найден' : err.code === 'ETIMEDOUT' ? 'нет ответа' : err.message
        finish(new ProxyError(`Не удалось подключиться к прокси ${where}: ${why}.`, 'unreachable'))
      } else {
        finish(new ProxyError(`Связь с прокси ${where} оборвалась: ${err.message}.`, 'protocol'))
      }
    }
    let connected = false
    signal?.addEventListener('abort', onAbort, { once: true })
    sock.on('error', onError)
    sock.once('connect', () => {
      connected = true
      if (options.onProxyReply) sock.once('data', options.onProxyReply)
      const reader = new Reader(sock)
      const handshake = proxy.kind === 'socks5' ? socks5(sock, reader, proxy, host, port) : httpConnect(sock, reader, proxy, host, port)
      handshake.then(
        () => {
          reader.release()
          finish(null)
        },
        (err) => {
          reader.release()
          finish(err instanceof ProxyError ? err : new ProxyError(String((err as Error)?.message ?? err), 'protocol'))
        }
      )
    })
  })
}

export interface ProbeResult {
  /** Без адреса назначения — задержка до прокси (до его первого ответа); с адресом — до соединения с ним, мс. */
  ms: number
  /** Ответ сервера назначения (строка приветствия SSH), если проверяли путь до него. */
  banner: string | null
}

/**
 * Проверка прокси. Без адреса назначения — только вход: для SOCKS5 приветствие и логин,
 * для HTTP — CONNECT на заведомо закрытый порт (ответ «нет пути» тоже значит, что пароль принят).
 * С адресом — соединение до него и первая строка ответа (у SSH это «SSH-2.0-…»).
 */
export async function probeProxy(proxy: ProxyTarget, target: { host: string; port: number } | null, options: DialOptions = {}): Promise<ProbeResult> {
  const started = Date.now()
  if (target) {
    const sock = await dialViaProxy(proxy, target.host, target.port, options)
    const ms = Date.now() - started
    try {
      const banner = await readLine(sock, options.timeout ?? DEFAULT_TIMEOUT)
      return { ms, banner }
    } finally {
      sock.destroy()
    }
  }
  // Время — до первого ответа прокси: попытка соединиться с закрытым портом в него не входит
  // (на Windows отказ на закрытый порт приходит лишь через пару секунд).
  let replied: number | null = null
  const onProxyReply = () => (replied ??= Date.now() - started)
  try {
    const sock = await dialViaProxy(proxy, '127.0.0.1', 1, { ...options, onProxyReply })
    sock.destroy()
  } catch (err) {
    // Прокси пустил и честно не смог соединиться с закрытым портом — значит, вход в порядке.
    if (!(err instanceof ProxyError) || err.code !== 'target') throw err
  }
  return { ms: replied ?? Date.now() - started, banner: null }
}

function readLine(sock: net.Socket, timeout: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let buf = ''
    const finish = (err: Error | null) => {
      clearTimeout(timer)
      sock.off('data', onData)
      sock.off('close', onClose)
      if (err) reject(err)
      else resolve(buf.split(/\r?\n/)[0].trim().slice(0, 200))
    }
    const timer = setTimeout(() => finish(new ProxyError('Сервер за прокси ничего не ответил.', 'timeout')), timeout)
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1')
      if (buf.includes('\n') || buf.length > 512) finish(null)
    }
    const onClose = () => (buf ? finish(null) : finish(new ProxyError('Сервер за прокси закрыл соединение, ничего не ответив.', 'target')))
    sock.on('data', onData)
    sock.once('close', onClose)
    sock.resume()
  })
}
