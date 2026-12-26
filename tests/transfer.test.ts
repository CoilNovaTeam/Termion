// Перенос на другой компьютер: выгрузка в файл, загрузка в чистую программу и в программу,
// где часть данных уже есть. Проверяется шифрование (пароли не видны в файле, чужой пароль и
// изменённый файл не открываются) и перевод ссылок на новые идентификаторы.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { FolderNode, Macro, ProxyDef, SessionNode, TreeNode } from '../src/shared/types'
import { findSession, newId, walk } from '../src/shared/tree'
import { DEFAULT_SETTINGS, LIMITS } from '../src/shared/validate'
import { KnownHostsStore } from '../src/main/store/knownHosts'
import { MacrosStore } from '../src/main/store/macros'
import { ProxiesStore } from '../src/main/store/proxies'
import { SecretsStore } from '../src/main/store/secrets'
import { SessionsStore } from '../src/main/store/sessions'
import { SettingsStore } from '../src/main/store/settings'
import { TransferError, TransferService, checkPayload, mergeImport, parseFile } from '../src/main/store/transfer'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'termion-transfer-'))
  dirs.push(dir)
  return dir
}

const cipher = {
  available: () => true,
  encrypt: (plain: string) => Buffer.from(plain, 'utf8').toString('base64').split('').reverse().join(''),
  decrypt: (enc: string) => Buffer.from(enc.split('').reverse().join(''), 'base64').toString('utf8')
}

interface App {
  dir: string
  sessions: SessionsStore
  macros: MacrosStore
  proxies: ProxiesStore
  settings: SettingsStore
  knownHosts: KnownHostsStore
  secrets: SecretsStore
  transfer: TransferService
}

async function makeApp(): Promise<App> {
  const dir = tempDir()
  const app = {
    dir,
    sessions: new SessionsStore(dir),
    macros: new MacrosStore(dir),
    proxies: new ProxiesStore(dir),
    settings: new SettingsStore(dir),
    knownHosts: new KnownHostsStore(dir),
    secrets: new SecretsStore(dir, cipher)
  }
  await Promise.all([app.sessions.load(), app.macros.load(), app.proxies.load(), app.settings.load(), app.knownHosts.load(), app.secrets.load()])
  return { ...app, transfer: new TransferService({ ...app, appVersion: '9.9.9' }) }
}

const KEY_A = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
const KEY_B = 'AAAAC3NzaC1lZDI1NTE5AAAAIBBBBBnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJ'
const SERVER_PASSWORD = 'Srv-pass-4417'
const PROXY_PASSWORD = 'Prx-pass-9902'
const PASSPHRASE = 'key-phrase-0815'
const FILE_PASSWORD = 'file-password-1'

const session = (over: Partial<SessionNode> & Pick<SessionNode, 'name' | 'host'>): SessionNode => ({
  type: 'session',
  id: newId(),
  port: 22,
  username: 'deploy',
  auth: 'password',
  keyPath: '',
  ...over
})

