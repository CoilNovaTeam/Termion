// Обзор серверов: какие серверы показывать, история графиков, история подключений
// и фоновый сбор сведений с настоящего SSH-сервера (без вопросов пользователю).

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { addSample, addVisit, checkPoint, dashboardIds, packPoint, POINT_MS, suggestServers, upsertPoint } from '../src/shared/dashboard'
import type { MonitorPoint, MonitorUpdate, ServerStats, SessionNode, TreeNode, UsageMap } from '../src/shared/types'
import { normalizeSettings } from '../src/shared/validate'
import { MonitorHistory } from '../src/main/monitor/history'
import { MonitorHub, type HubDeps } from '../src/main/monitor/hub'
import type { SshKnownHosts, SshSecrets } from '../src/main/ssh/session'
import { ServerProbe } from '../src/main/ssh/serverStats'
import { UsageStore } from '../src/main/store/usage'
import type { KnownKey } from '../src/main/store/knownHosts'
import { Client } from 'ssh2'
import { TEST_USER, startTestServer, type TestServer } from './helpers/sshServer'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0)

const dirs: string[] = []
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const sess = (id: string, extra: Partial<SessionNode> = {}): SessionNode => ({
  type: 'session',
  id,
  name: id,
  host: '203.0.113.10',
  port: 22,
  username: 'root',
  auth: 'key',
  keyPath: '',
  ...extra
})

const tree: TreeNode[] = [
  { type: 'folder', id: 'f-prod', name: 'Продакшн', expanded: true, children: [sess('s-web1'), sess('s-web2'), sess('s-db')] },
  sess('s-test'),
  sess('s-old')
]

describe('какие серверы на обзоре', () => {
  const usage: UsageMap = {
    's-web1': [NOW - 2 * DAY, NOW - DAY, NOW - 3 * HOUR], // 3 раза, последний — 3 часа назад
    's-db': [NOW - 10 * MIN], // 1 раз, только что
    's-old': [NOW - 60 * DAY, NOW - 50 * DAY, NOW - 45 * DAY, NOW - 40 * DAY], // много, но давно
    's-gone': [NOW] // сессию удалили
  }

  it('на обзоре — только серверы, которые добавил пользователь, в его порядке; по умолчанию — никого', () => {
    expect(dashboardIds(tree, [])).toEqual([])
    expect(dashboardIds(tree, ['s-old', 's-gone', 's-web1'])).toEqual(['s-old', 's-web1']) // удалённая сессия пропадает
  })

  it('подсказки «что добавить»: сначала частые за 30 дней, при равенстве — недавние; добавленные не предлагаются', () => {
    expect(suggestServers(tree, usage, [], NOW, 10)).toEqual(['s-web1', 's-db', 's-old'])
    expect(suggestServers(tree, usage, ['s-web1'], NOW, 10)).toEqual(['s-db', 's-old'])
    expect(suggestServers(tree, usage, [], NOW, 2)).toEqual(['s-web1', 's-db'])
    expect(suggestServers(tree, {}, [], NOW, 10)).toEqual([])
  })

  it('история подключений: не старше 90 дней и не больше 100 последних', () => {
    expect(addVisit([NOW - 100 * DAY, NOW - DAY], NOW)).toEqual([NOW - DAY, NOW])
    const many = Array.from({ length: 120 }, (_, i) => NOW - (120 - i) * MIN)
    const next = addVisit(many, NOW)
    expect(next).toHaveLength(100)
    expect(next[99]).toBe(NOW)
  })

  it('настройки обзора: значения по умолчанию и проверка', () => {
    expect(normalizeSettings({}).dashboard).toEqual({ enabled: true, servers: [], range: '1h' })
    const d = normalizeSettings({ dashboard: { enabled: false, mode: 'frequent', servers: ['s-1abc', 's-1abc', 'плохой id', 7], range: '24h' } }).dashboard
    expect(d).toEqual({ enabled: false, servers: ['s-1abc'], range: '24h' })
    const many = Array.from({ length: 40 }, (_, i) => `s-${i}`)
    expect(normalizeSettings({ dashboard: { servers: many } }).dashboard.servers).toHaveLength(30)
  })
})

