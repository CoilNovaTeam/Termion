// Запасной путь сессии: основной не сработал из-за сети — Termion сразу пробует запасной.
// Ошибки входа и отказ от ключа сервера запасной путь не включают.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { ConnInfo, ConnState, NoticeLevel, PromptResponse, ProxyDef, SessionNode } from '../src/shared/types'
import { checkSession } from '../src/shared/validate'
import { createRouter } from '../src/main/ssh/route'
import { SshSession, type SshDeps } from '../src/main/ssh/session'
import type { KnownKey } from '../src/main/store/knownHosts'
import { freePort, TEST_USER, startTestServer, type TestServer } from './helpers/sshServer'

const PASSWORD = 'correct horse'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const cleanups: Array<() => Promise<void> | void> = []
afterAll(async () => {
  for (const c of cleanups.reverse()) await c()
})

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
  states: ConnState[]
  notices: Array<[NoticeLevel, string]>
  info: ConnInfo | null
}

function connect(target: SessionNode, all: SessionNode[], proxies: ProxyDef[] = [], password = PASSWORD): Run {
  const home = mkdtempSync(join(tmpdir(), 'termion-home-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const run: Run = { states: [], notices: [], info: null }
  const deps: SshDeps = {
    secrets: { canStore: true, getPassword: () => password, setPassword: async () => undefined, getPassphrase: () => null, setPassphrase: async () => undefined },
    knownHosts: new KnownHosts(),
    checkOpenSsh: async () => ({ status: 'unknown' }),
    prompt: async (p): Promise<PromptResponse> => (p.kind === 'hostkey-new' ? { kind: 'hostkey', accept: true } : { kind: 'secret', value: password, save: false }),
    events: {
      data: () => undefined,
      info: (info) => (run.info = info),
      state: (s) => run.states.push(s),
      notice: (level, text) => run.notices.push([level, text])
    },
    homeDir: home,
    findAgent: () => null,
    timeouts: { connect: 3000, handshake: 8000 },
    route: createRouter({
      findSession: (id) => all.find((s) => s.id === id) ?? null,
      findProxy: (id) => proxies.find((p) => p.id === id) ?? null,
      proxyPassword: () => 'unused',
      timeout: 4000
    })
  }
  const ssh = new SshSession('conn', target, deps, { cols: 80, rows: 24 })
  cleanups.push(() => ssh.dispose())
  ssh.start()
  return run
}

async function settle(run: Run, timeout = 20_000): Promise<ConnState> {
  const start = Date.now()
  while (!run.states.some((s) => s === 'connected' || s === 'failed')) {
    if (Date.now() - start > timeout) throw new Error(`Не дождались подключения:\n${text(run)}`)
    await sleep(20)
  }
  return run.states.includes('connected') ? 'connected' : 'failed'
}

async function sshServer(opts: Parameters<typeof startTestServer>[0] = {}): Promise<TestServer> {
  const s = await startTestServer({ password: PASSWORD, ...opts })
  cleanups.push(() => s.close())
  return s
}

const text = (r: Run) => r.notices.map(([, t]) => t).join('\n')

describe('запасной путь', () => {
  it('прокси не отвечает — подключение напрямую, и это видно', async () => {
    const ssh = await sshServer()
    const dead: ProxyDef = { id: 'px', name: 'Старый прокси', kind: 'socks5', host: '127.0.0.1', port: await freePort(), username: '', managed: null }
    const s = session('s', ssh.port, { via: { type: 'proxy', proxyId: 'px' }, fallback: { type: 'direct' } })
    const run = connect(s, [s], [dead])
    expect(await settle(run), text(run)).toBe('connected')
    expect(text(run)).toMatch(/Через прокси «Старый прокси»/)
    expect(text(run)).toMatch(/Пробую запасной путь — напрямую/)
    expect(run.info).toMatchObject({ route: null, fallback: true })
  })

  it('с компьютера не дойти — через промежуточный сервер', async () => {
    const behind = await sshServer()
    // Имя «behind.invalid» знает только промежуточный сервер (как адрес внутренней сети).
    const jump = await sshServer({ hosts: { 'behind.invalid': '127.0.0.1' } })
    const j = session('jump', jump.port)
    const s = session('s', behind.port, { host: 'behind.invalid', fallback: { type: 'jump', sessionId: 'jump' } })
    const run = connect(s, [s, j])
    expect(await settle(run), text(run)).toBe('connected')
    expect(text(run)).toMatch(/Пробую запасной путь…/)
    expect(text(run)).toMatch(/Через сервер «jump»/)
    expect(run.info).toMatchObject({ route: { type: 'jump', sessionId: 'jump' }, fallback: true })
    expect(jump.accepted).toBe(1)
  })

  it('основной путь работает — запасной не трогается', async () => {
    const ssh = await sshServer()
    const jump = await sshServer()
    const j = session('jump', jump.port)
    const s = session('s', ssh.port, { fallback: { type: 'jump', sessionId: 'jump' } })
    const run = connect(s, [s, j])
    expect(await settle(run), text(run)).toBe('connected')
    expect(text(run)).not.toMatch(/запасной/)
    expect(run.info).toMatchObject({ route: null, fallback: false })
    expect(jump.accepted).toBe(0)
  })

  it('неверный пароль — не повод идти другим путём', async () => {
    const ssh = await sshServer()
    const jump = await sshServer()
    const j = session('jump', jump.port)
    const s = session('s', ssh.port, { fallback: { type: 'jump', sessionId: 'jump' } })
    const run = connect(s, [s, j], [], 'wrong password')
    expect(await settle(run), text(run)).toBe('failed')
    expect(text(run)).not.toMatch(/запасной/)
    expect(jump.accepted).toBe(0)
  })

  it('оба пути не сработали — понятная ошибка, третьей попытки нет', async () => {
    const closed = await freePort()
    const dead: ProxyDef = { id: 'px', name: 'Старый прокси', kind: 'http', host: '127.0.0.1', port: await freePort(), username: '', managed: null }
    const s = session('s', closed, { fallback: { type: 'proxy', proxyId: 'px' } })
    const run = connect(s, [s], [dead])
    expect(await settle(run), text(run)).toBe('failed')
    expect(text(run).match(/Пробую запасной путь/g)).toHaveLength(1)
    expect(run.notices.at(-1)?.[0]).toBe('error')
  })
})

describe('проверка данных: запасной путь', () => {
  const base = { type: 'session', id: 's1', name: 'web', host: '203.0.113.10', port: 22, username: 'root', auth: 'key', keyPath: '' }
  it('сохраняется, если отличается от основного', () => {
    expect(checkSession({ ...base, via: { type: 'proxy', proxyId: 'p1' }, fallback: { type: 'direct' } })).toMatchObject({ fallback: { type: 'direct' } })
    expect(checkSession({ ...base, fallback: { type: 'jump', sessionId: 's2' } })).toMatchObject({ fallback: { type: 'jump', sessionId: 's2' } })
    // Совпадает с основным — просто не сохраняется.
    expect((checkSession({ ...base, fallback: { type: 'direct' } }) as SessionNode).fallback).toBeUndefined()
    expect((checkSession({ ...base, via: { type: 'proxy', proxyId: 'p1' }, fallback: { type: 'proxy', proxyId: 'p1' } }) as SessionNode).fallback).toBeUndefined()
  })
  it('через саму себя и непонятный путь — ошибка', () => {
    expect(checkSession({ ...base, fallback: { type: 'jump', sessionId: 's1' } })).toMatch(/через саму себя/)
    expect(checkSession({ ...base, fallback: { type: 'warp' } })).toMatch(/запасной путь/)
  })
})
