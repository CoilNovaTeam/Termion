// Поиск веб-страниц на сервере: какие порты слушаются (ss или /proc/net/tcp) и какие из них
// отвечают как веб-сервер (HTTP или HTTPS).
//
// Только чтение: список портов — обычной командой без прав root, а к каждому порту — один
// запрос GET / тем же путём, каким потом пойдёт сама страница (канал SSH к адресу на сервере).
// Базы данных, почта, SSH и подобное не трогаем вовсе — по порту и по имени программы.

import net from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import type { Client } from 'ssh2'
import type { WebFound, WebScanResult } from '@shared/types'
import { run } from '../ssh/remoteExec'

const MARK = '@@TWEB:'
const LIST_TIMEOUT = 15_000
/** Сколько ждать ответа одного порта. */
const PROBE_TIMEOUT = 3_000
/** Сервер заговорил первым (SSH, почта, MySQL) — это не веб. Столько ждём, прежде чем спросить. */
const BANNER_WAIT = 300
const MAX_PROBES = 40
const PARALLEL = 6
const MAX_BODY = 64 * 1024

/** Порты, которые не проверяем: не веб, а «лишний» запрос туда может попасть в журнал как атака. */
const SKIP_PORTS = new Set([
  21, 22, 23, 25, 53, 110, 111, 135, 139, 143, 389, 445, 465, 587, 636, 853, 993, 995, 1433, 1521, 1883, 2049, 2375, 2376, 2379, 2380, 3306,
  3389, 4369, 5432, 5672, 5900, 5901, 6379, 6380, 8883, 9042, 9092, 11211, 25672, 26379, 27017, 27018, 27019, 33060
])

/** Программы, которые точно не веб (видны, только если ss показывает процессы). */
const SKIP_PROCESSES = new Set([
  'sshd',
  'dropbear',
  'master',
  'exim',
  'exim4',
  'postfix',
  'dovecot',
  'named',
  'systemd-resolve',
  'dnsmasq',
  'unbound',
  'mysqld',
  'mariadbd',
  'postgres',
  'redis-server',
  'memcached',
  'mongod',
  'rpcbind',
  'rpc.statd',
  'epmd',
  'smbd',
  'nmbd',
  'chronyd',
  'containerd',
  'vsftpd',
  'proftpd',
  'pure-ftpd'
])

export interface Listener {
  /** Куда соединяться (по порядку): 127.0.0.1, ::1 или адрес, на котором слушают. */
  hosts: string[]
  port: number
  /** Слушается только на самом сервере (127.0.0.1, ::1). */
  local: boolean
  process: string | null
}

export function buildScanScript(): string {
  return [
    'LC_ALL=C; export LC_ALL',
    `echo '${MARK}ss'`,
    'if command -v ss >/dev/null 2>&1; then ss -tlnp 2>/dev/null || ss -tln 2>/dev/null; fi',
    `echo '${MARK}proc'`,
    'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null',
    `echo '${MARK}end'`
  ].join('\n')
}

/** Раздел вывода между метками. */
function section(out: string, name: string): string | null {
  const start = out.indexOf(`${MARK}${name}\n`)
  if (start < 0) return null
  const from = start + MARK.length + name.length + 1
  const next = out.indexOf(MARK, from)
  return out.slice(from, next < 0 ? out.length : next)
}

/** «127.0.0.1:3000», «[::1]:3000», «*:80», «127.0.0.53%lo:53» → адрес и порт. */
export function splitAddress(text: string): { host: string; port: number } | null {
  const i = text.lastIndexOf(':')
  if (i < 0) return null
  let host = text.slice(0, i)
  const port = Number(text.slice(i + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  host = host.replace(/%.*$/, '')
  return { host, port }
}

type Bind = { host: string; port: number; process: string | null }

function parseSs(text: string): Bind[] {
  const out: Bind[] = []
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts[0] !== 'LISTEN' || parts.length < 5) continue
    const addr = splitAddress(parts[3])
    if (!addr) continue
    const proc = /users:\(\("([^"]+)"/.exec(parts.slice(5).join(' '))
    out.push({ ...addr, process: proc ? proc[1] : null })
  }
  return out
}

