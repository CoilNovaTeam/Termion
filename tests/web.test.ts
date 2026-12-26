// Веб-панели серверов: адреса, сохранённые страницы, поиск страниц на сервере и путь страниц
// через SSH (SOCKS5 и простой порт). Сервер — тестовый, страницы — настоящие HTTP-серверы на
// 127.0.0.1 этого компьютера (тестовый сервер ведёт direct-tcpip туда). Данные выдуманные.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { Client } from 'ssh2'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: {}, session: {}, shell: {} }))

import { checkSession, checkWebLink, LIMITS } from '../src/shared/validate'
import { isInnerHost, normalizeWebUrl, parseWebAddress, swapScheme, webLabel, webTarget } from '../src/shared/web'
import { classifyFailure, describeProblem, PanelProxy } from '../src/main/web/proxy'
import { decodeEntities, pageTitle, parseHttpReply, parseListeners, probe, procAddress, scanServer, splitAddress, type Opener } from '../src/main/web/scan'
import { isForwardedKey, partitionOf, plainUserAgent, removeStalePartitions } from '../src/main/web/panels'
import { startTestServer, TEST_USER, type TestServer } from './helpers/sshServer'

const PASSWORD = 'web-test-pass'

function connect(port: number): Promise<Client> {
  return new Promise((resolve, reject) => {
    const c = new Client()
    c.on('ready', () => resolve(c))
      .on('error', reject)
      .connect({ host: '127.0.0.1', port, username: TEST_USER, password: PASSWORD, readyTimeout: 5000 })
  })
}

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)))
}

function close(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

/** Свободный порт, на котором никто не слушает. */
async function closedPort(): Promise<number> {
  const s = net.createServer()
  const port = await listen(s)
  await close(s)
  return port
}

/** Страница с заголовком; «/» перенаправляет на «/login», если redirect. */
function page(title: string, opts: { redirect?: boolean; status?: number; headers?: Record<string, string> } = {}): http.Server {
  return http.createServer((req, res) => {
    if (opts.redirect && req.url === '/') {
      res.writeHead(302, { Location: '/login' })
      return res.end()
    }
    res.writeHead(opts.status ?? 200, { 'Content-Type': 'text/html; charset=utf-8', Server: 'demo-web', ...opts.headers })
    res.end(`<!doctype html><html><head><title>${title}</title></head><body>${req.headers.host} ${req.url}</body></html>`)
  })
}

/** «Сервер, который говорит первым» — как SSH или почта. */
function banner(): net.Server {
  return net.createServer((sock) => {
    sock.on('error', () => undefined)
    sock.write('SSH-2.0-OpenSSH_9.6 demo\r\n')
  })
}

/** Канал до адреса — прямо с компьютера (для проверки probe без SSH). */
const direct: Opener = (host, port) =>
  new Promise<Duplex>((resolve, reject) => {
    const sock = net.connect(port, host)
    sock.once('connect', () => resolve(sock))
    sock.once('error', reject)
  })

/** Клиент SOCKS5: CONNECT к адресу через прокси. Ответ — сокет и код ответа прокси. */
function socksConnect(proxyPort: number, host: string, port: number): Promise<{ sock: net.Socket; code: number }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1')
    let buf = Buffer.alloc(0)
    let stage = 0
    sock.on('error', reject)
    sock.on('data', function onData(chunk: Buffer) {
      buf = Buffer.concat([buf, chunk])
      if (stage === 0 && buf.length >= 2) {
        buf = buf.subarray(2)
        stage = 1
        const name = Buffer.from(host)
        sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]))
      }
      if (stage === 1 && buf.length >= 10) {
        sock.removeListener('data', onData)
        resolve({ sock, code: buf[1] })
      }
    })
    sock.once('close', () => (stage < 1 || buf.length < 10 ? resolve({ sock, code: buf[1] ?? -1 }) : undefined))
    sock.write(Buffer.from([5, 1, 0]))
  })
}