/** Исходная программа: папка с серверами, маршрут через прокси и через сервер, макросы, ключи. */
async function seed(app: App) {
  const proxy: ProxyDef = { id: newId(), name: 'Прокси demo', kind: 'socks5', host: '192.0.2.10', port: 1080, username: 'termion', managed: null }
  const gate = session({ name: 'gate', host: '192.0.2.20' })
  const web = session({ name: 'web', host: '198.51.100.5', via: { type: 'proxy', proxyId: proxy.id }, fallback: { type: 'jump', sessionId: gate.id } })
  const db = session({
    name: 'db',
    host: '198.51.100.6',
    auth: 'key',
    keyPath: 'C:\\keys\\demo_ed25519',
    via: { type: 'jump', sessionId: gate.id },
    tunnels: [{ id: newId(), kind: 'local', name: 'База', listenPort: 15432, host: '127.0.0.1', port: 5432, auto: false }]
  })
  const managed: ProxyDef = {
    id: newId(),
    name: 'Прокси на gate',
    kind: 'socks5',
    host: '192.0.2.20',
    port: 28000,
    username: 'termion2',
    managed: { sessionId: gate.id, unit: 'termion-proxy-28000', firewall: null, createdAt: 1 }
  }
  const folder: FolderNode = { type: 'folder', id: newId(), name: 'Работа', expanded: true, children: [gate, web, db] }
  const loose = session({ name: 'loose', host: '203.0.113.7' })
  const tree: TreeNode[] = [folder, loose]
  const macroUptime: Macro = { id: newId(), name: 'uptime', commands: 'uptime', enter: true, delay: 0, scope: { type: 'some', local: false, folders: [folder.id], sessions: [] }, hotkey: 'Ctrl+Alt+1' }
  const macroLoose: Macro = { id: newId(), name: 'только loose', commands: 'df -h', enter: true, delay: 0, scope: { type: 'some', local: false, folders: [], sessions: [loose.id] }, hotkey: '' }
  web.onConnect = macroUptime.id
  await app.proxies.putMany([proxy, managed])
  await app.sessions.save(tree)
  await app.macros.save([macroUptime, macroLoose])
  await app.settings.save({ ...DEFAULT_SETTINGS, theme: 'midnight', dashboard: { ...DEFAULT_SETTINGS.dashboard, servers: [web.id, loose.id] } })
  await app.secrets.setPassword(web.id, SERVER_PASSWORD)
  await app.secrets.setProxyPassword(proxy.id, PROXY_PASSWORD)
  await app.secrets.setPassphrase(db.keyPath, PASSPHRASE)
  await app.knownHosts.remember(web.host, 22, { keyType: 'ssh-ed25519', key: KEY_A, fingerprint: 'SHA256:demo-a' })
  return { proxy, managed, gate, web, db, loose, folder, macroUptime, macroLoose }
}

const all = { macros: true, proxies: true, settings: true, knownHosts: true, secrets: true }
const importAll = { sessions: true, macros: true, proxies: true, settings: true, knownHosts: true, secrets: true, skipDuplicates: true }

function sessionsOf(tree: readonly TreeNode[]): SessionNode[] {
  const out: SessionNode[] = []
  walk(tree, (n) => {
    if (n.type === 'session') out.push(n)
  })
  return out
}

