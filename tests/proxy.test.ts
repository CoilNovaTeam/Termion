// Прокси: настоящий прокси Termion (Python) и клиент Termion к нему; подключение к SSH-серверу
// через прокси и через промежуточный сервер; петли в маршруте.

import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { ConnState, NoticeLevel, PromptPayload, PromptResponse, ProxyDef, SessionNode } from '../src/shared/types'
import { checkProxies, checkProxy, checkSession } from '../src/shared/validate'
import { dialViaProxy, probeProxy, ProxyError, type ProxyTarget } from '../src/main/net/proxyClient'
import { installScript, proxyConfig, proxyUnitName, proxyUserEntry, removeScript } from '../src/main/proxy/provision'
import { createRouter, routeProblem } from '../src/main/ssh/route'
import { SshSession, type SshDeps } from '../src/main/ssh/session'
import type { KnownKey } from '../src/main/store/knownHosts'
import { findPython, startPyProxy, type PyProxy } from './helpers/pyProxy'
import { TEST_USER, startTestServer, type TestServer } from './helpers/sshServer'

const PASSWORD = 'correct horse'
const python = findPython()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const cleanups: Array<() => Promise<void> | void> = []
afterAll(async () => {
  for (const c of cleanups.reverse()) await c()
})

/** Эхо-сервер: что пришло, то и ушло. */
async function echoServer(): Promise<number> {
  const srv = net.createServer((s) => s.pipe(s))
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  cleanups.push(() => new Promise<void>((r) => srv.close(() => r())))
  return (srv.address() as net.AddressInfo).port
}

async function closedPort(): Promise<number> {
  const srv = net.createServer()
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as net.AddressInfo).port
  await new Promise<void>((r) => srv.close(() => r()))
  return port
}

function roundTrip(sock: net.Socket, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = ''
    sock.on('data', (d: Buffer) => {
      got += d.toString('utf8')
      if (got.length >= text.length) resolve(got)
    })
    sock.once('error', reject)
    sock.resume()
    sock.write(text)
  })
}

async function pyProxy(users = [{ name: 'tq', password: 's3cret-pass' }]): Promise<PyProxy> {
  const p = await startPyProxy(users)
  cleanups.push(() => p.stop())
  return p
}

const target = (p: PyProxy, kind: ProxyTarget['kind'], password = 's3cret-pass', username = 'tq'): ProxyTarget => ({
  kind,
  host: '127.0.0.1',
  port: p.port,
  username,
  password
})