const values = (cpu: number | null, extra: Partial<MonitorPoint> = {}) => ({ cpu, mem: 40, disk: 50, rx: 1000, tx: 100, load: 0.5, ...extra })

describe('история для графиков', () => {
  it('замеры одной минуты усредняются, следующая минута — новая точка, диск — последнее значение', () => {
    const series: MonitorPoint[] = []
    const t0 = Math.floor(NOW / POINT_MS) * POINT_MS
    addSample(series, t0 + 1000, values(10, { disk: 50 }))
    addSample(series, t0 + 6000, values(30, { disk: 51 }))
    const p = addSample(series, t0 + 11_000, values(null, { disk: 52 }))
    expect(series).toHaveLength(1)
    expect(p).toMatchObject({ t: t0, n: 3, cpu: 20, disk: 52 })
    addSample(series, t0 + POINT_MS + 1, values(90))
    expect(series.map((x) => x.cpu)).toEqual([20, 90])
  })

  it('старше суток — выбрасывается; окно получает обновления текущей минуты', () => {
    const series: MonitorPoint[] = []
    addSample(series, NOW - DAY - 5 * MIN, values(1))
    addSample(series, NOW - 2 * HOUR, values(2))
    addSample(series, NOW, values(3))
    expect(series.map((x) => x.cpu)).toEqual([2, 3])

    const t = Math.floor(NOW / POINT_MS) * POINT_MS
    let view = upsertPoint(series.slice(0, 1), { t, n: 1, ...values(5) }, NOW)
    view = upsertPoint(view, { t, n: 2, ...values(7) }, NOW)
    expect(view.map((x) => x.cpu)).toEqual([2, 7])
  })

  it('в файле — компактно, повреждённые точки пропускаются', () => {
    const p: MonitorPoint = { t: NOW, n: 4, cpu: 12.345, mem: 40.06, disk: 50, rx: 1234.6, tx: null, load: 0.123 }
    expect(checkPoint(packPoint(p))).toEqual({ ...p, cpu: 12.3, mem: 40.1, rx: 1235, load: 0.12 })
    expect(checkPoint([NOW, 1, 500, 1, 1, 1, 1, 1])).toMatchObject({ cpu: null })
    expect(checkPoint({ t: NOW })).toBeNull()
    expect(checkPoint([NOW, 0, 1, 1, 1, 1, 1, 1])).toBeNull()
  })

  it('monitor-history.json: сохраняется при выходе, читается при запуске, удалённые сессии забываются', async () => {
    const dir = temp('termion-history-')
    const stats = (cpu: number, at: number): ServerStats =>
      ({
        at,
        mode: 'light',
        info: {} as ServerStats['info'],
        uptime: 100,
        load: [0.5, 0.4, 0.3],
        cpu,
        mem: { total: 1000, available: 250 },
        swap: null,
        disks: [{ mount: '/', source: '/dev/vda1', total: 100, used: 30, avail: 70 }],
        net: [{ name: 'eth0', addrs: [], rxRate: 500, txRate: 50, rxTotal: 0, txTotal: 0 }],
        users: null,
        processes: null,
        top: null,
        docker: null
      }) as ServerStats
    const now = Date.now()
    const h = new MonitorHistory(dir)
    await h.load()
    h.add('s-web1', stats(10, now - 5 * MIN))
    h.add('s-web1', stats(20, now))
    h.add('s-db', stats(99, now))
    await h.flush()
    expect(readFileSync(join(dir, 'monitor-history.json'), 'utf8').split('\n').length).toBeLessThanOrEqual(2) // без отступов

    const again = new MonitorHistory(dir)
    await again.load()
    const got = again.get(['s-web1', 's-db', 's-none'])
    expect(got['s-web1'].map((p) => p.cpu)).toEqual([10, 20])
    expect(got['s-web1'][1]).toMatchObject({ mem: 75, disk: 30, rx: 500, tx: 50, load: 0.5 })
    again.retain((id) => id !== 's-db')
    await again.flush()
    const third = new MonitorHistory(dir)
    await third.load()
    expect(Object.keys(third.get(['s-web1', 's-db']))).toEqual(['s-web1'])
  })

  it('usage.json: подключения запоминаются, удалённые сессии забываются', async () => {
    const dir = temp('termion-usage-')
    const store = new UsageStore(dir)
    await store.load()
    await store.touch('s-web1', () => true, NOW - HOUR)
    await store.touch('s-db', () => true, NOW - MIN)
    await store.touch('s-web1', (id) => id !== 's-db', NOW)
    await store.flush()
    const again = new UsageStore(dir)
    await again.load()
    expect(again.visits).toEqual({ 's-web1': [NOW - HOUR, NOW] })
  })

  it('usage.json: недавние файлы следуют за переименованием и забываются при удалении', async () => {
    const dir = temp('termion-usage-files-')
    const store = new UsageStore(dir)
    await store.load()
    await store.addFile('s-web1', '/etc/nginx/nginx.conf', NOW - 3 * MIN)
    await store.addFile('s-web1', '/etc/nginx/conf.d/site.conf', NOW - 2 * MIN)
    await store.addFile('s-db', '/etc/nginx/nginx.conf', NOW - MIN)
    await store.addFile('s-web1', '/srv/app/run.sh', NOW)
    // Папку переименовали: файлы внутри — на новых путях, у другой сессии ничего не меняется.
    await store.moveFiles('s-web1', '/etc/nginx', '/etc/nginx-old')
    // Файл удалили.
    await store.moveFiles('s-web1', '/srv/app/run.sh', null)
    await store.flush()
    const again = new UsageStore(dir)
    await again.load()
    expect(again.snapshot().files.map((f) => `${f.sessionId} ${f.path}`)).toEqual([
      's-db /etc/nginx/nginx.conf',
      's-web1 /etc/nginx-old/conf.d/site.conf',
      's-web1 /etc/nginx-old/nginx.conf'
    ])
  })
})