/** Адрес из /proc/net/tcp(6): шестнадцатеричный, байты слов — в обратном порядке. */
export function procAddress(hex: string): string | null {
  if (hex.length === 8) {
    const b = hex.match(/../g)!.map((x) => parseInt(x, 16)).reverse()
    return b.join('.')
  }
  if (hex.length !== 32) return null
  const words = hex.match(/.{8}/g)!.map((w) => w.match(/../g)!.reverse().join(''))
  const groups = words.join('').match(/.{4}/g)!.map((g) => parseInt(g, 16).toString(16))
  const full = groups.join(':')
  // Сокращать записи нам не нужно, кроме самых частых случаев.
  if (/^0:0:0:0:0:0:0:0$/.test(full)) return '::'
  if (/^0:0:0:0:0:0:0:1$/.test(full)) return '::1'
  const mapped = /^0:0:0:0:0:ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(full)
  if (mapped) {
    const hi = parseInt(mapped[1], 16)
    const lo = parseInt(mapped[2], 16)
    return `::ffff:${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  }
  return full
}

function parseProc(text: string): Bind[] {
  const out: Bind[] = []
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/)
    // sl local_address rem_address st …; 0A — LISTEN
    if (parts.length < 4 || parts[3] !== '0A') continue
    const [hexAddr, hexPort] = parts[1].split(':')
    const host = hexAddr ? procAddress(hexAddr) : null
    const port = parseInt(hexPort ?? '', 16)
    if (host === null || !Number.isInteger(port) || port < 1) continue
    out.push({ host, port, process: null })
  }
  return out
}

const isWildcard = (h: string) => h === '*' || h === '0.0.0.0' || h === '::' || h === ''
const isLoopback = (h: string) => /^127\./.test(h) || h === '::1' || /^::ffff:127\./.test(h)

/** Что слушает на сервере: по одному месту на порт. Служебное и не веб — уже убрано. */
export function parseListeners(out: string, skipPorts: number[] = []): { listeners: Listener[]; skipped: number } {
  let binds = parseSs(section(out, 'ss') ?? '')
  if (!binds.length) binds = parseProc(section(out, 'proc') ?? '')
  const byPort = new Map<number, Bind[]>()
  for (const b of binds) {
    if (/^fe[89ab]/i.test(b.host)) continue // адреса локального сегмента — не для браузера
    byPort.set(b.port, [...(byPort.get(b.port) ?? []), b])
  }
  const skip = new Set(skipPorts)
  const listeners: Listener[] = []
  let skipped = 0
  for (const [port, list] of [...byPort.entries()].sort((a, b) => a[0] - b[0])) {
    const process = list.find((b) => b.process)?.process ?? null
    if (SKIP_PORTS.has(port) || skip.has(port) || (process && SKIP_PROCESSES.has(process))) {
      skipped++
      continue
    }
    const wild = list.filter((b) => isWildcard(b.host))
    const loop = list.filter((b) => isLoopback(b.host))
    const other = list.filter((b) => !isWildcard(b.host) && !isLoopback(b.host))
    const hosts: string[] = []
    if (wild.length) {
      hosts.push('127.0.0.1')
      // Слушают только на IPv6 (::) — если IPv4 не пустят, пробуем ::1.
      if (wild.every((b) => b.host === '::')) hosts.push('::1')
    } else if (loop.length) {
      const v4 = loop.find((b) => /^127\./.test(b.host) || /^::ffff:127\./.test(b.host))
      if (v4) hosts.push(v4.host.replace(/^::ffff:/, ''))
      if (loop.some((b) => b.host === '::1')) hosts.push('::1')
    }
    for (const b of other) hosts.push(b.host)
    if (!hosts.length) continue
    listeners.push({ hosts: [...new Set(hosts)], port, local: !wild.length && !other.length, process })
  }
  return { listeners, skipped }
}

// ---------- ответ веб-сервера ----------

export interface HttpReply {
  status: number
  headers: Record<string, string>
  body: string
}

/** Разбор ответа HTTP/1.x. null — это не HTTP. */
export function parseHttpReply(buf: Buffer): HttpReply | null {
  const text = buf.toString('latin1')
  const m = /^HTTP\/\d(?:\.\d)? (\d{3})[^\r\n]*\r?\n/.exec(text)
  if (!m) return null
  const end = text.search(/\r?\n\r?\n/)
  const head = end < 0 ? text : text.slice(0, end)
  const headers: Record<string, string> = {}
  for (const line of head.split(/\r?\n/).slice(1)) {
    const i = line.indexOf(':')
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  const bodyStart = end < 0 ? buf.length : end + (text.slice(end, end + 4) === '\r\n\r\n' ? 4 : 2)
  return { status: Number(m[1]), headers, body: buf.subarray(bodyStart).toString('utf8') }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', laquo: '«', raquo: '»' }

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1))
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all
    }
    return ENTITIES[code.toLowerCase()] ?? all
  })
}

/** Заголовок страницы (<title>), коротко. */
export function pageTitle(body: string): string | null {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)
  if (!m) return null
  const title = decodeEntities(m[1]).replace(/\s+/g, ' ').trim()
  if (!title) return null
  return title.length > 80 ? `${title.slice(0, 79)}…` : title
}

/** Ответ прокси-сервера, а не страницы: показывать его как «веб-панель» незачем. */
function isProxyReply(r: HttpReply): boolean {
  return r.status === 407 || 'proxy-authenticate' in r.headers || /squid|3proxy|tinyproxy|privoxy/i.test(r.headers.server ?? '')
}

/** Обычный HTTP пришёл на порт HTTPS — сервер так и говорит. */
function wantsTls(r: HttpReply): boolean {
  return r.status === 400 && /https|ssl|tls/i.test(r.body)
}

// ---------- проверка одного порта ----------

/** Открыть канал до адреса на сервере. */
export type Opener = (host: string, port: number) => Promise<Duplex>

type Exchange = { kind: 'reply'; data: Buffer } | { kind: 'banner' } | { kind: 'none' }

/** Отправить запрос и собрать ответ (до MAX_BODY или конца). Для открытого текста — сначала послушать. */
function exchange(stream: Duplex, request: string, listenFirst: boolean): Promise<Exchange> {
  return new Promise<Exchange>((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let sent = false
    let done = false
    const finish = (result: Exchange) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(bannerTimer)
      stream.destroy()
      resolve(result)
    }
    const timer = setTimeout(() => finish(size ? { kind: 'reply', data: Buffer.concat(chunks) } : { kind: 'none' }), PROBE_TIMEOUT)
    const send = () => {
      if (sent || done) return
      sent = true
      stream.write(request)
    }
    const bannerTimer = listenFirst ? setTimeout(send, BANNER_WAIT) : setTimeout(send, 0)
    stream.on('data', (chunk: Buffer) => {
      if (!sent) return finish({ kind: 'banner' })
      chunks.push(chunk)
      size += chunk.length
      const text = Buffer.concat(chunks).toString('latin1')
      if (size >= MAX_BODY || /<\/title>/i.test(text) || (/\r?\n\r?\n/.test(text) && !/^HTTP\//.test(text))) {
        finish({ kind: 'reply', data: Buffer.concat(chunks) })
      }
    })
    stream.on('end', () => finish(size ? { kind: 'reply', data: Buffer.concat(chunks) } : { kind: 'none' }))
    stream.on('close', () => finish(size ? { kind: 'reply', data: Buffer.concat(chunks) } : { kind: 'none' }))
    stream.on('error', () => finish(size ? { kind: 'reply', data: Buffer.concat(chunks) } : { kind: 'none' }))
  })
}

function requestText(host: string, port: number, path: string): string {
  const h = host.includes(':') ? `[${host}]` : host
  return (
    `GET ${path} HTTP/1.0\r\nHost: ${h}:${port}\r\nUser-Agent: Mozilla/5.0 (Termion)\r\n` +
    'Accept: text/html,application/xhtml+xml,*/*;q=0.8\r\nConnection: close\r\n\r\n'
  )
}

/** Канал с TLS поверх (сертификат не проверяем: это проверка «отвечает ли», данных не передаём). */
function withTls(raw: Duplex, host: string): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    const sock = tls.connect({ socket: raw, rejectUnauthorized: false, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ['http/1.1'] })
    const timer = setTimeout(() => {
      sock.destroy()
      reject(new Error('timeout'))
    }, PROBE_TIMEOUT)
    sock.once('secureConnect', () => {
      clearTimeout(timer)
      resolve(sock)
    })
    sock.once('error', (err) => {
      clearTimeout(timer)
      raw.destroy()
      reject(err)
    })
  })
}

/** Один запрос: ответ HTTP, «сервер заговорил первым» или ничего. */
async function ask(open: Opener, host: string, port: number, secure: boolean, path: string): Promise<{ reply: HttpReply | null; banner: boolean; raw: Buffer | null }> {
  let stream: Duplex
  try {
    stream = await open(host, port)
    if (secure) stream = await withTls(stream, host)
  } catch {
    return { reply: null, banner: false, raw: null }
  }
  const res = await exchange(stream, requestText(host, port, path), !secure)
  if (res.kind === 'banner') return { reply: null, banner: true, raw: null }
  if (res.kind === 'none') return { reply: null, banner: false, raw: null }
  return { reply: parseHttpReply(res.data), banner: false, raw: res.data }
}

/** Перенаправление на этот же адрес (другой путь) — по нему стоит пройти за заголовком. */
function sameOriginPath(location: string, base: string): string | null {
  try {
    const target = new URL(location, base)
    const from = new URL(base)
    if (target.protocol !== from.protocol || target.port !== from.port) return null
    const loop = (h: string) => h === 'localhost' || isLoopback(h.replace(/^\[|\]$/g, ''))
    if (target.hostname !== from.hostname && !(loop(target.hostname) && loop(from.hostname))) return null
    return `${target.pathname}${target.search}`
  } catch {
    return null
  }
}

/** Проверить порт: веб-страница ли это, по http или https, и как называется. */
export async function probe(open: Opener, l: Listener): Promise<WebFound | null> {
  for (const host of l.hosts) {
    let secure = false
    let first = await ask(open, host, l.port, false, '/')
    if (first.banner) return null
    if (!first.reply || wantsTls(first.reply) || (first.raw && first.raw[0] === 0x15)) {
      const viaTls = await ask(open, host, l.port, true, '/')
      if (!viaTls.reply) {
        if (first.raw === null && !first.reply) continue // не соединились — пробуем другой адрес
        return null
      }
      first = viaTls
      secure = true
    }
    let reply = first.reply!
    if (isProxyReply(reply)) return null
    const scheme = secure ? 'https' : 'http'
    const shown = host.includes(':') ? `[${host}]` : host
    const base = `${scheme}://${shown}:${l.port}/`
    // Корень часто перенаправляет на /login — заголовок там.
    for (let hop = 0; hop < 2 && reply.status >= 300 && reply.status < 400 && reply.headers.location; hop++) {
      const path = sameOriginPath(reply.headers.location, base)
      if (!path) break
      const next = await ask(open, host, l.port, secure, path)
      if (!next.reply) break
      reply = next.reply
    }
    const url = new URL(base).href
    return {
      url,
      host,
      port: l.port,
      scheme,
      title: pageTitle(reply.body),
      process: l.process,
      server: reply.headers.server ? reply.headers.server.slice(0, 60) : null,
      status: reply.status,
      local: l.local
    }
  }
  return null
}

