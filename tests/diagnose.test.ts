// Диагностика подключения: по шагам и по путям, с выводом «что делать». На сам сервер не входит.

import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { IPC } from '../src/shared/ipc'
import type { DiagReport, PromptPayload, SessionNode } from '../src/shared/types'
import { newId } from '../src/shared/tree'
import { Diagnostics } from '../src/main/ssh/diagnose'
import { ConnectionManager, type Owner } from '../src/main/ssh/manager'
import { freePort, TEST_USER, startTestServer, type TestServer } from './helpers/sshServer'

const PASSWORD = 'correct horse'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const cleanups: Array<() => Promise<void> | void> = []
afterAll(async () => {
  for (const c of cleanups.reverse()) await c()
})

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

async function sshServer(opts: Parameters<typeof startTestServer>[0] = {}): Promise<TestServer> {
  const s = await startTestServer({ password: PASSWORD, ...opts })
  cleanups.push(() => s.close())
  return s
}

/** TCP-сервер, который на каждое соединение делает onConn. */
async function tcpServer(onConn: (sock: net.Socket, n: number) => void): Promise<number> {
  let n = 0
  const srv = net.createServer((sock) => {
    sock.on('error', () => undefined)
    onConn(sock, n++)
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  cleanups.push(() => new Promise<void>((r) => srv.close(() => r())))
  return (srv.address() as net.AddressInfo).port
}

function harness(sessions: SessionNode[]) {
  const dir = mkdtempSync(join(tmpdir(), 'termion-diag-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const find = (id: string) => sessions.find((s) => s.id === id) ?? null
  const prompts: PromptPayload[] = []
  let manager: ConnectionManager
  const owner: Owner = {
    id: 1,
    isDestroyed: () => false,
    send: (channel, payload) => {
      if (channel !== IPC.evSshPrompt) return
      const p = payload as PromptPayload & { promptId: string }
      prompts.push(p)
      setImmediate(() => manager.respond(1, p.promptId, p.kind === 'password' ? { value: PASSWORD, save: false } : { accept: true }))
    }
  }
  manager = new ConnectionManager({
    findSession: find,
    secrets: { canStore: false, getPassword: () => PASSWORD, setPassword: async () => undefined, getPassphrase: () => null, setPassphrase: async () => undefined } as never,
    knownHosts: { lookup: () => [], remember: async () => undefined },
    checkOpenSsh: async () => ({ status: 'unknown' }),
    homeDir: dir,
    findAgent: () => null,
    timeouts: { connect: 3000, handshake: 8000 }
  })
  cleanups.push(() => manager.disposeAll())
  const diag = new Diagnostics({ findSession: find, findProxy: () => null, proxyPassword: () => null, manager, timeout: 1500 })
  const reports: DiagReport[] = []
  const run = (sessionId: string, via?: string[]) => diag.run(owner, { jobId: newId(), sessionId, via }, (r) => reports.push(r))
  return { manager, owner, diag, run, reports, prompts }
}

const step = (r: DiagReport, path: string, id: string) => r.paths.find((p) => p.id === path)?.steps.find((s) => s.id === id)

describe('диагностика подключения', () => {
  it('сервер отвечает: все шаги зелёные, версия SSH, совет — дело во входе', async () => {
    const ssh = await sshServer()
    const h = harness([session('s', ssh.port)])
    const r = await h.run('s')
    expect(r.done).toBe(true)
    expect(r.paths).toHaveLength(1)
    expect(r.paths[0]).toMatchObject({ id: 'direct', role: 'primary', state: 'ok', title: 'Напрямую с этого компьютера' })
    expect(step(r, 'direct', 'dns')).toMatchObject({ state: 'ok', text: '127.0.0.1' })
    expect(step(r, 'direct', 'ssh')?.text).toMatch(/мс/)
    expect(step(r, 'direct', 'stable')).toMatchObject({ state: 'ok', text: '3 из 3 попыток' })
    expect(r.advice).toMatchObject({ tone: 'ok', suggest: null })
    expect(r.advice?.text).toMatch(/дело во входе/)
    // На сам сервер не входили: ни одного вопроса и ни одного входа.
    expect(h.prompts).toEqual([])
    expect(ssh.accepted).toBe(0)
    // Ход работы приходил по шагам.
    expect(h.reports.length).toBeGreaterThan(3)
  })

  it('порт закрыт — «SSH не запущен или слушает другой порт»', async () => {
    const h = harness([session('s', await freePort())])
    const r = await h.run('s')
    expect(r.paths[0].state).toBe('fail')
    expect(step(r, 'direct', 'tcp')).toMatchObject({ state: 'fail', text: expect.stringMatching(/порт закрыт/) })
    expect(step(r, 'direct', 'ssh')?.state).toBe('skip')
    expect(r.advice).toMatchObject({ tone: 'err' })
    expect(r.advice?.text).toMatch(/порт закрыт: SSH не запущен или слушает другой порт/)
  })

  it('порт открыт, но SSH молчит — соединение режут по пути', async () => {
    const port = await tcpServer(() => undefined)
    const h = harness([session('s', port)])
    const r = await h.run('s')
    expect(step(r, 'direct', 'tcp')?.state).toBe('ok')
    expect(step(r, 'direct', 'ssh')).toMatchObject({ state: 'fail', text: expect.stringMatching(/SSH не ответил/) })
    expect(r.paths[0].summary).toMatch(/SSH молчит/)
  })

  it('на порту не SSH — подсказка проверить порт', async () => {
    const port = await tcpServer((sock) => sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'))
    const h = harness([session('s', port)])
    const r = await h.run('s')
    expect(step(r, 'direct', 'ssh')).toMatchObject({ state: 'fail', text: expect.stringMatching(/не SSH: «HTTP\/1\.1 400/) })
    expect(r.paths[0].summary).toMatch(/проверьте порт/)
  })

  it('связь рвётся через раз — «не всегда», совет добавить запасной путь', async () => {
    const ssh = await sshServer()
    // Каждое второе соединение обрывается сразу, остальные идут к SSH-серверу.
    const port = await tcpServer((sock, n) => {
      if (n % 2 === 1) return sock.destroy()
      const up = net.connect(ssh.port, '127.0.0.1')
      up.on('error', () => sock.destroy())
      sock.pipe(up).pipe(sock)
    })
    const h = harness([session('s', port)])
    const r = await h.run('s')
    expect(r.paths[0].state).toBe('flaky')
    expect(step(r, 'direct', 'stable')).toMatchObject({ state: 'warn', text: '2 из 3 попыток' })
    expect(r.advice).toMatchObject({ tone: 'warn' })
  })

  it('напрямую не дойти, а через открытый во вкладке сервер — да: совет подключаться через него', async () => {
    const behind = await sshServer()
    const jump = await sshServer({ hosts: { 'behind.invalid': '127.0.0.1' } })
    const target = session('s', behind.port, { host: 'behind.invalid', name: 'Закрытый' })
    const j = session('j', jump.port, { name: 'Шлюз' })
    const h = harness([target, j])
    h.manager.connect(h.owner, 'tab-j', 'j', 80, 24)
    for (let i = 0; i < 300 && !h.manager.tabSource('j'); i++) await sleep(20)
    expect(jump.accepted).toBe(1)

    const r = await h.run('s')
    expect(r.paths.map((p) => [p.id, p.role, p.state])).toEqual([
      ['direct', 'primary', 'fail'],
      ['jump:j', 'extra', 'ok']
    ])
    expect(step(r, 'direct', 'dns')).toMatchObject({ state: 'fail', text: 'Имя «behind.invalid» не найдено' })
    expect(r.paths[1].title).toBe('Через сервер «Шлюз» (открыт во вкладке)')
    expect(step(r, 'jump:j', 'hop')?.state).toBe('ok')
    expect(r.advice).toMatchObject({ tone: 'warn', suggest: { route: { type: 'jump', sessionId: 'j' }, title: 'Через сервер «Шлюз»' } })
    // Через вкладку — без нового входа на шлюз; на сам закрытый сервер — тоже ни одного входа.
    expect(jump.accepted).toBe(1)
    expect(behind.accepted).toBe(0)
  })

  it('выбранный сервер проверяется со входом; запасной путь сессии — тоже', async () => {
    const ssh = await sshServer()
    const jump = await sshServer()
    const s = session('s', ssh.port, { fallback: { type: 'jump', sessionId: 'j' } })
    const other = await sshServer()
    const h = harness([s, session('j', jump.port, { name: 'Шлюз' }), session('o', other.port, { name: 'Другой' })])
    const r = await h.run('s', ['o'])
    expect(r.paths.map((p) => [p.id, p.role, p.state])).toEqual([
      ['direct', 'primary', 'ok'],
      ['jump:j', 'fallback', 'ok'],
      ['jump:o', 'extra', 'ok']
    ])
    // Служебные входы закрыты после проверки.
    expect(h.manager.activeCount().connections).toBe(0)
  })

  it('отмена — проверка заканчивается сразу', async () => {
    const port = await tcpServer(() => undefined)
    const h = harness([session('s', port)])
    const jobId = newId()
    const pending = h.diag.run(h.owner, { jobId, sessionId: 's' }, () => undefined)
    await sleep(100)
    const started = Date.now()
    h.diag.cancel(jobId)
    const r = await pending
    expect(Date.now() - started).toBeLessThan(1500)
    expect(r.done).toBe(true)
  })
})
