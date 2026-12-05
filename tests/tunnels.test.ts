// Туннели: -L, -R и SOCKS5 через настоящий SSH-сервер на 127.0.0.1, ошибки и освобождение портов.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { IPC } from '../src/shared/ipc'
import type { PromptPayload, SessionNode, SshTunnelEvent, Tunnel } from '../src/shared/types'
import { ConnectionManager, type Owner } from '../src/main/ssh/manager'
import { parseSocksGreeting, parseSocksRequest, SOCKS, socksReply } from '../src/main/ssh/tunnels'
import { TEST_USER, startTestServer, type TestServer } from './helpers/sshServer'

const PASSWORD = 'correct horse'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, what: string, timeout = 5000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error(`Не дождались: ${what}`)
    await sleep(10)
  }
}

/** Свободный порт на 127.0.0.1 (занимаем и сразу отпускаем). */
async function freePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as net.AddressInfo).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

/** Можно ли подключиться к порту на 127.0.0.1. */
function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1')
    sock.once('connect', () => {
      sock.destroy()
      resolve(true)
    })
    sock.once('error', () => resolve(false))
  })
}

/** Отправить строку и дождаться, пока вернётся столько же байт. */
function roundTrip(sock: net.Socket, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = ''
    const onData = (d: Buffer) => {
      got += d.toString('utf8')
      if (Buffer.byteLength(got) >= Buffer.byteLength(text)) {
        sock.removeListener('data', onData)
        resolve(got)
      }
    }
    sock.on('data', onData)
    sock.once('error', reject)
    sock.write(text)
  })
}

function connectTo(port: number, host = '127.0.0.1'): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, host)
    sock.once('connect', () => resolve(sock))
    sock.once('error', reject)
  })
}

/** Прочитать ровно n байт из сокета. */
function readBytes(sock: net.Socket, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0)
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      if (buf.length >= n) {
        sock.removeListener('data', onData)
        if (buf.length > n) sock.unshift(buf.subarray(n))
        resolve(buf.subarray(0, n))
      }
    }
    sock.on('data', onData)
    sock.once('error', reject)
  })
}

// ---------- окружение: эхо-сервер, SSH-сервер, менеджер ----------

let echo: net.Server
let echoPort: number
let srv: TestServer
const homes: string[] = []
const sockets: net.Socket[] = []

beforeAll(async () => {
  echo = net.createServer((sock) => {
    sock.on('error', () => undefined)
    sock.pipe(sock)
  })
  await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', () => resolve()))
  echoPort = (echo.address() as net.AddressInfo).port
  srv = await startTestServer({ password: PASSWORD })
})

afterAll(async () => {
  for (const s of sockets) s.destroy()
  await srv?.close()
  await new Promise<void>((resolve) => echo.close(() => resolve()))
  for (const dir of homes) rmSync(dir, { recursive: true, force: true })
})

interface Harness {
  manager: ConnectionManager
  session: SessionNode
  events: SshTunnelEvent[]
  states: string[]
  connId: string
  /** Последнее состояние туннеля по событиям. */
  status(id: string): SshTunnelEvent['status'] | undefined
}

const managers: ConnectionManager[] = []
afterEach(() => {
  for (const m of managers.splice(0)) m.disposeAll()
})

let seq = 0