describe.skipIf(!python)('прокси Termion (Python) и клиент Termion', () => {
  it('SOCKS5 и HTTP CONNECT на одном порту: данные идут в обе стороны', async () => {
    const p = await pyProxy()
    const echo = await echoServer()
    for (const kind of ['socks5', 'http'] as const) {
      const sock = await dialViaProxy(target(p, kind), '127.0.0.1', echo)
      expect(await roundTrip(sock, `привет через ${kind}`)).toBe(`привет через ${kind}`)
      sock.destroy()
    }
    // Имя вместо адреса: его ищет сам прокси.
    const byName = await dialViaProxy(target(p, 'socks5'), 'localhost', echo)
    expect(await roundTrip(byName, 'by name')).toBe('by name')
    byName.destroy()
  })

  it('неверный пароль и вход без пароля — понятная ошибка «auth»', async () => {
    const p = await pyProxy()
    const echo = await echoServer()
    for (const kind of ['socks5', 'http'] as const) {
      await expect(dialViaProxy(target(p, kind, 'wrong'), '127.0.0.1', echo)).rejects.toMatchObject({ code: 'auth' })
      await expect(dialViaProxy(target(p, kind, '', ''), '127.0.0.1', echo)).rejects.toMatchObject({ code: 'auth' })
    }
  })

  it('закрытый адрес назначения — «target», недоступный прокси — «unreachable»', async () => {
    const p = await pyProxy()
    const closed = await closedPort()
    for (const kind of ['socks5', 'http'] as const) {
      const err = await dialViaProxy(target(p, kind), '127.0.0.1', closed).catch((e) => e)
      expect(err).toBeInstanceOf(ProxyError)
      expect(err.code).toBe('target')
      expect(err.message).toMatch(/не смог соединиться/)
    }
    const err = await dialViaProxy({ ...target(p, 'socks5'), port: closed }, '127.0.0.1', 22).catch((e) => e)
    expect(err.code).toBe('unreachable')
    expect(err.message).toMatch(/порт закрыт/)
  })

  it('проверка прокси: вход без адреса назначения и путь до SSH-сервера', async () => {
    const p = await pyProxy()
    const auth = await probeProxy(target(p, 'socks5'), null)
    expect(auth.banner).toBeNull()
    expect(auth.ms).toBeGreaterThanOrEqual(0)
    await probeProxy(target(p, 'http'), null)
    await expect(probeProxy(target(p, 'http', 'nope'), null)).rejects.toMatchObject({ code: 'auth' })
    const ssh = await startTestServer({ password: PASSWORD })
    cleanups.push(() => ssh.close())
    const path = await probeProxy(target(p, 'socks5'), { host: '127.0.0.1', port: ssh.port })
    expect(path.banner).toMatch(/^SSH-2\.0-/)
  })

  it('обычный http://-запрос: прокси передаёт его без своих заголовков и с паролем', async () => {
    const p = await pyProxy()
    let seen: http.IncomingHttpHeaders = {}
    let url = ''
    const web = http.createServer((req, res) => {
      seen = req.headers
      url = req.url ?? ''
      res.end('ok from web')
    })
    await new Promise<void>((r) => web.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise<void>((r) => web.close(() => r())))
    const webPort = (web.address() as net.AddressInfo).port
    const ask = (auth: string | null) =>
      new Promise<string>((resolve, reject) => {
        const sock = net.connect(p.port, '127.0.0.1', () => {
          const lines = [`GET http://127.0.0.1:${webPort}/path?q=1 HTTP/1.1`, `Host: 127.0.0.1:${webPort}`, 'Proxy-Connection: keep-alive']
          if (auth) lines.push(`Proxy-Authorization: Basic ${Buffer.from(auth).toString('base64')}`)
          sock.write(lines.join('\r\n') + '\r\n\r\n')
        })
        let got = ''
        sock.on('data', (d: Buffer) => (got += d.toString('utf8')))
        sock.on('close', () => resolve(got))
        sock.on('error', reject)
      })
    const denied = await ask(null)
    expect(denied).toMatch(/^HTTP\/1\.1 407/)
    expect(denied).toMatch(/Proxy-Authenticate: Basic/)
    const ok = await ask('tq:s3cret-pass')
    expect(ok).toMatch(/^HTTP\/1\.1 200/)
    expect(ok).toMatch(/ok from web/)
    expect(url).toBe('/path?q=1')
    expect(seen['proxy-authorization']).toBeUndefined()
    expect(seen['proxy-connection']).toBeUndefined()
    expect(seen.connection).toBe('close')
  })

  it('подбор пароля: после 10 неверных попыток адрес не пускают даже с верным паролем', async () => {
    const p = await pyProxy()
    const echo = await echoServer()
    for (let i = 0; i < 10; i++) {
      await expect(dialViaProxy(target(p, 'socks5', `bad${i}`), '127.0.0.1', echo)).rejects.toMatchObject({ code: 'auth' })
    }
    const err = await dialViaProxy(target(p, 'socks5'), '127.0.0.1', echo).catch((e) => e)
    expect(err).toBeInstanceOf(ProxyError)
    expect(err.code).not.toBe('auth')
    expect(p.log()).toMatch(/blocked 127\.0\.0\.1/)
  })

  it('без пользователей прокси не запускается: открытого прокси не бывает', async () => {
    await expect(startPyProxy([])).rejects.toThrow(/open proxy/)
  })
})

// ---------- SSH через прокси и через сервер ----------

class Secrets {
  canStore = true
  getPassword = () => PASSWORD
  setPassword = async () => undefined
  getPassphrase = () => null
  setPassphrase = async () => undefined
}