describe('перенос на другой компьютер', () => {
  it('выгружает с паролями в зашифрованный файл и загружает в чистую программу', async () => {
    const a = await makeApp()
    const src = await seed(a)
    const path = join(a.dir, 'out.termion')
    const req = a.transfer.checkExport({ sessionIds: [src.gate.id, src.web.id, src.db.id], ...all, password: FILE_PASSWORD })
    const out = await a.transfer.exportTo(path, req)
    expect(out.contents).toMatchObject({ sessions: 3, folders: 1, macros: 2, proxies: 2, settings: true, knownHosts: 1, secrets: 3 })

    // В файле не видно ни паролей, ни адресов — только сколько чего.
    const text = readFileSync(path, 'utf8')
    for (const secret of [SERVER_PASSWORD, PROXY_PASSWORD, PASSPHRASE, FILE_PASSWORD, '198.51.100.5', 'Работа', 'deploy']) expect(text).not.toContain(secret)
    expect(JSON.parse(text)).toMatchObject({ format: 'termion-transfer', version: 1, encrypted: true, app: 'Termion 9.9.9' })

    const b = await makeApp()
    const locked = await b.transfer.open(path)
    expect(locked).toMatchObject({ locked: true, encrypted: true, fileName: 'out.termion', sessions: [] })
    expect(locked.contents.sessions).toBe(3)

    await expect(b.transfer.unlock(locked.token, 'wrong-password')).rejects.toMatchObject({ code: 'password' })
    const preview = await b.transfer.unlock(locked.token, FILE_PASSWORD)
    expect(preview.locked).toBe(false)
    expect(preview.sessions.map((s) => [s.name, s.folder, s.duplicate, s.keyFile])).toEqual([
      ['gate', 'Работа', false, false],
      ['web', 'Работа', false, false],
      ['db', 'Работа', false, true]
    ])
    expect(preview.proxies).toEqual(['Прокси demo', 'Прокси на gate'])

    const { result } = await b.transfer.apply({ token: preview.token, ...importAll, folder: 'Импорт' })
    expect(result).toMatchObject({ sessions: 3, skipped: 0, macros: 2, proxies: 2, settings: true, knownHosts: 1, secrets: 3 })
    expect(result.notes).toEqual([])

    // Новое дерево: папка «Импорт» → «Работа» → серверы; все id новые.
    const top = b.sessions.tree
    expect(top).toHaveLength(1)
    const imp = top[0] as FolderNode
    expect(imp).toMatchObject({ type: 'folder', name: 'Импорт', id: result.folderId })
    const work = imp.children[0] as FolderNode
    expect(work.name).toBe('Работа')
    expect(work.id).not.toBe(src.folder.id)
    const [gate, web, db] = sessionsOf(top)
    for (const [n, old] of [[gate, src.gate], [web, src.web], [db, src.db]] as const) {
      expect(n.id).not.toBe(old.id)
      expect(n.host).toBe(old.host)
    }

    // Ссылки — на новые записи.
    const proxies = b.proxies.list
    const demo = proxies.find((p) => p.name === 'Прокси demo')!
    const onGate = proxies.find((p) => p.name === 'Прокси на gate')!
    expect(web.via).toEqual({ type: 'proxy', proxyId: demo.id })
    expect(web.fallback).toEqual({ type: 'jump', sessionId: gate.id })
    expect(db.via).toEqual({ type: 'jump', sessionId: gate.id })
    expect(db.tunnels?.[0]).toMatchObject({ listenPort: 15432, port: 5432 })
    expect(db.tunnels?.[0].id).not.toBe(src.db.tunnels?.[0].id)
    expect(onGate.managed?.sessionId).toBe(gate.id)
    const macros = b.macros.list
    const uptime = macros.find((m) => m.name === 'uptime')!
    expect(web.onConnect).toBe(uptime.id)
    expect(uptime.scope).toEqual({ type: 'some', local: false, folders: [work.id], sessions: [] })
    expect(uptime.hotkey).toBe('Ctrl+Alt+1')
    // Сервер области не выгружен — макрос виден везде, а не нигде.
    expect(macros.find((m) => m.name === 'только loose')!.scope).toEqual({ type: 'all' })

    // Пароли, фраза-пароль, ключ сервера, настройки.
    expect(b.secrets.getPassword(web.id)).toBe(SERVER_PASSWORD)
    expect(b.secrets.getProxyPassword(demo.id)).toBe(PROXY_PASSWORD)
    expect(b.secrets.getPassphrase('C:\\keys\\demo_ed25519')).toBe(PASSPHRASE)
    expect(b.knownHosts.lookup('198.51.100.5', 22)).toMatchObject([{ keyType: 'ssh-ed25519', key: KEY_A }])
    expect(b.settings.get().theme).toBe('midnight')
    expect(b.settings.get().dashboard.servers).toEqual([web.id])

    // Файл закрыт: повторно применить нельзя.
    await expect(b.transfer.apply({ token: preview.token, ...importAll, folder: null })).rejects.toBeInstanceOf(TransferError)

    // Всё записано на диск и читается заново.
    const again = new SessionsStore(b.dir)
    await again.load()
    expect(sessionsOf(again.tree).map((s) => s.name)).toEqual(['gate', 'web', 'db'])
  })

  it('повторы не дублирует, свои пароли и ключи серверов не заменяет', async () => {
    const a = await makeApp()
    const src = await seed(a)
    const path = join(a.dir, 'all.termion')
    const ids = sessionsOf(a.sessions.tree).map((s) => s.id)
    await a.transfer.exportTo(path, a.transfer.checkExport({ sessionIds: ids, ...all, password: FILE_PASSWORD }))

    // Вторая программа: уже есть web со своим паролем и другим ключом сервера, и тот же прокси.
    const b = await makeApp()
    const ownWeb = session({ name: 'мой web', host: '198.51.100.5' })
    await b.sessions.save([ownWeb])
    await b.secrets.setPassword(ownWeb.id, 'own-password')
    await b.knownHosts.remember('198.51.100.5', 22, { keyType: 'ssh-ed25519', key: KEY_B, fingerprint: 'SHA256:demo-b' })
    const ownProxy: ProxyDef = { ...src.proxy, id: newId(), name: 'Мой прокси' }
    await b.proxies.putMany([ownProxy])
    await b.macros.save([{ id: newId(), name: 'свой', commands: 'ls', enter: true, delay: 0, scope: { type: 'all' }, hotkey: 'Ctrl+Alt+1' }])

    const preview = await b.transfer.unlock((await b.transfer.open(path)).token, FILE_PASSWORD)
    expect(preview.sessions.find((s) => s.name === 'web')?.duplicate).toBe(true)
    const { result } = await b.transfer.apply({ token: preview.token, ...importAll, settings: false, folder: null })
    expect(result.sessions).toBe(3)
    expect(result.skipped).toBe(1)
    expect(result.proxies).toBe(1) // «Прокси demo» уже есть как «Мой прокси»
    expect(result.notes.join('\n')).toMatch(/198\.51\.100\.5/)
    expect(result.notes.join('\n')).toMatch(/Ctrl\+Alt\+1/)

    const names = sessionsOf(b.sessions.tree).map((s) => s.name)
    expect(names).toEqual(['мой web', 'gate', 'db', 'loose'])
    expect(b.secrets.getPassword(ownWeb.id)).toBe('own-password')
    expect(b.knownHosts.lookup('198.51.100.5', 22)).toMatchObject([{ key: KEY_B }])
    expect(b.proxies.list.map((p) => p.name)).toEqual(['Мой прокси', 'Прокси на gate'])
    // Своя горячая клавиша осталась у своего макроса.
    expect(b.macros.list.find((m) => m.name === 'uptime')?.hotkey).toBe('')
    // Ссылки на пропущенный повтор идут к своей сессии, на прокси-повтор — к своему прокси.
    const loose = sessionsOf(b.sessions.tree).find((s) => s.name === 'loose')!
    expect(b.macros.list.find((m) => m.name === 'только loose')?.scope).toEqual({ type: 'some', local: false, folders: [], sessions: [loose.id] })
    expect(b.proxies.list.find((p) => p.name === 'Прокси на gate')?.managed?.sessionId).toBe(sessionsOf(b.sessions.tree).find((s) => s.name === 'gate')!.id)
    // Свой прокси без пароля — пароль из файла ставится, раз своего нет.
    expect(b.secrets.getProxyPassword(ownProxy.id)).toBe(PROXY_PASSWORD)
  })

  it('без паролей можно выгрузить и без шифрования; пароли без шифрования — нельзя', async () => {
    const a = await makeApp()
    const src = await seed(a)
    expect(() => a.transfer.precheck(a.transfer.checkExport({ sessionIds: [src.web.id], secrets: true, password: null }))).toThrow(/зашифрованный/)
    expect(() => a.transfer.precheck(a.transfer.checkExport({ sessionIds: [src.web.id], password: 'short' }))).toThrow(/не короче 8/)
    expect(() => a.transfer.precheck(a.transfer.checkExport({ sessionIds: [], password: null }))).toThrow(/Нечего выгружать/)

    const path = join(a.dir, 'plain.termion')
    const out = await a.transfer.exportTo(path, a.transfer.checkExport({ sessionIds: [src.web.id, 'feedfacefeedfacefeedface'], proxies: false, password: null }))
    expect(out.contents).toMatchObject({ sessions: 1, folders: 1, proxies: 0, secrets: 0 })
    expect(readFileSync(path, 'utf8')).not.toContain(SERVER_PASSWORD)

    // Прокси не выгружен — сессия будет подключаться напрямую, об этом сказано.
    const b = await makeApp()
    const preview = await b.transfer.open(path)
    expect(preview.locked).toBe(false)
    const { result } = await b.transfer.apply({ token: preview.token, ...importAll, folder: null })
    expect(result.sessions).toBe(1)
    expect(result.notes.join('\n')).toMatch(/напрямую/)
    const [web] = sessionsOf(b.sessions.tree)
    expect(web.via).toBeUndefined()
    expect(web.fallback).toBeUndefined() // запасной путь шёл через gate, его нет в файле
    expect(b.secrets.getPassword(web.id)).toBeNull()
  })

  it('изменённый, чужой и слишком «тяжёлый» файл не открывается', async () => {
    const a = await makeApp()
    const src = await seed(a)
    const path = join(a.dir, 'x.termion')
    await a.transfer.exportTo(path, a.transfer.checkExport({ sessionIds: [src.web.id], secrets: true, password: FILE_PASSWORD }))
    const file = JSON.parse(readFileSync(path, 'utf8'))

    const tampered = structuredClone(file)
    const data = Buffer.from(tampered.sealed.data, 'base64')
    data[5] ^= 1
    tampered.sealed.data = data.toString('base64')
    writeFileSync(path, JSON.stringify(tampered))
    const b = await makeApp()
    const t = await b.transfer.open(path)
    await expect(b.transfer.unlock(t.token, FILE_PASSWORD)).rejects.toMatchObject({ code: 'password' })

    const heavy = structuredClone(file)
    heavy.sealed.N = 1 << 22
    writeFileSync(path, JSON.stringify(heavy))
    const h = await b.transfer.open(path)
    await expect(b.transfer.unlock(h.token, FILE_PASSWORD)).rejects.toMatchObject({ code: 'damaged' })

    expect(() => parseFile('{"hello": 1}')).toThrow(/не файл переноса/)
    expect(() => parseFile('not json')).toThrow(/не файл переноса/)
    expect(() => parseFile(JSON.stringify({ ...file, version: 2 }))).toThrow(/более новой версией/)
    writeFileSync(path, 'x'.repeat(100))
    await expect(b.transfer.open(path)).rejects.toThrow(/не файл переноса/)
  })

  it('повреждённые записи в файле пропускаются, лимит записей соблюдается', () => {
    const good = session({ name: 'ok', host: '192.0.2.1' })
    const { payload, notes } = checkPayload({
      tree: [good, { type: 'session', id: 'bad', name: '', host: '' }],
      macros: [{ id: 'x' }],
      proxies: [{ id: newId(), name: 'p', kind: 'ftp', host: '192.0.2.2', port: 1 }],
      knownHosts: { 'not-an-id': [], '[192.0.2.1]:22': [{ keyType: 'ssh-ed25519', key: '<script>', fingerprint: 'x' }] },
      secrets: { sessions: { [good.id]: 'pw', 'bad id!': 'pw' } }
    })
    expect(sessionsOf(payload.tree).map((s) => s.name)).toEqual(['ok'])
    expect(payload.macros).toEqual([])
    expect(payload.proxies).toEqual([])
    expect(payload.knownHosts).toEqual({})
    expect(payload.secrets.sessions).toEqual({ [good.id]: 'pw' })
    expect(notes).toHaveLength(3)

    const many: TreeNode[] = Array.from({ length: LIMITS.maxNodes - 1 }, (_, i) => session({ name: `s${i}`, host: '192.0.2.1', port: 1000 + (i % 60000) , username: `u${i}` }))
    const target = { tree: many, macros: [], proxies: [], settings: DEFAULT_SETTINGS }
    expect(() => mergeImport({ ...payload, tree: [session({ name: 'one', host: '203.0.113.1' })] }, target, { ...importAll, folder: null })).not.toThrow()
    expect(() =>
      mergeImport({ ...payload, tree: [session({ name: 'one', host: '203.0.113.1' })] }, target, { ...importAll, folder: 'Импорт' })
    ).toThrow(/не больше 5000/)
  })

  it('без «пропускать повторы» добавляет копии, а маршрут через себя не появляется', () => {
    const gate = session({ name: 'gate', host: '192.0.2.20' })
    const web = session({ name: 'web', host: '198.51.100.5', via: { type: 'jump', sessionId: gate.id }, fallback: { type: 'direct' } })
    const payload = checkPayload({ tree: [gate, web] }).payload
    const target = { tree: [{ ...gate }], macros: [], proxies: [], settings: DEFAULT_SETTINGS }
    const copies = mergeImport(payload, target, { ...importAll, skipDuplicates: false, folder: null })
    expect(copies.result).toMatchObject({ sessions: 2, skipped: 0 })
    const list = sessionsOf(copies.tree)
    expect(list).toHaveLength(3)
    const newWeb = list[2]
    expect(newWeb.via).toEqual({ type: 'jump', sessionId: list[1].id })
    expect(newWeb.fallback).toEqual({ type: 'direct' })

    const linked = mergeImport(payload, target, { ...importAll, folder: null })
    expect(linked.result).toMatchObject({ sessions: 1, skipped: 1 })
    expect(findSession(linked.tree, sessionsOf(linked.tree)[1].id)?.via).toEqual({ type: 'jump', sessionId: gate.id })
  })
})