/** Выполнить задачи не больше чем по n одновременно. */
async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}

/** Найти веб-страницы на сервере. sshPort — порт SSH самого сервера (его не проверяем). */
export async function scanServer(client: Client, opts: { sshPort?: number } = {}): Promise<WebScanResult> {
  const refusedNote = 'Сервер не выполнил команду поиска — список портов узнать не удалось.'
  let res: Awaited<ReturnType<typeof run>>
  try {
    res = await run(client, 'sh -s', buildScanScript(), LIST_TIMEOUT)
  } catch (err) {
    // Сервер не даёт выполнять команды (например, разрешён только SFTP) — это не сбой связи.
    if (/unable to exec|channel open failure/i.test(String((err as Error)?.message ?? err))) return { found: [], other: 0, note: refusedNote }
    throw err
  }
  if (!res.out.includes(`${MARK}end`)) return { found: [], other: 0, note: refusedNote }
  const { listeners, skipped } = parseListeners(res.out, opts.sshPort ? [opts.sshPort] : [])
  if (!listeners.length && !skipped) return { found: [], other: 0, note: 'На сервере не нашлось ни одного открытого порта (или их не видно без прав администратора).' }
  const open: Opener = (host, port) =>
    new Promise<Duplex>((resolve, reject) => {
      try {
        client.forwardOut('127.0.0.1', 0, host, port, (err, ch) => (err ? reject(err) : resolve(ch)))
      } catch (err) {
        reject(err)
      }
    })
  const list = listeners.slice(0, MAX_PROBES)
  const results = await pool(list, PARALLEL, (l) => probe(open, l).catch(() => null))
  const found = results.filter((r): r is WebFound => !!r)
  // Сначала то, что видно только с сервера (панели), потом остальное; внутри — по порту.
  found.sort((a, b) => Number(b.local) - Number(a.local) || a.port - b.port)
  const note = listeners.length > MAX_PROBES ? `Проверены первые ${MAX_PROBES} портов из ${listeners.length}.` : null
  return { found, other: skipped + (list.length - found.length), note }
}