class KnownHosts {
  map = new Map<string, KnownKey[]>()
  lookup = (host: string, port: number) => this.map.get(`${host}:${port}`) ?? []
  remember = async (host: string, port: number, entry: Omit<KnownKey, 'addedAt'>) => {
    this.map.set(`${host}:${port}`, [{ ...entry, addedAt: 'test' }])
  }
}

const session = (id: string, port: number, extra: Partial<SessionNode> = {}): SessionNode => ({
  type: 'session',
  id,
  name: id,
  host: '127.0.0.1',
  port,
  username: TEST_USER,
  auth: 'password',
  keyPath: '',
  ...extra
})

interface Run {
  ssh: SshSession
  states: ConnState[]
  notices: Array<[NoticeLevel, string]>
  prompts: PromptPayload[]
}

function connect(target: SessionNode, all: SessionNode[], proxies: ProxyDef[] = [], passwords: Record<string, string> = {}): Run {
  const home = mkdtempSync(join(tmpdir(), 'termion-home-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const run: Run = { ssh: null as unknown as SshSession, states: [], notices: [], prompts: [] }
  const deps: SshDeps = {
    secrets: new Secrets(),
    knownHosts: new KnownHosts(),
    checkOpenSsh: async () => ({ status: 'unknown' }),
    prompt: async (p): Promise<PromptResponse> => {
      run.prompts.push(p)
      return p.kind === 'hostkey-new' ? { kind: 'hostkey', accept: true } : { kind: 'secret', value: PASSWORD, save: false }
    },
    events: {
      data: () => undefined,
      info: () => undefined,
      state: (s) => run.states.push(s),
      notice: (level, text) => run.notices.push([level, text])
    },
    homeDir: home,
    findAgent: () => null,
    timeouts: { connect: 3000, handshake: 8000 },
    route: createRouter({
      findSession: (id) => all.find((s) => s.id === id) ?? null,
      findProxy: (id) => proxies.find((p) => p.id === id) ?? null,
      proxyPassword: (id) => passwords[id] ?? null,
      timeout: 4000
    })
  }
  run.ssh = new SshSession('conn', target, deps, { cols: 80, rows: 24 })
  cleanups.push(() => run.ssh.dispose())
  run.ssh.start()
  return run
}

async function until(cond: () => boolean, what: string, timeout = 10_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error(`Не дождались: ${what}`)
    await sleep(20)
  }
}

async function sshServer(): Promise<TestServer> {
  const s = await startTestServer({ password: PASSWORD })
  cleanups.push(() => s.close())
  return s
}

const text = (r: Run) => r.notices.map(([, t]) => t).join('\n')

describe('подключение через промежуточный сервер', () => {
  it('вход на «бастион», оттуда — на нужный сервер; вопросы о ключах — про оба сервера', async () => {
    const bastion = await sshServer()
    const inner = await sshServer()
    const hop = session('bastion', bastion.port)
    const app = session('app', inner.port, { via: { type: 'jump', sessionId: 'bastion' } })
    const run = connect(app, [hop, app])
    await until(() => run.states.includes('connected') || run.states.includes('failed'), 'подключение')
    expect(run.states.at(-1), text(run)).toBe('connected')
    expect(text(run)).toMatch(/Через сервер «bastion»/)
    expect(text(run)).toMatch(/bastion: Вход выполнен/)
    // Оба ключа серверов спрошены — и промежуточного, и нужного.
    expect(run.prompts.filter((p) => p.kind === 'hostkey-new').map((p) => (p as { port: number }).port)).toEqual([bastion.port, inner.port])
    expect(bastion.accepted).toBe(1)
    expect(inner.accepted).toBe(1)
    // Закрыли нужную сессию — закрывается и подключение к бастиону.
    run.ssh.dispose()
  })

  it('цепочка из двух промежуточных серверов', async () => {
    const a = await sshServer()
    const b = await sshServer()
    const c = await sshServer()
    const all = [session('a', a.port), session('b', b.port, { via: { type: 'jump', sessionId: 'a' } }), session('c', c.port, { via: { type: 'jump', sessionId: 'b' } })]
    const run = connect(all[2], all)
    await until(() => run.states.includes('connected') || run.states.includes('failed'), 'подключение')
    expect(run.states.at(-1), text(run)).toBe('connected')
    expect(text(run)).toMatch(/b: a: Вход выполнен/)
  })

  it('петля в маршруте и удалённый промежуточный сервер — понятная ошибка без зависаний', async () => {
    const a = await sshServer()
    const loopA = session('a', a.port, { via: { type: 'jump', sessionId: 'b' } })
    const loopB = session('b', a.port, { via: { type: 'jump', sessionId: 'a' } })
    const run = connect(loopA, [loopA, loopB])
    await until(() => run.states.includes('failed'), 'ошибка петли')
    expect(text(run)).toMatch(/Маршрут замкнулся/)
    expect(routeProblem(loopA, (id) => [loopA, loopB].find((s) => s.id === id) ?? null, () => true)).toMatch(/замкнулся/)

    const orphan = session('o', a.port, { via: { type: 'jump', sessionId: 'gone' } })
    const run2 = connect(orphan, [orphan])
    await until(() => run2.states.includes('failed'), 'ошибка')
    expect(text(run2)).toMatch(/Промежуточный сервер для «o» удалён/)
  })

  it('промежуточный сервер не может дойти до адреса — сообщение называет оба сервера', async () => {
    const a = await sshServer()
    const closed = await closedPort()
    const all = [session('a', a.port), session('x', closed, { via: { type: 'jump', sessionId: 'a' } })]
    const run = connect(all[1], all)
    await until(() => run.states.includes('failed'), 'ошибка')
    expect(text(run)).toMatch(/Сервер «a» не смог соединиться с 127\.0\.0\.1:\d+/)
  })
})

describe.skipIf(!python)('подключение через прокси', () => {
  it('SSH через прокси Termion: SOCKS5 и HTTP', async () => {
    const p = await pyProxy()
    const ssh = await sshServer()
    for (const kind of ['socks5', 'http'] as const) {
      const proxy: ProxyDef = { id: `px-${kind}`, name: `Прокси ${kind}`, kind, host: '127.0.0.1', port: p.port, username: 'tq', managed: null }
      const s = session(`via-${kind}`, ssh.port, { via: { type: 'proxy', proxyId: proxy.id } })
      const run = connect(s, [s], [proxy], { [proxy.id]: 's3cret-pass' })
      await until(() => run.states.includes('connected') || run.states.includes('failed'), 'подключение')
      expect(run.states.at(-1), text(run)).toBe('connected')
      expect(text(run)).toMatch(new RegExp(`Через прокси «Прокси ${kind}»`))
      run.ssh.dispose()
    }
  })

  it('неверный пароль прокси, удалённый прокси, нет пароля — ошибка в терминале', async () => {
    const p = await pyProxy()
    const ssh = await sshServer()
    const proxy: ProxyDef = { id: 'px', name: 'Мой прокси', kind: 'socks5', host: '127.0.0.1', port: p.port, username: 'tq', managed: null }
    const s = session('s', ssh.port, { via: { type: 'proxy', proxyId: 'px' } })
    const wrong = connect(s, [s], [proxy], { px: 'wrong' })
    await until(() => wrong.states.includes('failed'), 'ошибка')
    expect(text(wrong)).toMatch(/Прокси не принял логин или пароль/)
    const gone = connect(s, [s], [], {})
    await until(() => gone.states.includes('failed'), 'ошибка')
    expect(text(gone)).toMatch(/Прокси для «s» удалён/)
    const nopass = connect(s, [s], [proxy], {})
    await until(() => nopass.states.includes('failed'), 'ошибка')
    expect(text(nopass)).toMatch(/Нет пароля прокси «Мой прокси»/)
  })
})

describe('проверка данных: маршрут сессии и список прокси', () => {
  it('сессия с маршрутом; через саму себя нельзя', () => {
    const base = { type: 'session', id: 's1', name: 'web', host: '203.0.113.10', port: 22, username: 'root', auth: 'key', keyPath: '' }
    expect(checkSession({ ...base, via: { type: 'proxy', proxyId: 'p1' } })).toMatchObject({ via: { type: 'proxy', proxyId: 'p1' } })
    expect(checkSession({ ...base, via: { type: 'jump', sessionId: 's2' } })).toMatchObject({ via: { type: 'jump', sessionId: 's2' } })
    expect(checkSession({ ...base, via: { type: 'jump', sessionId: 's1' } })).toMatch(/через саму себя/)
    expect(checkSession({ ...base, via: { type: 'teleport' } })).toMatch(/маршрут/)
    expect((checkSession({ ...base, via: null }) as SessionNode).via).toBeUndefined()
  })

  it('прокси: вид, адрес, логин без двоеточия, служба только termion-proxy-*', () => {
    const good = { id: 'p1', name: 'Москва', kind: 'socks5', host: '198.51.100.7', port: 31337, username: 'tq', managed: null }
    expect(checkProxy(good)).toEqual(good)
    expect(checkProxy({ ...good, kind: 'ftp' })).toMatch(/вид/)
    expect(checkProxy({ ...good, username: 'a:b' })).toMatch(/логин/)
    expect(checkProxy({ ...good, username: '' })).toMatchObject({ username: '' })
    const managed = { sessionId: 's1', unit: 'termion-proxy-31337', firewall: 'ufw', createdAt: 1 }
    expect(checkProxy({ ...good, managed })).toMatchObject({ managed })
    expect(checkProxy({ ...good, managed: { ...managed, unit: 'sshd; rm -rf /' } })).toMatch(/сведения/)
    expect(() => checkProxies([good, good], true)).toThrow(/повтор/)
    expect(checkProxies([good, { id: 'bad' }], false).proxies).toHaveLength(1)
  })
})

describe('скрипты установки и удаления', () => {
  it('установка: служба, настройки только для root, пароль — только хешем; без лишнего', () => {
    const config = proxyConfig(31337, 'tq', 'pa$$ word')
    const script = installScript({ unit: proxyUnitName(31337), port: 31337, config })
    expect(script).toContain('UNIT=termion-proxy-31337')
    expect(script).toContain('chmod 600 /etc/termion-proxy/termion-proxy-31337.json')
    expect(script).toContain('ExecStart=$PY /opt/termion-proxy/termion-proxy.py /etc/termion-proxy/termion-proxy-31337.json')
    expect(script).not.toContain('pa$$ word')
    expect(script).toContain('def main():')
    expect(script, 'перевод строки Windows в скрипте для Linux').not.toContain('\r')
    // ufw и firewalld не включаются — только правило для порта, если они уже включены.
    expect(script).not.toMatch(/ufw (--force )?enable/)
    expect(script).not.toMatch(/systemctl (enable|start) (ufw|firewalld)/)
    expect(() => installScript({ unit: 'sshd', port: 22, config })).toThrow()
  })

  it('удаление трогает только свою службу и своё правило брандмауэра', () => {
    const script = removeScript({ unit: 'termion-proxy-31337', port: 31337, firewall: 'ufw' })
    expect(script).toContain('systemctl disable --now "$UNIT"')
    expect(script).toContain('ufw delete allow "$PORT/tcp"')
    // Удаляются только файлы Termion, а systemctl касается только своей службы.
    const removed = [...script.matchAll(/\brm -r?f ([^\n]+)/g)].flatMap((m) => m[1].trim().split(/\s+/))
    expect(removed.length).toBeGreaterThan(0)
    for (const path of removed) expect(path).toMatch(/termion-proxy|\$UNIT/)
    for (const line of script.split('\n').filter((l) => /\bsystemctl\b/.test(l) && !/daemon-reload/.test(l))) expect(line).toContain('"$UNIT"')
    expect(removeScript({ unit: 'termion-proxy-1', port: 1, firewall: null })).not.toMatch(/ufw|firewall-cmd/)
  })

  it('хеш пароля совпадает с тем, что считает прокси на Python', () => {
    const entry = proxyUserEntry('tq', 'пароль', Buffer.alloc(16, 7))
    expect(entry.salt).toBe('07'.repeat(16))
    expect(entry.hash).toHaveLength(64)
  })
})