/** Отправить запрос HTTP по готовому каналу и прочитать ответ целиком. */
function httpOver(sock: net.Socket, host: string): Promise<string> {
  return new Promise((resolve) => {
    let text = ''
    sock.on('data', (d: Buffer) => (text += d.toString('utf8')))
    sock.on('close', () => resolve(text))
    sock.write(`GET /panel HTTP/1.0\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)
  })
}

function getText(port: number, path = '/'): Promise<string> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path }, (res) => {
        let text = ''
        res.on('data', (d: Buffer) => (text += d.toString('utf8')))
        res.on('end', () => resolve(text))
      })
      .on('error', reject)
  })
}

// ---------- адреса ----------

describe('адреса веб-панелей', () => {
  it('как пишет человек: порт, :порт, адрес с путём, IPv6, https', () => {
    expect(parseWebAddress('3000')).toBe('http://127.0.0.1:3000/')
    expect(parseWebAddress(':8080/admin')).toBe('http://127.0.0.1:8080/admin')
    expect(parseWebAddress('127.0.0.1:9000')).toBe('http://127.0.0.1:9000/')
    expect(parseWebAddress('localhost:8080/admin?x=1')).toBe('http://localhost:8080/admin?x=1')
    expect(parseWebAddress('[::1]:9000')).toBe('http://[::1]:9000/')
    expect(parseWebAddress('https://127.0.0.1:9443')).toBe('https://127.0.0.1:9443/')
    expect(parseWebAddress('  panel.internal  ')).toBe('http://panel.internal/')
  })

  it('чужие схемы, логин в адресе, мусор — не годятся', () => {
    expect(parseWebAddress('')).toBeNull()
    expect(parseWebAddress('ftp://127.0.0.1/')).toBeNull()
    expect(parseWebAddress('file:///etc/passwd')).toBeNull()
    expect(parseWebAddress('javascript:alert(1)')).toBeNull()
    expect(parseWebAddress('http://user:pass@127.0.0.1:3000/')).toBeNull()
    expect(parseWebAddress('99999')).toBeNull()
    expect(normalizeWebUrl('http://127.0.0.1:3000/\n')).toBe('http://127.0.0.1:3000/')
    expect(normalizeWebUrl('http://127.0.0.1:3000/\u0007')).toBeNull()
    expect(normalizeWebUrl(`http://127.0.0.1/${'a'.repeat(3000)}`)).toBeNull()
    expect(normalizeWebUrl(42)).toBeNull()
  })

  it('цель, подпись и смена схемы', () => {
    expect(webTarget('http://127.0.0.1:3000/x')).toEqual({ host: '127.0.0.1', port: 3000, https: false })
    expect(webTarget('https://panel.internal/')).toEqual({ host: 'panel.internal', port: 443, https: true })
    expect(webTarget('http://[::1]:9000/')).toEqual({ host: '::1', port: 9000, https: false })
    expect(webTarget('ftp://x/')).toBeNull()
    expect(webLabel('http://127.0.0.1:3000/')).toBe('127.0.0.1:3000')
    expect(webLabel('http://127.0.0.1:3000/admin?a=1')).toBe('127.0.0.1:3000/admin?a=1')
    expect(webLabel('https://127.0.0.1:9443/')).toBe('https://127.0.0.1:9443')
    expect(swapScheme('http://127.0.0.1:9443/a')).toBe('https://127.0.0.1:9443/a')
    expect(swapScheme('https://127.0.0.1/')).toBe('http://127.0.0.1/')
  })

  it('внутренние адреса (сертификат не проверяется) и внешние', () => {
    for (const h of ['localhost', '127.0.0.1', '10.0.0.5', '172.20.1.1', '192.168.1.10', '100.64.0.1', '169.254.1.1', '[::1]', 'fd00::1', 'monitor', 'db.local', 'panel.internal', 'nas.home.arpa'])
      expect(isInnerHost(h), h).toBe(true)
    for (const h of ['203.0.113.10', '198.51.100.7', '172.32.0.1', 'example.invalid', 'demo.example.com', '2001:db8::1', ''])
      expect(isInnerHost(h), h).toBe(false)
  })
})

