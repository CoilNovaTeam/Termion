// Прокси на сервере от начала до конца: Termion входит на тестовый сервер, получает права
// (root, sudo без пароля, sudo с паролем), ставит прокси (тестовый сервер запускает настоящий
// termion-proxy.py на 127.0.0.1), проверяет его с «компьютера», подключается через него к другому
// серверу и удаляет его с сервера.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { IPC } from '../src/shared/ipc'
import type { ConnState, PromptPayload, ProxyProgress, SessionNode } from '../src/shared/types'
import { newId } from '../src/shared/tree'
import { CHANGE_MARK, INSTALL_MARK, REMOVE_MARK, SUDO_CHECK, SUDO_RUN } from '../src/main/proxy/provision'
import { ProxyService } from '../src/main/proxy/service'
import { ConnectionManager, type Owner } from '../src/main/ssh/manager'
import { createRouter } from '../src/main/ssh/route'
import { SshSession } from '../src/main/ssh/session'
import { ProxiesStore } from '../src/main/store/proxies'
import { SecretsStore } from '../src/main/store/secrets'
import {
  FAKE_CHANGE_MARK,
  FAKE_INSTALL_MARK,
  FAKE_REMOVE_MARK,
  FAKE_SUDO_CHECK,
  FAKE_SUDO_RUN,
  TEST_USER,
  findPython,
  freePort,
  startTestServer,
  type FakeProxyHost,
  type TestServer
} from './helpers/sshServer'