async function connect(tunnels: Tunnel[]): Promise<Harness> {
  const home = mkdtempSync(join(tmpdir(), 'termion-tunnels-'))
  mkdirSync(join(home, '.ssh'))
  homes.push(home)
  const session: SessionNode = {
    type: 'session',
    id: 'sess1',
    name: 'test',
    host: '127.0.0.1',
    port: srv.port,
    username: TEST_USER,
    auth: 'password',
    keyPath: '',
    tunnels
  }
  const h = { session, events: [], states: [], connId: `conn${++seq}` } as unknown as Harness
  const owner: Owner = {
    id: 1,
    isDestroyed: () => false,
    send: (channel, payload) => {
      if (channel === IPC.evSshTunnel) h.events.push(payload as SshTunnelEvent)
      if (channel === IPC.evSshState) h.states.push((payload as { state: string }).state)
      if (channel === IPC.evSshPrompt) {
        const p = payload as PromptPayload & { promptId: string }
        const answer = p.kind === 'password' ? { value: PASSWORD, save: false } : { accept: true }
        setImmediate(() => h.manager.respond(1, p.promptId, answer))
      }
    }
  }
  h.manager = new ConnectionManager({
    findSession: (id) => (id === h.session.id ? h.session : null),
    secrets: {
      canStore: false,
      getPassword: () => null,
      setPassword: async () => undefined,
      getPassphrase: () => null,
      setPassphrase: async () => undefined
    },
    knownHosts: { lookup: () => [], remember: async () => undefined },
    checkOpenSsh: async () => ({ status: 'unknown' }),
    homeDir: home,
    findAgent: () => null,
    timeouts: { connect: 3000, handshake: 8000 }
  })
  managers.push(h.manager)
  h.status = (id) => [...h.events].reverse().find((e) => e.status.id === id)?.status
  h.manager.connect(owner, h.connId, session.id, 80, 24)
  await waitFor(() => h.states.includes('connected'), 'входа на сервер')
  return h
}

const tunnel = (t: Partial<Tunnel> & Pick<Tunnel, 'id' | 'kind' | 'listenPort'>): Tunnel => ({
  name: '',
  host: '127.0.0.1',
  port: echoPort,
  auto: false,
  ...t
})

// ---------- SOCKS5: разбор ----------

describe('SOCKS5: разбор запросов', () => {
  it('приветствие: версия, способы входа, неполные данные', () => {
    expect(parseSocksGreeting(Buffer.from([5]))).toBeNull()
    expect(parseSocksGreeting(Buffer.from([5, 2, 0]))).toBeNull()
    expect(parseSocksGreeting(Buffer.from([5, 2, 2, 0]))).toEqual({ size: 4, noAuth: true })
    expect(parseSocksGreeting(Buffer.from([5, 1, 2]))).toEqual({ size: 3, noAuth: false })
    expect(parseSocksGreeting(Buffer.from([4, 1, 0]))).toBe('bad')
  })

  it('CONNECT по IPv4, имени и IPv6; другие команды и адреса — код отказа', () => {
    expect(parseSocksRequest(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0x1f]))).toBeNull()
    expect(parseSocksRequest(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0x1f, 0x90]))).toEqual({ size: 10, host: '127.0.0.1', port: 8080 })
    const name = Buffer.from('localhost')
    expect(parseSocksRequest(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([0, 80])]))).toEqual({
      size: 7 + name.length,
      host: 'localhost',
      port: 80
    })
    const v6 = Buffer.alloc(22)
    v6.set([5, 1, 0, 4])
    v6[19] = 1 // ::1
    v6.writeUInt16BE(443, 20)
    expect(parseSocksRequest(v6)).toEqual({ size: 22, host: '0:0:0:0:0:0:0:1', port: 443 })
    expect(parseSocksRequest(Buffer.from([5, 2, 0, 1, 127, 0, 0, 1, 0, 80]))).toEqual({ size: 10, reply: SOCKS.commandNotSupported })
    expect(parseSocksRequest(Buffer.from([5, 1, 0, 9, 0, 0]))).toMatchObject({ reply: SOCKS.addressNotSupported })
    expect(parseSocksRequest(Buffer.from([4, 1, 0, 1]))).toBe('bad')
    expect(socksReply(SOCKS.ok)).toEqual(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
  })
})

// ---------- туннели через сервер ----------