describe('сохранённые страницы в сессии', () => {
  const base = { type: 'session', id: 'web-s1', name: 'demo', host: '192.0.2.10', port: 22, username: 'root', auth: 'password', keyPath: '' }

  it('запись проверяется: название, адрес, идентификатор', () => {
    expect(checkWebLink({ id: 'l1', name: ' Панель ', url: 'http://127.0.0.1:3000' })).toEqual({ id: 'l1', name: 'Панель', url: 'http://127.0.0.1:3000/' })
    expect(checkWebLink({ id: 'l1', name: '', url: 'http://127.0.0.1:3000' })).toBe('некорректное название')
    expect(checkWebLink({ id: 'l1', name: 'x', url: 'ftp://127.0.0.1' })).toBe('некорректный адрес')
    expect(checkWebLink({ id: '../x', name: 'x', url: 'http://127.0.0.1' })).toBe('некорректный идентификатор')
  })

  it('список в сессии: повторы и лишнее отвергаются, пустой не хранится', () => {
    const ok = checkSession({ ...base, web: [{ id: 'l1', name: 'Панель', url: 'http://127.0.0.1:3000/' }] })
    expect(typeof ok === 'object' && ok.web).toEqual([{ id: 'l1', name: 'Панель', url: 'http://127.0.0.1:3000/' }])
    const empty = checkSession({ ...base, web: [] })
    expect(typeof empty === 'object' && 'web' in empty).toBe(false)
    expect(checkSession({ ...base, web: [{ id: 'l1', name: 'a', url: 'http://127.0.0.1/' }, { id: 'l1', name: 'b', url: 'http://127.0.0.1/' }] })).toBe(
      'веб-панель: повтор идентификатора'
    )
    expect(checkSession({ ...base, web: [{ id: 'l1', name: 'a', url: 'mailto:x' }] })).toBe('веб-панель: некорректный адрес')
    const many = Array.from({ length: LIMITS.webLinks + 1 }, (_, i) => ({ id: `l${i}`, name: `p${i}`, url: `http://127.0.0.1:${3000 + i}/` }))
    expect(checkSession({ ...base, web: many })).toBe('некорректный список веб-панелей')
    expect(checkSession({ ...base, web: 'x' })).toBe('некорректный список веб-панелей')
  })
})

// ---------- поиск: разбор ----------

const SS = [
  'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
  'LISTEN 0      4096       127.0.0.1:3000       0.0.0.0:*     users:(("node",pid=812,fd=21))',
  'LISTEN 0      511          0.0.0.0:80         0.0.0.0:*     users:(("nginx",pid=700,fd=6),("nginx",pid=701,fd=6))',
  'LISTEN 0      511             [::]:80            [::]:*     users:(("nginx",pid=700,fd=7))',
  'LISTEN 0      128          0.0.0.0:22         0.0.0.0:*     users:(("sshd",pid=600,fd=3))',
  'LISTEN 0      128          0.0.0.0:2222       0.0.0.0:*     users:(("sshd",pid=601,fd=3))',
  'LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*     users:(("systemd-resolve",pid=500,fd=14))',
  'LISTEN 0      4096       127.0.0.1:5432       0.0.0.0:*',
  'LISTEN 0      4096           [::1]:9090          [::]:*',
  'LISTEN 0      4096               *:9100             *:*',
  'LISTEN 0      4096            [::]:8443          [::]:*',
  'LISTEN 0      4096  [fe80::1%eth0]:7000          [::]:*',
  'LISTEN 0      4096       10.0.0.5:8081       0.0.0.0:*'
].join('\n')

