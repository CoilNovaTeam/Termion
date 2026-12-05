// Метки серверов (своя или от папки), проверка меток и туннелей в sessions.json, новые настройки.

import { describe, expect, it } from 'vitest'
import { markMap, nodeMark, parentMark } from '../src/shared/marks'
import type { TreeNode } from '../src/shared/types'
import { checkSession, checkTree, checkTunnel, normalizeSettings } from '../src/shared/validate'

const session = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'session' as const,
  id,
  name: id,
  host: '203.0.113.10',
  port: 22,
  username: 'deploy',
  auth: 'key' as const,
  keyPath: '',
  ...extra
})

const tree: TreeNode[] = [
  {
    type: 'folder',
    id: 'f-prod',
    name: 'Продакшн',
    expanded: true,
    mark: 'prod',
    children: [
      session('s-web'),
      session('s-own', { mark: 'test' }),
      session('s-none', { mark: 'none' }),
      { type: 'folder', id: 'f-inner', name: 'Внутри', expanded: true, children: [session('s-deep')] }
    ]
  },
  session('s-free'),
  session('s-dev', { mark: 'dev' })
]

describe('метки серверов', () => {
  it('своя метка важнее папки; «без метки» снимает метку папки; вложенные папки наследуют', () => {
    expect(nodeMark(tree, 's-web')).toBe('prod')
    expect(nodeMark(tree, 's-own')).toBe('test')
    expect(nodeMark(tree, 's-none')).toBeNull()
    expect(nodeMark(tree, 's-deep')).toBe('prod')
    expect(nodeMark(tree, 's-free')).toBeNull()
    expect(nodeMark(tree, 's-dev')).toBe('dev')
    expect(nodeMark(tree, 'missing')).toBeNull()
    expect(parentMark(tree, 's-own')).toBe('prod')
  })

  it('карта меток для всего дерева совпадает с поштучной проверкой', () => {
    const map = markMap(tree)
    for (const id of ['s-web', 's-own', 's-none', 's-deep', 's-free', 's-dev', 'f-prod', 'f-inner']) expect(map.get(id) ?? null).toBe(nodeMark(tree, id))
  })

  it('метки в sessions.json: неизвестные отбрасываются', () => {
    expect(checkSession(session('s1', { mark: 'prod' }))).toMatchObject({ mark: 'prod' })
    expect(checkSession(session('s1', { mark: 'none' }))).toMatchObject({ mark: 'none' })
    expect(checkSession(session('s1', { mark: 'staging' }))).not.toHaveProperty('mark')
    const { tree: checked } = checkTree([{ type: 'folder', id: 'f1', name: 'Папка', expanded: true, mark: 'dev', children: [] }], true)
    expect(checked[0]).toMatchObject({ mark: 'dev' })
    const { tree: bad } = checkTree([{ type: 'folder', id: 'f1', name: 'Папка', expanded: true, mark: 'none', children: [] }], true)
    expect(bad[0]).not.toHaveProperty('mark')
  })
})

describe('туннели в сессии', () => {
  it('проверка туннеля: порты, адрес, вид; у SOCKS адрес не нужен', () => {
    expect(checkTunnel({ id: 't1', kind: 'local', listenPort: 15432, host: 'db.internal', port: 5432, name: ' База ', auto: true })).toEqual({
      id: 't1',
      kind: 'local',
      name: 'База',
      listenPort: 15432,
      host: 'db.internal',
      port: 5432,
      auto: true
    })
    expect(checkTunnel({ id: 't2', kind: 'socks', listenPort: 1080, host: 'x y', port: 'abc' })).toMatchObject({ kind: 'socks', host: '', port: 0, auto: false })
    expect(checkTunnel({ id: 't3', kind: 'local', listenPort: 70000, host: 'db', port: 5432 })).toBe('некорректный порт')
    expect(checkTunnel({ id: 't4', kind: 'remote', listenPort: 8080, host: 'bad host', port: 3000 })).toBe('некорректный адрес назначения')
    expect(checkTunnel({ id: 't5', kind: 'udp', listenPort: 53, host: 'dns', port: 53 })).toBe('неизвестный вид')
  })

  it('сессия с туннелями: повтор id или испорченный туннель — ошибка всей записи', () => {
    const ok = checkSession(session('s1', { tunnels: [{ id: 't1', kind: 'local', listenPort: 8080, host: 'localhost', port: 80 }] }))
    expect(ok).toMatchObject({ tunnels: [{ id: 't1', listenPort: 8080 }] })
    expect(checkSession(session('s1', { tunnels: [] }))).not.toHaveProperty('tunnels')
    const dup = { id: 't1', kind: 'socks', listenPort: 1080 }
    expect(checkSession(session('s1', { tunnels: [dup, dup] }))).toBe('туннель: повтор идентификатора')
    expect(checkSession(session('s1', { tunnels: 'x' }))).toBe('некорректный список туннелей')
  })
})

describe('новые настройки', () => {
  it('по умолчанию: подсветка, вопросы на боевых и уведомления включены; тема окна по системе — нет', () => {
    const s = normalizeSettings({})
    expect(s.terminal.highlight).toBe(true)
    expect(s.terminal.scheme).toBe('theme')
    expect(s.safety).toEqual({ confirmProd: true })
    expect(s.notify).toEqual({ commands: true, servers: true })
    expect(s.theme).toBe('graphite')
    expect(s.accent).toBeNull()
    expect(s.glass).toBe(false)
  })

  it('темы, акцент и схема терминала: неизвестное заменяется значением по умолчанию', () => {
    const s = normalizeSettings({
      theme: 'system',
      systemThemes: { light: 'sand', dark: 'nope' },
      accent: '#FFAA00',
      glass: true,
      terminal: { scheme: 'midnight', highlight: false },
      safety: { confirmProd: false },
      notify: { commands: false, servers: 'yes' }
    })
    expect(s.theme).toBe('system')
    expect(s.systemThemes).toEqual({ light: 'sand', dark: 'graphite' })
    expect(s.accent).toBe('#ffaa00')
    expect(s.glass).toBe(true)
    expect(s.terminal).toMatchObject({ scheme: 'midnight', highlight: false })
    expect(s.safety.confirmProd).toBe(false)
    expect(s.notify).toEqual({ commands: false, servers: true })
    expect(normalizeSettings({ theme: 'neon', accent: 'red' })).toMatchObject({ theme: 'graphite', accent: null })
  })
})
