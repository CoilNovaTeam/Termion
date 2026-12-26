// Службы и Docker: разбор вывода systemctl и docker, действия с правами root, журнал и слежение.
// Сервер — тестовый: изображает systemd, Docker и journalctl (данные выдуманные).

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'ssh2'
import { parseDocker, parseSections, parseUnits, ServerServices, stripAnsi } from '../src/main/ssh/services'
import { startTestServer, TEST_USER, type FakeServices, type TestServer } from './helpers/sshServer'

const PASSWORD = 'svc-test-pass'
const SUDO = 'sudo-pass-42'
const WEB_ID = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'
const DB_ID = 'b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3'

function fake(): FakeServices {
  return {
    units: [
      { name: 'nginx.service', description: 'A high performance web server', active: 'active', sub: 'running', enabled: 'enabled' },
      { name: 'demo-worker.service', description: 'Demo worker', active: 'failed', sub: 'failed', enabled: 'enabled', broken: true },
      { name: 'backup.service', description: 'Nightly backup', active: 'inactive', sub: 'dead', enabled: 'disabled' },
      { name: 'getty@tty1.service', description: 'Getty on tty1', active: 'active', sub: 'running', enabled: 'enabled' }
    ],
    containers: [
      { id: WEB_ID, name: 'web', image: 'nginx:1.27', state: 'running', status: 'Up 3 hours (healthy)', ports: '0.0.0.0:8080->80/tcp', logs: ['\x1b[32m2026-01-01T00:00:00Z GET / 200\x1b[0m', '2026-01-01T00:00:01Z GET /health 200'] },
      { id: DB_ID, name: 'db', image: 'postgres:16', state: 'exited', status: 'Exited (1) 2 days ago' }
    ],
    journal: { 'nginx.service': Array.from({ length: 50 }, (_, i) => `2026-01-01T00:00:${String(i).padStart(2, '0')}+0000 demo nginx[100]: line ${i + 1}`) },
    log: []
  }
}

function connect(port: number): Promise<Client> {
  return new Promise((resolve, reject) => {
    const c = new Client()
    c.on('ready', () => resolve(c))
      .on('error', reject)
      .connect({ host: '127.0.0.1', port, username: TEST_USER, password: PASSWORD, readyTimeout: 5000 })
  })
}

describe('разбор вывода', () => {
  it('systemctl: службы, автозапуск, шаблоны; ссылки на несуществующие службы пропускаются', () => {
    const units = parseUnits(
      [
        '● demo-worker.service loaded failed failed Demo worker',
        'nginx.service loaded active running A high performance web server',
        'ghost.service not-found inactive dead ghost.service',
        'getty@tty1.service loaded active running Getty on tty1',
        'garbage line'
      ],
      ['nginx.service enabled enabled', 'demo-worker.service enabled enabled', 'getty@.service enabled enabled', 'backup.service disabled enabled', 'old.service masked enabled']
    )!
    expect(units.map((u) => u.name)).toEqual(['backup.service', 'demo-worker.service', 'getty@tty1.service', 'nginx.service', 'old.service'])
    expect(units.find((u) => u.name === 'demo-worker.service')).toMatchObject({ active: 'failed', sub: 'failed', enabled: 'enabled', description: 'Demo worker' })
    expect(units.find((u) => u.name === 'getty@tty1.service')?.enabled).toBe('enabled')
    expect(units.find((u) => u.name === 'backup.service')).toMatchObject({ active: 'inactive', enabled: 'disabled' })
    expect(units.find((u) => u.name === 'old.service')).toMatchObject({ load: 'masked', enabled: 'masked' })
    expect(parseUnits(undefined, undefined)).toBeNull()
  })

  it('docker: состояние, здоровье, порты; формат podman; нет доступа и служба не запущена', () => {
    const view = parseDocker(
      [
        JSON.stringify({ ID: WEB_ID, Names: 'web,old-link', Image: 'nginx', State: 'running', Status: 'Up 3 hours (healthy)', Ports: '0.0.0.0:8080->80/tcp' }),
        JSON.stringify({ ID: DB_ID, Names: 'db', Image: 'postgres', Status: 'Exited (1) 2 days ago' }),
        JSON.stringify({ Id: 'c'.repeat(64), Names: ['/cache'], Image: 'redis', State: 'running', Status: 'Up 5 minutes (health: starting)', Ports: [{ host_ip: '', host_port: 6379, container_port: 6379, protocol: 'tcp' }] }),
        'not json',
        JSON.stringify({ ID: 'bad id', Names: 'x' })
      ],
      ['0'],
      false
    )!
    expect(view.problem).toBeNull()
    expect(view.containers.map((c) => [c.name, c.state, c.health])).toEqual([
      ['cache', 'running', 'starting'],
      ['db', 'exited', null],
      ['web', 'running', 'healthy']
    ])
    expect(view.containers.find((c) => c.name === 'cache')?.ports).toBe('0.0.0.0:6379->6379/tcp')
    expect(parseDocker(['permission denied while trying to connect to the Docker daemon socket'], ['1'], false)).toMatchObject({ problem: 'denied' })
    expect(parseDocker(['Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'], ['1'], false)).toMatchObject({ problem: 'daemon' })
    expect(parseDocker(undefined, undefined, false)).toBeNull()
  })

  it('разделы вывода и очистка от цветов терминала', () => {
    const sec = parseSections('Welcome!\n@@TSVC:units\na\nb\n@@TSVC:docker-rc 0\n@@TSVC:end\n')
    expect(sec.get('units')).toEqual(['a', 'b'])
    expect(sec.get('docker-rc')).toEqual(['0'])
    expect(sec.has('end')).toBe(true)
    expect(stripAnsi('\x1b[1;31mERROR\x1b[0m done\r\n\x1b]0;title\x07ok')).toBe('ERROR done\nok')
  })
})