describe('поиск страниц: что слушает сервер', () => {
  it('адреса из ss и из /proc/net/tcp', () => {
    expect(splitAddress('127.0.0.1:3000')).toEqual({ host: '127.0.0.1', port: 3000 })
    expect(splitAddress('[::1]:9090')).toEqual({ host: '::1', port: 9090 })
    expect(splitAddress('127.0.0.53%lo:53')).toEqual({ host: '127.0.0.53', port: 53 })
    expect(splitAddress('*:80')).toEqual({ host: '*', port: 80 })
    expect(splitAddress('x:0')).toBeNull()
    expect(procAddress('0100007F')).toBe('127.0.0.1')
    expect(procAddress('00000000')).toBe('0.0.0.0')
    expect(procAddress('00000000000000000000000001000000')).toBe('::1')
    expect(procAddress('00000000000000000000000000000000')).toBe('::')
    expect(procAddress('0000000000000000FFFF00000100007F')).toBe('::ffff:127.0.0.1')
    expect(procAddress('abc')).toBeNull()
  })

  it('ss: по одному месту на порт, служебное и SSH пропущены, видно «только на сервере»', () => {
    const out = `@@TWEB:ss\n${SS}\n@@TWEB:proc\n\n@@TWEB:end\n`
    const { listeners, skipped } = parseListeners(out, [2222])
    expect(listeners).toEqual([
      { hosts: ['127.0.0.1'], port: 80, local: false, process: 'nginx' },
      { hosts: ['127.0.0.1'], port: 3000, local: true, process: 'node' },
      { hosts: ['127.0.0.1', '::1'], port: 8443, local: false, process: null },
      { hosts: ['10.0.0.5'], port: 8081, local: false, process: null },
      { hosts: ['::1'], port: 9090, local: true, process: null },
      { hosts: ['127.0.0.1'], port: 9100, local: false, process: null }
    ].sort((a, b) => a.port - b.port))
    // 22 (sshd), 2222 (порт SSH этого сервера), 53 (DNS), 5432 (база данных); fe80 — не для браузера.
    expect(skipped).toBe(4)
  })

  it('без ss — /proc/net/tcp и tcp6 (только LISTEN)', () => {
    const proc = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1',
      '   1: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1',
      '   2: 0100007F:0BB8 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 0 1',
      '  sl  local_address                         remote_address                        st',
      '   0: 00000000000000000000000001000000:2382 00000000000000000000000000000000:0000 0A 0 0 0 0 0 0 0'
    ].join('\n')
    const { listeners } = parseListeners(`@@TWEB:ss\n\n@@TWEB:proc\n${proc}\n@@TWEB:end\n`)
    expect(listeners).toEqual([
      { hosts: ['127.0.0.1'], port: 80, local: false, process: null },
      { hosts: ['127.0.0.1'], port: 3000, local: true, process: null },
      { hosts: ['::1'], port: 9090, local: true, process: null }
    ])
  })

  it('ответ HTTP, заголовок страницы, сущности', () => {
    const r = parseHttpReply(Buffer.from('HTTP/1.1 302 Found\r\nLocation: /login\r\nServer: demo\r\n\r\n'))
    expect(r).toEqual({ status: 302, headers: { location: '/login', server: 'demo' }, body: '' })
    expect(parseHttpReply(Buffer.from('SSH-2.0-OpenSSH_9.6\r\n'))).toBeNull()
    expect(parseHttpReply(Buffer.from('HTTP/1.0 200 OK\n\n<title>x</title>'))?.body).toBe('<title>x</title>')
    expect(pageTitle('<html><TITLE lang="ru">\n  Панель &amp; «мониторинг»  </TITLE>')).toBe('Панель & «мониторинг»')
    expect(pageTitle('<title></title>')).toBeNull()
    expect(pageTitle('нет заголовка')).toBeNull()
    expect(pageTitle(`<title>${'я'.repeat(200)}</title>`)?.length).toBe(80)
    expect(decodeEntities('&lt;a&gt; &#1055;&#x440;&quot; &nbsp;&unknown;')).toBe('<a> Пр"  &unknown;')
  })
})

// ---------- поиск: проверка портов ----------