describe('туннели', () => {
  it('-L: порт на компьютере ведёт к адресу за сервером; после выключения порт закрыт', async () => {
    const port = await freePort()
    const h = await connect([tunnel({ id: 't-db', kind: 'local', listenPort: port })])
    await h.manager.tunnelStart(1, h.connId, 't-db')
    expect(h.status('t-db')).toMatchObject({ state: 'on' })
    expect(h.events.map((e) => e.status.state).slice(0, 2)).toEqual(['starting', 'on'])
    expect(h.manager.tunnels(1, h.connId)).toEqual([{ id: 't-db', state: 'on', open: 0 }])

    const sock = await connectTo(port)
    sockets.push(sock)
    expect(await roundTrip(sock, 'привет через туннель')).toBe('привет через туннель')
    // Повторное включение ничего не ломает.
    await h.manager.tunnelStart(1, h.connId, 't-db')
    await waitFor(() => h.status('t-db')?.open === 1, 'счётчика соединений')

    h.manager.tunnelStop(1, h.connId, 't-db')
    expect(h.status('t-db')).toEqual({ id: 't-db', state: 'off', open: 0 })
    expect(h.manager.tunnels(1, h.connId)).toEqual([])
    await waitFor(() => sock.destroyed, 'закрытия соединения')
    expect(await canConnect(port)).toBe(false)
  })

  it('SOCKS5: по IPv4 и по имени; неверный запрос получает отказ', async () => {
    const port = await freePort()
    const h = await connect([tunnel({ id: 't-socks', kind: 'socks', listenPort: port, host: '', port: 0 })])
    await h.manager.tunnelStart(1, h.connId, 't-socks')

    const viaSocks = async (request: Buffer): Promise<{ sock: net.Socket; reply: Buffer }> => {
      const sock = await connectTo(port)
      sockets.push(sock)
      sock.write(Buffer.from([5, 1, 0]))
      expect(await readBytes(sock, 2)).toEqual(Buffer.from([5, 0]))
      sock.write(request)
      return { sock, reply: await readBytes(sock, 10) }
    }
    const portBytes = [echoPort >> 8, echoPort & 255]

    const ipv4 = await viaSocks(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, ...portBytes]))
    expect(ipv4.reply[1]).toBe(SOCKS.ok)
    expect(await roundTrip(ipv4.sock, 'ipv4')).toBe('ipv4')

    const name = Buffer.from('localhost')
    const byName = await viaSocks(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from(portBytes)]))
    expect(byName.reply[1]).toBe(SOCKS.ok)
    expect(await roundTrip(byName.sock, 'по имени')).toBe('по имени')

    const bind = await viaSocks(Buffer.from([5, 2, 0, 1, 127, 0, 0, 1, ...portBytes]))
    expect(bind.reply[1]).toBe(SOCKS.commandNotSupported)

    // Порт, на котором никто не слушает: сервер не смог соединиться.
    const dead = await freePort()
    const refused = await viaSocks(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, dead >> 8, dead & 255]))
    expect(refused.reply[1]).not.toBe(SOCKS.ok)

    // Без способа «без пароля» прокси отказывает сразу.
    const noAuth = await connectTo(port)
    sockets.push(noAuth)
    noAuth.write(Buffer.from([5, 1, 2]))
    expect(await readBytes(noAuth, 2)).toEqual(Buffer.from([5, 0xff]))
  })

  it('-R: порт на сервере ведёт к адресу на компьютере', async () => {
    const port = await freePort()
    const h = await connect([tunnel({ id: 't-back', kind: 'remote', listenPort: port })])
    await h.manager.tunnelStart(1, h.connId, 't-back')
    expect(h.status('t-back')).toMatchObject({ state: 'on' })

    // «Сервер» живёт на этом же компьютере: его порт — тот самый listenPort.
    const sock = await connectTo(port)
    sockets.push(sock)
    expect(await roundTrip(sock, 'обратно')).toBe('обратно')

    h.manager.tunnelStop(1, h.connId, 't-back')
    await waitFor(() => sock.destroyed, 'закрытия соединения')
    await waitFor(() => h.status('t-back')?.state === 'off', 'выключения')
    // Сервер перестаёт слушать порт после отмены.
    let closed = false
    for (let i = 0; i < 50 && !closed; i++) {
      closed = !(await canConnect(port))
      if (!closed) await sleep(20)
    }
    expect(closed).toBe(true)
  })

  it('ошибки: порт занят, туннеля нет в сессии, сервер отказал в -R', async () => {
    const busy = net.createServer()
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', () => resolve()))
    const busyPort = (busy.address() as net.AddressInfo).port
    try {
      const h = await connect([
        tunnel({ id: 't-busy', kind: 'local', listenPort: busyPort }),
        tunnel({ id: 't-rbusy', kind: 'remote', listenPort: busyPort })
      ])
      await expect(h.manager.tunnelStart(1, h.connId, 't-busy')).rejects.toThrow(`Порт ${busyPort} на компьютере уже занят`)
      expect(h.status('t-busy')).toEqual({ id: 't-busy', state: 'error', error: `Порт ${busyPort} на компьютере уже занят`, open: 0 })
      expect(h.manager.tunnels(1, h.connId)).toMatchObject([{ id: 't-busy', state: 'error' }])

      await expect(h.manager.tunnelStart(1, h.connId, 't-rbusy')).rejects.toThrow(`Сервер не разрешил проброс порта ${busyPort}`)
      expect(h.status('t-rbusy')).toMatchObject({ state: 'error' })

      await expect(h.manager.tunnelStart(1, h.connId, 't-gone')).rejects.toThrow(/не найден/)
      await expect(h.manager.tunnelStart(1, h.connId, 'плохой id')).rejects.toThrow(/Некорректный/)
      await expect(h.manager.tunnelStart(2, h.connId, 't-busy')).rejects.toThrow(/Нет подключения/) // чужое окно

      // Порт освободился — тот же туннель включается заново.
      await new Promise<void>((resolve) => busy.close(() => resolve()))
      await h.manager.tunnelStart(1, h.connId, 't-busy')
      expect(h.status('t-busy')).toMatchObject({ state: 'on' })
      // Выключить упавший тоже можно — он пропадает из списка.
      h.manager.tunnelStop(1, h.connId, 't-rbusy')
      expect(h.manager.tunnels(1, h.connId).map((t) => t.id)).toEqual(['t-busy'])
    } finally {
      busy.close()
    }
  })

  it('«включать сразу» запускаются после входа, отключение освобождает порты', async () => {
    const [p1, p2, p3] = [await freePort(), await freePort(), await freePort()]
    const h = await connect([
      tunnel({ id: 't-auto', kind: 'local', listenPort: p1, auto: true }),
      tunnel({ id: 't-socks', kind: 'socks', listenPort: p2, host: '', port: 0, auto: true }),
      tunnel({ id: 't-manual', kind: 'local', listenPort: p3 })
    ])
    await waitFor(() => h.status('t-auto')?.state === 'on' && h.status('t-socks')?.state === 'on', 'автозапуска')
    expect(h.status('t-manual')).toBeUndefined()
    expect(await canConnect(p3)).toBe(false)

    const sock = await connectTo(p1)
    sockets.push(sock)
    expect(await roundTrip(sock, 'auto')).toBe('auto')

    h.manager.disconnect(1, h.connId)
    await waitFor(() => sock.destroyed, 'закрытия соединения')
    expect(h.status('t-auto')).toMatchObject({ state: 'off' })
    expect(h.status('t-socks')).toMatchObject({ state: 'off' })
    expect(await canConnect(p1)).toBe(false)
    expect(await canConnect(p2)).toBe(false)
    await expect(h.manager.tunnelStart(1, h.connId, 't-auto')).rejects.toThrow(/Нет подключения/)
  })
})