describe('на сервере', () => {
  let server: TestServer
  let client: Client
  let services: FakeServices

  beforeAll(async () => {
    services = fake()
    server = await startTestServer({ password: PASSWORD, proxyHost: { uid: 1000, sudoPassword: SUDO }, services })
    client = await connect(server.port)
  })

  afterAll(async () => {
    client.end()
    await server.close()
  })

  it('список: службы и контейнеры, прав администратора пока нет', async () => {
    const s = new ServerServices(client)
    const snap = await s.list()
    expect(snap.systemd?.map((u) => u.name)).toEqual(['backup.service', 'demo-worker.service', 'getty@tty1.service', 'nginx.service'])
    expect(snap.docker).toMatchObject({ problem: null, sudo: false })
    expect(snap.docker?.containers.map((c) => c.name)).toEqual(['db', 'web'])
    expect(snap.privileged).toBe(false)
    s.dispose()
  })

  it('действие требует пароль sudo; неверный — понятная причина; верный запоминается до отключения', async () => {
    const s = new ServerServices(client)
    expect(await s.action('systemd', 'nginx.service', 'restart')).toMatchObject({ ok: false, problem: 'sudo-password' })
    expect(await s.action('systemd', 'nginx.service', 'restart', 'wrong')).toMatchObject({ ok: false, problem: 'sudo-wrong' })
    expect(await s.action('systemd', 'backup.service', 'start', SUDO)).toMatchObject({ ok: true, problem: null })
    expect(services.log.at(-1)).toBe('systemctl start backup.service root')
    // Второй раз — без пароля: он в памяти этого подключения.
    expect(await s.action('systemd', 'backup.service', 'enable')).toMatchObject({ ok: true })
    const snap = await s.list()
    expect(snap.privileged).toBe(true)
    expect(snap.systemd?.find((u) => u.name === 'backup.service')).toMatchObject({ active: 'active', enabled: 'enabled' })
    // Не запускается — текст ошибки systemctl.
    const broken = await s.action('systemd', 'demo-worker.service', 'restart')
    expect(broken).toMatchObject({ ok: false, problem: 'failed' })
    expect(broken.message).toContain('failed because the control process exited')
    expect(broken.message).not.toContain('Welcome')
    s.dispose()
    // После отключения пароль забыт.
    const again = new ServerServices(client)
    expect(await again.action('systemd', 'backup.service', 'stop')).toMatchObject({ problem: 'sudo-password' })
    again.dispose()
  })

  it('docker: действие без sudo, журнал без цветов', async () => {
    const s = new ServerServices(client)
    expect(await s.action('docker', DB_ID, 'start')).toMatchObject({ ok: true })
    expect(services.log.at(-1)).toBe(`docker start ${DB_ID.slice(0, 12)}`)
    expect((await s.list()).docker?.containers.find((c) => c.name === 'db')?.state).toBe('running')
    const log = await s.logs('docker', WEB_ID, 100)
    expect(log.problem).toBeNull()
    expect(log.text).toBe('2026-01-01T00:00:00Z GET / 200\n2026-01-01T00:00:01Z GET /health 200\n')
    // enable у контейнера нет.
    await expect(s.action('docker', DB_ID, 'enable')).rejects.toThrow(/Некорректное действие/)
    s.dispose()
  })

  it('журнал службы: последние N строк; слежение присылает новые строки и останавливается', async () => {
    const s = new ServerServices(client)
    const log = await s.logs('systemd', 'nginx.service', 10)
    expect(log.text.trim().split('\n')).toHaveLength(10)
    expect(log.text).not.toContain('Welcome')
    expect(log.text).toContain('line 50')

    const events: { text: string; done?: boolean }[] = []
    await s.follow('job-1', 'systemd', 'nginx.service', 10, (e) => events.push(e))
    for (let i = 0; i < 60 && !events.some((e) => e.text.includes('test follow line 2')); i++) await new Promise((r) => setTimeout(r, 50))
    const text = events.map((e) => e.text).join('')
    expect(text).toContain('line 50')
    expect(text).toContain('test follow line 2')
    expect(text).not.toContain('Welcome')
    s.stopFollow('job-1')
    for (let i = 0; i < 60 && !events.some((e) => e.done); i++) await new Promise((r) => setTimeout(r, 50))
    expect(events.at(-1)?.done).toBe(true)
    s.dispose()
  })

  it('имена проверяются: никаких команд в имени службы или контейнера', async () => {
    const s = new ServerServices(client)
    await expect(s.action('systemd', 'nginx.service; rm -rf /', 'stop')).rejects.toThrow(/Некорректное имя/)
    await expect(s.action('systemd', "x'.service", 'stop')).rejects.toThrow(/Некорректное имя/)
    await expect(s.action('systemd', 'getty@.service', 'start')).rejects.toThrow(/Некорректное имя/)
    await expect(s.action('docker', 'web', 'stop')).rejects.toThrow(/Некорректный контейнер/)
    await expect(s.logs('other', 'x', 10)).rejects.toThrow()
    s.dispose()
  })
})