describe('поиск страниц: проверка порта', () => {
  const servers: net.Server[] = []
  let plain = 0
  let login = 0
  let proxy407 = 0
  let talker = 0
  let closed = 0

  beforeAll(async () => {
    const add = async (s: net.Server) => {
      servers.push(s)
      return listen(s)
    }
    plain = await add(page('Demo &amp; panel'))
    login = await add(page('Вход в панель', { redirect: true }))
    proxy407 = await add(page('Proxy', { status: 407, headers: { 'Proxy-Authenticate': 'Basic realm="demo"' } }))
    talker = await add(banner())
    closed = await closedPort()
  })
  afterAll(async () => {
    await Promise.all(servers.map(close))
  })

  const at = (port: number, local = true) => ({ hosts: ['127.0.0.1'], port, local, process: 'demo-web' })

  it('страница: адрес, заголовок, программа, сервер', async () => {
    expect(await probe(direct, at(plain))).toEqual({
      url: `http://127.0.0.1:${plain}/`,
      host: '127.0.0.1',
      port: plain,
      scheme: 'http',
      title: 'Demo & panel',
      process: 'demo-web',
      server: 'demo-web',
      status: 200,
      local: true
    })
  })

  it('перенаправление на /login — заголовок берётся оттуда, адрес остаётся корнем', async () => {
    const f = await probe(direct, at(login))
    expect(f?.title).toBe('Вход в панель')
    expect(f?.url).toBe(`http://127.0.0.1:${login}/`)
  })

  it('прокси, «говорящий первым» сервер и закрытый порт — не страницы', async () => {
    expect(await probe(direct, at(proxy407))).toBeNull()
    expect(await probe(direct, at(talker))).toBeNull()
    expect(await probe(direct, at(closed))).toBeNull()
  })

  it('если первый адрес не отвечает — пробуется следующий', async () => {
    const f = await probe(direct, { hosts: ['127.0.0.2', '127.0.0.1'], port: plain, local: true, process: null })
    // На 127.0.0.2 никто не слушает — страница находится по второму адресу.
    expect(f?.title).toBe('Demo & panel')
  })
})

/** Самоподписанный сертификат для проверки HTTPS (нужен openssl; без него проверка пропускается). */
function selfSigned(): { key: string; cert: string } | null {
  try {
    const dir = mkdtempSync(join(tmpdir(), 'termion-web-tls-'))
    try {
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost'],
        { stdio: 'ignore', timeout: 20_000 }
      )
      return { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  } catch {
    return null
  }
}

const tlsPair = selfSigned()

describe.skipIf(!tlsPair)('поиск страниц: HTTPS', () => {
  let server: https.Server
  let port = 0
  beforeAll(async () => {
    server = https.createServer(tlsPair!, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<title>Secure panel</title>')
    })
    port = await listen(server)
  })
  afterAll(() => close(server))

  it('порт HTTPS распознаётся, сертификат не мешает', async () => {
    const f = await probe(direct, { hosts: ['127.0.0.1'], port, local: true, process: null })
    expect(f).toMatchObject({ scheme: 'https', url: `https://127.0.0.1:${port}/`, title: 'Secure panel' })
  })
})

// ---------- через тестовый SSH-сервер ----------