// ---------- фоновый сбор сведений ----------

const PASSWORD = 'monitor-secret'

class MemorySecrets implements SshSecrets {
  canStore = true
  passwords = new Map<string, string>()
  getPassword(id: string) {
    return this.passwords.get(id) ?? null
  }
  async setPassword(id: string, value: string | null) {
    if (value === null) this.passwords.delete(id)
    else this.passwords.set(id, value)
  }
  getPassphrase() {
    return null
  }
  async setPassphrase() {}
}

class MemoryKnownHosts implements SshKnownHosts {
  map = new Map<string, KnownKey[]>()
  remembered = 0
  lookup(host: string, port: number) {
    return this.map.get(`${host}:${port}`) ?? []
  }
  async remember(host: string, port: number, entry: Omit<KnownKey, 'addedAt'>) {
    this.remembered++
    this.map.set(`${host}:${port}`, [{ ...entry, addedAt: 'test' }])
  }
  trust(srv: TestServer) {
    this.map.set(`127.0.0.1:${srv.port}`, [{ keyType: 'ssh-ed25519', key: srv.hostKeyBase64, fingerprint: 'test', addedAt: 'test' }])
  }
}

async function until(check: () => boolean, what: string, timeout = 10_000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error(`Не дождались: ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

const servers: TestServer[] = []
const hubs: MonitorHub[] = []
afterEach(async () => {
  for (const h of hubs.splice(0)) h.dispose()
  await Promise.all(servers.splice(0).map((s) => s.close()))
})

async function server(opts: Parameters<typeof startTestServer>[0] = {}): Promise<TestServer> {
  const s = await startTestServer({ password: PASSWORD, ...opts })
  servers.push(s)
  return s
}

function hub(
  sessions: SessionNode[],
  opts: { secrets?: MemorySecrets; knownHosts?: MemoryKnownHosts; tabSource?: HubDeps['tabSource']; timings?: HubDeps['timings'] } = {}
) {
  const updates: MonitorUpdate[] = []
  const home = temp('termion-home-')
  mkdirSync(join(home, '.ssh'))
  const history = new MonitorHistory(temp('termion-mon-'))
  const h = new MonitorHub({
    findSession: (id) => sessions.find((s) => s.id === id) ?? null,
    ssh: {
      secrets: opts.secrets ?? new MemorySecrets(),
      knownHosts: opts.knownHosts ?? new MemoryKnownHosts(),
      checkOpenSsh: async () => ({ status: 'unknown' }),
      homeDir: home,
      findAgent: () => null,
      timeouts: { connect: 3000, handshake: 5000 }
    },
    tabSource: opts.tabSource ?? (() => null),
    history,
    emit: (u) => updates.push(u),
    // Опрос не чаще 0,5 с: тестовый сервер изображает «sleep 0.5» первого замера, сдвигая свои часы.
    timings: { fast: 600, slow: 800, retry: [150, 300], tick: 20, unsupportedRetry: 60_000, ...opts.timings }
  })
  hubs.push(h)
  const last = (id: string) => [...updates].reverse().find((u) => u.server.sessionId === id)?.server
  return { h, updates, history, last }
}

const local = (id: string, srv: { port: number }, extra: Partial<SessionNode> = {}) =>
  sess(id, { host: '127.0.0.1', port: srv.port, username: TEST_USER, auth: 'password', ...extra })

describe('фоновый сбор сведений', () => {
  it('сохранённый пароль и известный ключ: подключается без терминала, опрашивает, копит график', async () => {
    const srv = await server()
    const secrets = new MemorySecrets()
    secrets.passwords.set('s-web1', PASSWORD)
    const knownHosts = new MemoryKnownHosts()
    knownHosts.trust(srv)
    const { h, updates, history, last } = hub([local('s-web1', srv)], { secrets, knownHosts })
    h.watch(['s-web1'], true)
    await until(() => updates.filter((u) => u.point).length >= 2, 'двух замеров')
    const s = last('s-web1')
    expect(s).toMatchObject({ status: 'online', via: 'background', need: null })
    // Тестовый сервер «загружен» на 25 %; на коротком интервале тиков мало — округление.
    expect(s?.stats?.cpu).toBeGreaterThan(15)
    expect(s?.stats?.cpu).toBeLessThan(35)
    expect(s?.stats?.info.hostname).toBe('web-1')
    expect(history.get(['s-web1'])['s-web1'][0]).toMatchObject({ cpu: expect.any(Number), disk: expect.any(Number) })
    expect(srv.lines).toEqual([]) // в оболочку ничего не вводилось — только отдельный канал sh -s
  })

  it('обзор снова на экране — опрос ускоряется, но не раньше чем через 2 с после прошлого замера', async () => {
    const srv = await server()
    const secrets = new MemorySecrets()
    secrets.passwords.set('s-web1', PASSWORD)
    const knownHosts = new MemoryKnownHosts()
    knownHosts.trust(srv)
    const { h, updates } = hub([local('s-web1', srv)], { secrets, knownHosts, timings: { slow: 60_000 } })
    h.watch(['s-web1'], false)
    await until(() => updates.some((u) => u.point), 'первого замера')
    const sampled = Date.now()
    const points = () => updates.filter((u) => u.point).length
    h.watch(['s-web1'], true) // обзор открыли сразу после замера
    await until(() => points() >= 2, 'второго замера', 5000)
    expect(Date.now() - sampled).toBeGreaterThanOrEqual(1900)
    expect(updates.filter((u) => u.point).at(-1)?.server.stats?.cpu).not.toBeNull()
  })

  it('незнакомый ключ сервера не принимается: «нужен вход», без повторов; «Повторить» после подтверждения — работает', async () => {
    const srv = await server()
    const secrets = new MemorySecrets()
    secrets.passwords.set('s-new', PASSWORD)
    const knownHosts = new MemoryKnownHosts()
    const { h, updates, last } = hub([local('s-new', srv)], { secrets, knownHosts })
    h.watch(['s-new'], true)
    await until(() => last('s-new')?.status === 'login', '«нужен вход»')
    expect(last('s-new')).toMatchObject({ need: 'hostkey-new', via: null })
    expect(knownHosts.remembered).toBe(0)
    const count = updates.length
    await new Promise((r) => setTimeout(r, 600))
    expect(updates.length).toBe(count) // сам не повторяет

    knownHosts.trust(srv) // пользователь подключился во вкладке и подтвердил ключ
    h.retry('s-new')
    await until(() => last('s-new')?.status === 'online', 'подключения после «Повторить»')
  })

  it('пароль не сохранён или не подходит — «нужен вход», пароль не подбирается', async () => {
    const srv = await server()
    const knownHosts = new MemoryKnownHosts()
    knownHosts.trust(srv)
    const secrets = new MemorySecrets()
    secrets.passwords.set('s-bad', 'wrong password')
    const { h, updates, last } = hub([local('s-none', srv), local('s-bad', srv)], { secrets, knownHosts })
    h.watch(['s-none', 's-bad'], true)
    await until(() => last('s-none')?.status === 'login' && last('s-bad')?.status === 'login', '«нужен вход» у обоих')
    expect(last('s-none')?.need).toBe('password')
    expect(last('s-bad')?.need).toBe('password-wrong')
    expect(last('s-bad')?.message).toMatch(/не подошёл/)
    const count = updates.length
    await new Promise((r) => setTimeout(r, 600))
    expect(updates.length).toBe(count)
  })

  it('сервер недоступен — «нет связи» и повторы с паузой', async () => {
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer()
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port
        s.close(() => resolve(p))
      })
    })
    const { h, updates, last } = hub([local('s-down', { port })])
    h.watch(['s-down'], true)
    await until(() => updates.filter((u) => u.server.status === 'offline').length >= 2, 'двух попыток')
    expect(last('s-down')?.message).toMatch(/отклонил подключение/)
    expect(last('s-down')?.retryAt).toBeGreaterThan(Date.now() - 1000)
  })

  it('открыта вкладка с этим сервером — сведения через неё, без второго подключения', async () => {
    const srv = await server()
    const client = new Client()
    await new Promise<void>((resolve, reject) => {
      client.once('ready', () => resolve()).once('error', reject)
      client.connect({ host: '127.0.0.1', port: srv.port, username: TEST_USER, password: PASSWORD, hostVerifier: () => true })
    })
    const probe = new ServerProbe(client)
    const { h, last } = hub([local('s-tab', srv)], { tabSource: (id) => (id === 's-tab' ? { client, probe } : null) })
    h.watch(['s-tab'], true)
    await until(() => last('s-tab')?.status === 'online', 'замера через вкладку')
    expect(last('s-tab')?.via).toBe('tab')
    client.end()
  })

  it('сервер не выполняет команды (только SFTP) — понятное сообщение, редкие повторы', async () => {
    const srv = await server({ denyExec: true })
    const secrets = new MemorySecrets()
    secrets.passwords.set('s-sftp', PASSWORD)
    const knownHosts = new MemoryKnownHosts()
    knownHosts.trust(srv)
    const { h, last } = hub([local('s-sftp', srv)], { secrets, knownHosts })
    h.watch(['s-sftp'], true)
    await until(() => last('s-sftp')?.status === 'unsupported', '«не выполняет команды»')
    expect(last('s-sftp')?.message).toMatch(/не разрешает выполнять команды/)
  })

  it('сервер убрали с обзора — фоновое подключение закрывается', async () => {
    const srv = await server()
    const secrets = new MemorySecrets()
    secrets.passwords.set('s-x', PASSWORD)
    const knownHosts = new MemoryKnownHosts()
    knownHosts.trust(srv)
    const { h, updates, last } = hub([local('s-x', srv)], { secrets, knownHosts })
    h.watch(['s-x'], true)
    await until(() => last('s-x')?.status === 'online', 'подключения')
    h.watch([], false)
    const count = updates.length
    await new Promise((r) => setTimeout(r, 600))
    expect(updates.length).toBe(count)
    expect(h.servers(['s-x'])[0].status).toBe('connecting') // забыт
  })
})