describe('только с правами администратора', () => {
  let server: TestServer
  let client: Client
  let services: FakeServices

  beforeAll(async () => {
    services = { ...fake(), dockerRootOnly: true, journalRootOnly: true }
    server = await startTestServer({ password: PASSWORD, proxyHost: { uid: 1000, sudoPassword: SUDO }, services })
    client = await connect(server.port)
  })

  afterAll(async () => {
    client.end()
    await server.close()
  })

  it('Docker без группы docker: «нет доступа», с паролем sudo — список', async () => {
    const s = new ServerServices(client)
    const first = await s.list()
    expect(first.docker).toMatchObject({ problem: 'denied' })
    const withSudo = await s.list(SUDO)
    expect(withSudo.docker).toMatchObject({ problem: null, sudo: true })
    expect(withSudo.docker?.containers).toHaveLength(2)
    // Дальше Docker — с правами root без новых вопросов.
    expect(await s.action('docker', WEB_ID, 'restart')).toMatchObject({ ok: true })
    expect(services.log.at(-1)).toBe(`docker restart ${WEB_ID.slice(0, 12)} root`)
    s.dispose()
  })

  it('журнал системы без прав: просит пароль sudo, с ним — весь журнал', async () => {
    const s = new ServerServices(client)
    const denied = await s.logs('systemd', 'nginx.service', 20)
    expect(denied.problem).toBe('sudo-password')
    expect(denied.message).toMatch(/с правами администратора/)
    const full = await s.logs('systemd', 'nginx.service', 20, SUDO)
    expect(full.problem).toBeNull()
    expect(full.text).toContain('line 50')
    s.dispose()
  })
})