describe('через SSH: поиск и прокси страниц', () => {
  let ssh: TestServer
  let client: Client
  const servers: net.Server[] = []
  let panel = 0
  let site = 0
  let talker = 0
  let closed = 0

  beforeAll(async () => {
    const add = async (s: net.Server) => {
      servers.push(s)
      return listen(s)
    }
    panel = await add(page('Demo dashboard', { redirect: true }))
    site = await add(page('Demo site'))
    talker = await add(banner())
    closed = await closedPort()
    const ss = [
      'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
      `LISTEN 0 4096 127.0.0.1:${panel} 0.0.0.0:* users:(("demo-panel",pid=10,fd=3))`,
      `LISTEN 0 511 0.0.0.0:${site} 0.0.0.0:* users:(("nginx",pid=11,fd=6))`,
      `LISTEN 0 128 127.0.0.1:${talker} 0.0.0.0:*`,
      `LISTEN 0 128 127.0.0.1:${closed} 0.0.0.0:*`,
      'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))'
    ].join('\n')
    ssh = await startTestServer({ password: PASSWORD, webListen: { ss }, hosts: { 'panel.internal': '127.0.0.1' } })
    client = await connect(ssh.port)
  })
  afterAll(async () => {
    client?.end()
    await ssh?.close()
    await Promise.all(servers.map(close))
  })

  it('поиск: страницы сервера, сначала «только на сервере»; остальное посчитано', async () => {
    const res = await scanServer(client, { sshPort: 22 })
    expect(res.found.map((f) => [f.port, f.title, f.local, f.process])).toEqual([
      [panel, 'Demo dashboard', true, 'demo-panel'],
      [site, 'Demo site', false, 'nginx']
    ])
    // sshd пропущен сразу, «говорящий» и закрытый порт проверены и не подошли.
    expect(res.other).toBe(3)
    expect(res.note).toBeNull()
  })

  it('поиск на сервере без команд — понятная заметка', async () => {
    const denied = await startTestServer({ password: PASSWORD, denyExec: true })
    const c = await connect(denied.port)
    try {
      const res = await scanServer(c)
      expect(res.found).toEqual([])
      expect(res.note).toMatch(/не выполнил команду/)
    } finally {
      c.end()
      await denied.close()
    }
  })

  it('SOCKS5: страница открывается через сервер, Host остаётся адресом сервера; имена разрешает сервер', async () => {
    const proxy = new PanelProxy(() => client)
    const port = await proxy.start()
    try {
      const a = await socksConnect(port, '127.0.0.1', site)
      expect(a.code).toBe(0)
      const text = await httpOver(a.sock, `127.0.0.1:${site}`)
      expect(text).toMatch(/^HTTP\/1\.[01] 200/)
      expect(text).toContain(`127.0.0.1:${site} /panel`)
      // Имя, известное только серверу.
      const b = await socksConnect(port, 'panel.internal', site)
      expect(b.code).toBe(0)
      expect(await httpOver(b.sock, `panel.internal:${site}`)).toContain('Demo site')
    } finally {
      proxy.stop()
    }
  })

  it('закрытый порт: прокси отказывает, причина запоминается', async () => {
    const proxy = new PanelProxy(() => client)
    const port = await proxy.start()
    try {
      expect(proxy.problem('127.0.0.1', closed)).toBeNull()
      const r = await socksConnect(port, '127.0.0.1', closed)
      expect(r.code).not.toBe(0)
      r.sock.destroy()
      const p = proxy.problem('127.0.0.1', closed)
      expect(p?.kind).toBe('unreachable')
      expect(p?.text).toContain(`127.0.0.1:${closed}`)
      expect(p?.text).not.toContain('(SSH)')
    } finally {
      proxy.stop()
    }
  })

  it('простой порт для браузера компьютера: один на адрес, закрывается вместе с прокси', async () => {
    const proxy = new PanelProxy(() => client)
    await proxy.start()
    const local = await proxy.localPort('127.0.0.1', panel)
    expect(await proxy.localPort('127.0.0.1', panel)).toBe(local)
    expect(await getText(local, '/login')).toContain('Demo dashboard')
    proxy.stop()
    await expect(getText(local)).rejects.toThrow()
    await expect(proxy.localPort('127.0.0.1', panel)).rejects.toThrow(/Нет подключения/)
  })

  it('нет подключения к серверу — прокси отказывает и так и говорит', async () => {
    const proxy = new PanelProxy(() => null)
    const port = await proxy.start()
    try {
      const r = await socksConnect(port, '127.0.0.1', site)
      expect(r.code).not.toBe(0)
      r.sock.destroy()
      expect(proxy.problem('127.0.0.1', site)).toEqual({ kind: 'offline', text: 'Нет подключения к серверу.' })
    } finally {
      proxy.stop()
    }
  })

  it('остановка закрывает открытые соединения страниц', async () => {
    const proxy = new PanelProxy(() => client)
    const port = await proxy.start()
    const r = await socksConnect(port, '127.0.0.1', talker)
    expect(r.code).toBe(0)
    const closedNow = new Promise<void>((resolve) => r.sock.once('close', () => resolve()))
    proxy.stop()
    await closedNow
  })
})