const PASSWORD = 'correct horse'
const PROXY_PASSWORD = 'Px-7f3k9-qT2m'
const python = findPython()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const cleanups: Array<() => Promise<void> | void> = []
afterAll(async () => {
  for (const c of cleanups.reverse()) await c()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Шифр для тестов: обратимый, но не открытый текст — так видно, что в файл пароль не попал как есть. */
const cipher = {
  available: () => true,
  encrypt: (plain: string) => Buffer.from(plain, 'utf8').toString('base64').split('').reverse().join(''),
  decrypt: (enc: string) => Buffer.from(enc.split('').reverse().join(''), 'base64').toString('utf8')
}

interface Harness {
  server: TestServer
  session: SessionNode
  sessions: SessionNode[]
  proxies: ProxiesStore
  secrets: SecretsStore
  manager: ConnectionManager
  service: ProxyService
  owner: Owner
  progress: ProxyProgress[]
  prompts: PromptPayload[]
  /** Отвечать ли на вопросы о входе (false — висеть, как окно без ответа). */
  answer: boolean
}

async function harness(proxyHost: FakeProxyHost = {}): Promise<Harness> {
  const server = await startTestServer({ password: PASSWORD, proxyHost })
  cleanups.push(() => server.close())
  const dir = tempDir('termion-proxy-svc-')
  const session: SessionNode = {
    type: 'session',
    id: 'srv1',
    name: 'Тестовый сервер',
    host: '127.0.0.1',
    port: server.port,
    username: TEST_USER,
    auth: 'password',
    keyPath: ''
  }
  const h = { server, session, sessions: [session], progress: [], prompts: [], answer: true } as unknown as Harness
  h.proxies = new ProxiesStore(dir)
  await h.proxies.load()
  h.secrets = new SecretsStore(dir, cipher)
  await h.secrets.load()
  h.owner = {
    id: 1,
    isDestroyed: () => false,
    send: (channel, payload) => {
      if (channel !== IPC.evSshPrompt) return
      const p = payload as PromptPayload & { promptId: string }
      h.prompts.push(p)
      if (!h.answer) return
      const reply = p.kind === 'password' ? { value: PASSWORD, save: false } : { accept: true }
      setImmediate(() => h.manager.respond(1, p.promptId, reply))
    }
  }
  h.manager = new ConnectionManager({
    findSession: (id) => h.sessions.find((s) => s.id === id) ?? null,
    secrets: h.secrets,
    knownHosts: { lookup: () => [], remember: async () => undefined },
    checkOpenSsh: async () => ({ status: 'unknown' }),
    homeDir: tempDir('termion-proxy-home-'),
    findAgent: () => null,
    timeouts: { connect: 3000, handshake: 8000 }
  })
  cleanups.push(() => h.manager.disposeAll())
  h.service = new ProxyService({
    proxies: h.proxies,
    secrets: h.secrets,
    findSession: (id) => h.sessions.find((s) => s.id === id) ?? null,
    manager: h.manager,
    checkTimeout: 4000
  })
  return h
}

async function create(h: Harness, extra: Record<string, unknown> = {}) {
  const port = await freePort()
  const req = { jobId: newId(), sessionId: h.session.id, name: 'Прокси на тестовом', port, username: 'tq', password: PROXY_PASSWORD, ...extra }
  const result = await h.service.create(h.owner, req, (p) => h.progress.push(p))
  return { result, port, req }
}

const lastState = (h: Harness, step: ProxyProgress['step']) => h.progress.filter((p) => p.step === step).at(-1)

describe('пометки скриптов совпадают с тестовым сервером', () => {
  it('установка, удаление и команды sudo', () => {
    expect(FAKE_INSTALL_MARK).toBe(INSTALL_MARK)
    expect(FAKE_REMOVE_MARK).toBe(REMOVE_MARK)
    expect(FAKE_CHANGE_MARK).toBe(CHANGE_MARK)
    expect(FAKE_SUDO_CHECK).toBe(SUDO_CHECK)
    expect(FAKE_SUDO_RUN).toBe(SUDO_RUN)
  })
})

describe.skipIf(!python)('прокси на сервере: создание, проверка, подключение, удаление', () => {
  it('root: все шаги, прокси в списке, пароль только зашифрованный, через прокси входим на другой сервер', async () => {
    const h = await harness()
    const { result, port } = await create(h)
    expect(result.problem, result.message ?? '').toBeNull()
    expect(result.message).toBeNull()
    expect(result.proxy).toMatchObject({ name: 'Прокси на тестовом', kind: 'socks5', host: '127.0.0.1', port, username: 'tq', hasPassword: true })
    expect(result.proxy?.managed).toMatchObject({ sessionId: 'srv1', unit: `termion-proxy-${port}`, firewall: null })
    for (const step of ['connect', 'check', 'install', 'start', 'verify'] as const) expect(lastState(h, step)?.state, step).toBe('done')
    expect(lastState(h, 'check')?.text).toBe('Ubuntu 24.04.1 LTS, Python 3.12.3')
    expect(h.server.proxies.has(`termion-proxy-${port}`)).toBe(true)

    // Пароль прокси уходит на сервер только солёным хешем.
    const install = h.server.execs.find((e) => e.stdin.startsWith(INSTALL_MARK))
    expect(install?.command).toBe('sh -s')
    expect(install?.stdin).not.toContain(PROXY_PASSWORD)
    expect(h.secrets.getProxyPassword(result.proxy!.id)).toBe(PROXY_PASSWORD)
    // Служебное подключение закрыто — открытых подключений не осталось.
    expect(h.manager.activeCount().connections).toBe(0)

    // Проверка из окна: сохранённый прокси (пароль берётся из хранилища) и путь до сервера сессии.
    const draft = { id: result.proxy!.id, kind: 'socks5', host: '127.0.0.1', port, username: 'tq', password: null }
    expect(await h.service.check(draft, null)).toMatchObject({ ok: true, text: expect.stringMatching(/Прокси работает/) })
    expect(await h.service.check({ ...draft, kind: 'http' }, 'srv1')).toMatchObject({ ok: true, text: expect.stringMatching(/SSH отвечает/) })
    expect(await h.service.check({ ...draft, password: 'wrong' }, null)).toMatchObject({ ok: false, code: 'auth' })

    // Другой сервер — только через созданный прокси.
    const inner = await startTestServer({ password: PASSWORD })
    cleanups.push(() => inner.close())
    const target: SessionNode = { ...h.session, id: 'inner', name: 'За прокси', port: inner.port, via: { type: 'proxy', proxyId: result.proxy!.id } }
    const states: ConnState[] = []
    const ssh = new SshSession(
      'via-proxy',
      target,
      {
        secrets: h.secrets,
        knownHosts: { lookup: () => [], remember: async () => undefined },
        checkOpenSsh: async () => ({ status: 'unknown' }),
        homeDir: tempDir('termion-proxy-home-'),
        findAgent: () => null,
        timeouts: { connect: 3000, handshake: 8000 },
        prompt: async (p) => (p.kind === 'password' ? { kind: 'secret', value: PASSWORD, save: false } : { kind: 'hostkey', accept: true }),
        events: { data: () => undefined, info: () => undefined, notice: () => undefined, state: (s) => states.push(s) },
        route: createRouter({
          findSession: () => null,
          findProxy: (id) => h.proxies.find(id),
          proxyPassword: (id) => h.secrets.getProxyPassword(id)
        })
      },
      { cols: 80, rows: 24 }
    )
    cleanups.push(() => ssh.dispose())
    ssh.start()
    for (let i = 0; i < 400 && !states.includes('connected') && !states.includes('failed'); i++) await sleep(20)
    expect(states.at(-1)).toBe('connected')
    ssh.dispose()

    // Удаление: служба остановлена, запись и пароль убраны.
    expect(await h.service.uninstall(h.owner, result.proxy!.id, null)).toEqual({ problem: null, message: null })
    expect(h.server.proxies.size).toBe(0)
    expect(h.proxies.list).toEqual([])
    expect(h.secrets.hasProxyPassword(result.proxy!.id)).toBe(false)
    const remove = h.server.execs.find((e) => e.stdin.startsWith(REMOVE_MARK))
    expect(remove?.stdin).toContain(`UNIT=termion-proxy-${port}`)
  })

  it('открытая вкладка этого сервера — служебная работа идёт через её подключение, без второго входа', async () => {
    const h = await harness()
    h.manager.connect(h.owner, 'tab1', 'srv1', 80, 24)
    for (let i = 0; i < 400 && !h.manager.tabSource('srv1'); i++) await sleep(20)
    expect(h.server.accepted).toBe(1)
    const { result } = await create(h)
    expect(result.problem).toBeNull()
    expect(h.server.accepted).toBe(1)
    expect(h.manager.activeCount().connections).toBe(1)
  })

  it('sudo с паролем: сначала просит пароль, неверный — отказ, верный — ставит; пароль sudo не попадает в скрипт', async () => {
    const sudo = 'sudo-pass-42'
    const h = await harness({ uid: 1000, sudoPassword: sudo })
    const first = await create(h)
    expect(first.result.problem).toBe('sudo-password')
    expect(first.result.message).toMatch(/пароль sudo пользователя «tester»/)
    expect(lastState(h, 'check')?.state).toBe('error')
    expect((await create(h, { sudoPassword: 'nope' })).result.problem).toBe('sudo-wrong')
    const ok = await create(h, { sudoPassword: sudo })
    expect(ok.result.problem, ok.result.message ?? '').toBeNull()
    expect(h.server.proxies.size).toBe(1)
    const run = h.server.execs.find((e) => e.command === SUDO_RUN)
    // Пароль — только первой строкой для sudo, дальше — сам скрипт.
    expect(run?.stdin.startsWith(`${sudo}\n${INSTALL_MARK}`)).toBe(true)
    expect(run?.stdin.slice(sudo.length + 1)).not.toContain(sudo)
    // Удаление тоже с паролем sudo.
    expect((await h.service.uninstall(h.owner, ok.result.proxy!.id, null)).problem).toBe('sudo-password')
    expect(h.proxies.list).toHaveLength(1)
    expect(await h.service.uninstall(h.owner, ok.result.proxy!.id, sudo)).toEqual({ problem: null, message: null })
    expect(h.server.proxies.size).toBe(0)
  })

  it('смена логина и пароля на сервере: с паролем sudo, старый пароль больше не подходит', async () => {
    const sudo = 'sudo-pass-42'
    const h = await harness({ uid: 1000, sudoPassword: sudo })
    const { result, port } = await create(h, { sudoPassword: sudo })
    expect(result.problem, result.message ?? '').toBeNull()
    const id = result.proxy!.id
    const NEW_PASSWORD = 'Nw-4h8s2-Lp9x'

    const ask = await h.service.changeLogin(h.owner, { id, username: 'admin', password: NEW_PASSWORD })
    expect(ask).toMatchObject({ problem: 'sudo-password', proxy: null })
    expect(h.secrets.getProxyPassword(id)).toBe(PROXY_PASSWORD)
    const changed = await h.service.changeLogin(h.owner, { id, username: 'admin', password: NEW_PASSWORD, sudoPassword: sudo })
    expect(changed.problem, changed.message ?? '').toBeNull()
    expect(changed.proxy).toMatchObject({ id, username: 'admin', port, hasPassword: true })
    expect(h.proxies.find(id)?.username).toBe('admin')
    expect(h.secrets.getProxyPassword(id)).toBe(NEW_PASSWORD)
    // На сервер новый пароль уходит только хешем.
    const change = h.server.execs.find((e) => e.stdin.includes(CHANGE_MARK))
    expect(change?.stdin).toContain(`UNIT=termion-proxy-${port}`)
    expect(change?.stdin.slice(sudo.length + 1)).not.toContain(NEW_PASSWORD)

    // Прокси перезапущен: новый логин и пароль работают, старые — нет.
    const draft = { id, kind: 'socks5', host: '127.0.0.1', port, username: 'admin', password: null }
    expect(await h.service.check(draft, null)).toMatchObject({ ok: true })
    expect(await h.service.check({ ...draft, username: 'tq', password: PROXY_PASSWORD }, null)).toMatchObject({ ok: false, code: 'auth' })

    // Окно прокси, открытое до смены, сохраняет название — логин и пароль остаются новыми.
    await h.service.save({ id, name: 'Переименован', kind: 'socks5', host: '127.0.0.1', port, username: 'tq', password: 'stale-old-pass' })
    expect(h.proxies.find(id)).toMatchObject({ name: 'Переименован', username: 'admin' })
    expect(h.secrets.getProxyPassword(id)).toBe(NEW_PASSWORD)

    // Слишком простой пароль и чужой прокси — отказ ещё до сервера.
    await expect(h.service.changeLogin(h.owner, { id, username: 'admin', password: '123' })).rejects.toThrow()
    await expect(h.service.changeLogin(h.owner, { id: 'nope', username: 'admin', password: NEW_PASSWORD })).rejects.toThrow(/не найден/)
  })

  it('sudo без пароля и пользователь без прав', async () => {
    const free = await harness({ uid: 1000 })
    expect((await create(free)).result.problem).toBeNull()
    expect(free.server.execs.some((e) => e.command === 'sudo -n sh -s')).toBe(true)

    const none = await harness({ uid: 1000, sudoPassword: null })
    const res = await create(none)
    expect(res.result.problem).toBe('no-sudo')
    expect(res.result.message).toMatch(/нет прав администратора/)
    expect(none.proxies.list).toEqual([])
  })

  it('на сервере нет Python или systemd, порт уже занят — понятные причины, в списке ничего не появляется', async () => {
    const noPy = await harness({ missing: 'python' })
    const a = await create(noPy)
    expect(a.result.problem).toBe('no-python')
    expect(a.result.message).toMatch(/apt install python3/)
    expect(noPy.proxies.list).toEqual([])
    expect(lastState(noPy, 'check')?.state).toBe('error')

    const noSystemd = await harness({ missing: 'systemd' })
    expect((await create(noSystemd)).result.problem).toBe('no-systemd')

    const h = await harness()
    const first = await create(h)
    expect(first.result.problem).toBeNull()
    const again = await h.service.create(h.owner, { ...first.req, jobId: newId() }, () => undefined)
    expect(again.problem).toBe('port-busy')
    expect(again.message).toContain(String(first.port))
    expect(h.proxies.list).toHaveLength(1)
  })

  it('отмена, пока ждём ответа о входе на сервер', async () => {
    const h = await harness()
    h.answer = false
    const jobId = newId()
    const port = await freePort()
    const pending = h.service.create(h.owner, { jobId, sessionId: 'srv1', name: 'x', port, username: 'tq', password: PROXY_PASSWORD }, (p) => h.progress.push(p))
    for (let i = 0; i < 400 && !h.prompts.length; i++) await sleep(20)
    expect(h.prompts.length).toBeGreaterThan(0)
    h.service.cancel(jobId)
    const result = await pending
    expect(result.proxy).toBeNull()
    expect(result.message).toMatch(/Отменено/)
    expect(lastState(h, 'connect')?.state).toBe('error')
    expect(h.manager.activeCount().connections).toBe(0)
  })
})

describe('список прокси: свои и созданные на сервере', () => {
  it('добавить, изменить, убрать; пароль хранится отдельно и показывается только по просьбе', async () => {
    const h = await harness()
    const own = await h.service.save({ id: null, name: 'Офисный', kind: 'http', host: '198.51.100.7', port: 3128, username: 'office', password: 'pw-1' })
    expect(own).toMatchObject({ name: 'Офисный', kind: 'http', host: '198.51.100.7', port: 3128, managed: null, hasPassword: true })
    expect(h.service.reveal(own.id)).toBe('pw-1')
    // password: null — оставить сохранённый.
    const renamed = await h.service.save({ ...own, name: 'Офис', password: null })
    expect(renamed.name).toBe('Офис')
    expect(h.service.reveal(own.id)).toBe('pw-1')
    // Без логина пароль не нужен и удаляется.
    const open = await h.service.save({ ...own, username: '', password: null })
    expect(open.hasPassword).toBe(false)
    await expect(h.service.save({ ...own, username: 'again', password: null })).rejects.toThrow(/Введите пароль/)
    await expect(h.service.save({ id: null, name: 'Плохой', kind: 'ftp', host: 'x', port: 1, username: '', password: null })).rejects.toThrow(/вид прокси/)
    await expect(h.service.save({ id: 'missing', name: 'Нет', kind: 'http', host: 'x', port: 1, username: '', password: null })).rejects.toThrow(/не найден/)
    await h.service.remove(own.id)
    expect(h.service.list()).toEqual([])
    expect(h.secrets.hasProxyPassword(own.id)).toBe(false)
  })

  it.skipIf(!python)('у прокси на сервере окно не меняет порт и сведения о службе', async () => {
    const h = await harness()
    const { result, port } = await create(h)
    const item = result.proxy!
    const edited = await h.service.save({ ...item, name: 'Переименован', port: 1, managed: null, password: null })
    expect(edited).toMatchObject({ name: 'Переименован', port, managed: item.managed })
    await expect(h.service.uninstall(h.owner, 'nope', null)).rejects.toThrow(/не найден/)
  })
})