describe('причины, почему страница не открылась', () => {
  it('ошибки канала SSH — в понятный вид', () => {
    expect(classifyFailure(Object.assign(new Error('(SSH) Channel open failure: open failed'), { reason: 1 })).kind).toBe('denied')
    expect(classifyFailure(Object.assign(new Error('(SSH) Channel open failure: Connection refused'), { reason: 2 }))).toEqual({
      kind: 'refused',
      detail: 'Connection refused'
    })
    expect(classifyFailure(Object.assign(new Error('x'), { offline: true })).kind).toBe('offline')
    expect(classifyFailure(new Error('Not connected')).kind).toBe('offline')
    expect(classifyFailure(Object.assign(new Error('(SSH) Channel open failure: No route to host'), { reason: 2 })).kind).toBe('unreachable')
  })

  it('тексты', () => {
    expect(describeProblem('denied', '127.0.0.1', 3000).text).toMatch(/AllowTcpForwarding/)
    expect(describeProblem('refused', '127.0.0.1', 3000).text).toBe('На сервере никто не слушает 127.0.0.1:3000. Проверьте адрес и что программа на сервере запущена.')
    expect(describeProblem('unreachable', '::1', 9000, 'No route to host').text).toBe('Сервер не смог соединиться с [::1]:9000: нет пути до этого адреса.')
    expect(describeProblem('unreachable', 'panel.internal', 80, 'Name or service not known').text).toContain('сервер не знает такого имени')
    expect(describeProblem('unreachable', '10.0.0.5', 80, '').text).toBe('Сервер не смог соединиться с 10.0.0.5:80. Проверьте адрес и что программа на сервере запущена.')
  })
})

// ---------- вкладка и хранилища ----------

describe('вкладка веб-панели', () => {
  const key = (code: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean } = {}, type = 'keyDown') =>
    isForwardedKey({ type: type as 'keyDown', code, control: !!mods.ctrl, shift: !!mods.shift, alt: !!mods.alt, meta: !!mods.meta })

  it('программе — её сочетания, странице — остальное', () => {
    for (const [code, mods] of [
      ['F5', {}],
      ['F6', {}],
      ['ArrowLeft', { alt: true }],
      ['Tab', { ctrl: true }],
      ['Tab', { ctrl: true, shift: true }],
      ['KeyR', { ctrl: true }],
      ['KeyL', { ctrl: true }],
      ['KeyP', { ctrl: true, shift: true }],
      ['KeyF', { ctrl: true, shift: true }],
      ['KeyW', { ctrl: true, shift: true }],
      ['F5', { ctrl: true }],
      ['Digit0', { ctrl: true }],
      ['Minus', { ctrl: true }],
      ['PageDown', { ctrl: true }]
    ] as const)
      expect(key(code, mods), `${code} ${JSON.stringify(mods)}`).toBe(true)
    for (const [code, mods] of [
      ['KeyF', { ctrl: true }],
      ['KeyK', { ctrl: true }],
      ['KeyC', { ctrl: true }],
      ['KeyV', { ctrl: true }],
      ['F1', {}],
      ['KeyA', {}],
      ['Enter', {}],
      ['ArrowLeft', {}],
      ['KeyR', { ctrl: true, alt: true }],
      ['KeyR', { meta: true }]
    ] as const)
      expect(key(code, mods), `${code} ${JSON.stringify(mods)}`).toBe(false)
    expect(key('F5', {}, 'keyUp')).toBe(false)
  })

  it('подпись браузера без названия программы', () => {
    expect(plainUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) termion/1.2.0 Chrome/140.0.0.0 Electron/38.1.0 Safari/537.36')).toBe(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
    )
    expect(partitionOf('abc123')).toBe('persist:wp-abc123')
  })

  it('хранилища удалённых сессий стираются, остальное не трогается (без учёта регистра)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'termion-web-parts-'))
    try {
      const parts = join(dir, 'Partitions')
      for (const name of ['wp-alive1', 'wp-gone22', 'wp-mixedcase', 'other-thing', 'wp-bad.name']) mkdirSync(join(parts, name), { recursive: true })
      const removed = await removeStalePartitions(dir, ['alive1', 'MixedCase'])
      expect(removed).toBe(1)
      expect(existsSync(join(parts, 'wp-alive1'))).toBe(true)
      expect(existsSync(join(parts, 'wp-mixedcase'))).toBe(true)
      expect(existsSync(join(parts, 'wp-gone22'))).toBe(false)
      expect(existsSync(join(parts, 'other-thing'))).toBe(true)
      expect(existsSync(join(parts, 'wp-bad.name'))).toBe(true)
      // Папки нет — ничего не делаем.
      expect(await removeStalePartitions(join(dir, 'nope'), [])).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
