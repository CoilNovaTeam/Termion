// Перенос данных в файл и из файла: сессии с папками, макросы, прокси, настройки, доверенные
// ключи серверов и (по желанию) сохранённые пароли — для другого компьютера с Termion.
//
// Файл .termion — JSON. Если в нём пароли, всё содержимое шифруется паролем файла:
// scrypt (N = 2^15) → AES-256-GCM. Без пароля видно только, сколько чего в файле.
// Файлы ключей (id_ed25519 и т. п.) не переносятся.
//
// При загрузке всё проверяется так же, как собственные файлы программы, идентификаторы
// выдаются новые, а ссылки (маршруты, запасные пути, области макросов, обзор серверов)
// переводятся на новые записи — или на уже существующие, если такие пропущены как повторы.

import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { basename } from 'node:path'
import type {
  ExportRequest,
  ExportResult,
  ImportPreview,
  ImportRequest,
  ImportResult,
  ImportSessionPreview,
  Macro,
  MacroScope,
  ProxyDef,
  SessionFallback,
  SessionNode,
  SessionRoute,
  Settings,
  TransferContents,
  TreeNode
} from '@shared/types'
import { newId, sessionIds, walk } from '@shared/tree'
import {
  LIMITS,
  ValidationError,
  checkMacros,
  checkProxy,
  checkTree,
  isValidId,
  normalizeName,
  normalizeSettings
} from '@shared/validate'
import type { KnownHostsStore, KnownKey } from './knownHosts'
import type { MacrosStore } from './macros'
import type { ProxiesStore } from './proxies'
import type { SecretsStore } from './secrets'
import type { SessionsStore } from './sessions'
import type { SettingsStore } from './settings'

export const TRANSFER_FORMAT = 'termion-transfer'
export const TRANSFER_VERSION = 1
export const TRANSFER_EXT = 'termion'
/** Больше — точно не наш файл (5000 сессий с паролями — пара мегабайт). */
export const MAX_TRANSFER_BYTES = 16 * 1024 * 1024
export const MIN_TRANSFER_PASSWORD = 8
const MAX_TRANSFER_PASSWORD = 1024

const KDF = { N: 1 << 15, r: 8, p: 1 }
const AAD = Buffer.from('termion-transfer-v1')

export type HostKey = Omit<KnownKey, 'addedAt'>

export interface TransferSecrets {
  /** id сессии → пароль. */
  sessions: Record<string, string>
  /** id прокси → пароль. */
  proxies: Record<string, string>
  /** Путь к файлу ключа → фраза-пароль. */
  keys: Record<string, string>
}

export interface TransferPayload {
  tree: TreeNode[]
  macros: Macro[]
  proxies: ProxyDef[]
  settings: Settings | null
  /** [host]:port → ключи. */
  knownHosts: Record<string, HostKey[]>
  secrets: TransferSecrets
}

interface Sealed {
  kdf: 'scrypt'
  N: number
  r: number
  p: number
  salt: string
  iv: string
  tag: string
  data: string
}

export interface TransferFile {
  format: typeof TRANSFER_FORMAT
  version: number
  createdAt: string
  app: string
  contents: TransferContents
  encrypted: boolean
  payload?: unknown
  sealed?: unknown
}

export class TransferError extends Error {
  constructor(
    message: string,
    readonly code: 'format' | 'password' | 'damaged' | 'limit' = 'format'
  ) {
    super(message)
    this.name = 'TransferError'
  }
}

// ---------- шифрование ----------

function deriveKey(password: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Памяти scrypt нужно 128·N·r байт; запас — на служебное.
    scryptCb(password.normalize('NFC'), salt, 32, { N, r, p, maxmem: 128 * N * r * 2 + 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key)
    )
  })
}

export async function seal(payload: TransferPayload, password: string): Promise<Sealed> {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = await deriveKey(password, salt, KDF.N, KDF.r, KDF.p)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(AAD)
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
  return {
    kdf: 'scrypt',
    ...KDF,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  }
}

export async function unseal(sealed: unknown, password: string): Promise<unknown> {
  const s = isRecord(sealed) ? sealed : {}
  const N = Number(s.N)
  const r = Number(s.r)
  const p = Number(s.p)
  // Чужой файл не должен заставить считать scrypt с гигабайтами памяти или минутами времени.
  const powerOfTwo = Number.isInteger(N) && N > 0 && (N & (N - 1)) === 0
  // Не больше 64 МБ памяти и доли секунды: N до 2^16, r до 8.
  if (s.kdf !== 'scrypt' || !powerOfTwo || N < 1 << 14 || N > 1 << 16 || !Number.isInteger(r) || r < 1 || r > 8 || !Number.isInteger(p) || p < 1 || p > 2) {
    throw new TransferError('Файл повреждён: неизвестный способ шифрования.', 'damaged')
  }
  const b64 = (v: unknown) => (typeof v === 'string' ? Buffer.from(v, 'base64') : Buffer.alloc(0))
  const salt = b64(s.salt)
  const iv = b64(s.iv)
  const tag = b64(s.tag)
  const data = b64(s.data)
  if (salt.length < 16 || iv.length !== 12 || tag.length !== 16 || !data.length) throw new TransferError('Файл повреждён.', 'damaged')
  const key = await deriveKey(password, salt, N, r, p)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(AAD)
  decipher.setAuthTag(tag)
  let plain: Buffer
  try {
    plain = Buffer.concat([decipher.update(data), decipher.final()])
  } catch {
    throw new TransferError('Пароль не подходит (или файл изменён после выгрузки).', 'password')
  }
  try {
    return JSON.parse(plain.toString('utf8')) as unknown
  } catch {
    throw new TransferError('Файл повреждён.', 'damaged')
  }
}

// ---------- выгрузка ----------

export interface TransferSource {
  tree: readonly TreeNode[]
  macros: readonly Macro[]
  proxies: readonly ProxyDef[]
  settings: Settings
  knownHost(host: string, port: number): HostKey[]
  sessionPassword(id: string): string | null
  proxyPassword(id: string): string | null
  passphrase(keyPath: string): string | null
}

/** Дерево только с выбранными сессиями; папки без них не попадают. */
export function pruneTree(tree: readonly TreeNode[], keep: ReadonlySet<string>): TreeNode[] {
  const out: TreeNode[] = []
  for (const node of tree) {
    if (node.type === 'session') {
      if (keep.has(node.id)) out.push(node)
    } else {
      const children = pruneTree(node.children, keep)
      if (children.length) out.push({ ...node, children })
    }
  }
  return out
}

const hostKeyId = (host: string, port: number) => `[${host.toLowerCase()}]:${port}`

export function buildPayload(src: TransferSource, req: ExportRequest): TransferPayload {
  const tree = pruneTree(src.tree, new Set(req.sessionIds))
  const sessions: SessionNode[] = []
  walk(tree, (n) => {
    if (n.type === 'session') sessions.push(n)
  })
  const proxies = req.proxies ? [...src.proxies] : []
  const payload: TransferPayload = {
    tree,
    macros: req.macros ? [...src.macros] : [],
    proxies,
    settings: req.settings ? src.settings : null,
    knownHosts: {},
    secrets: { sessions: {}, proxies: {}, keys: {} }
  }
  if (req.knownHosts) {
    for (const s of sessions) {
      const keys = src.knownHost(s.host, s.port)
      if (keys.length) payload.knownHosts[hostKeyId(s.host, s.port)] = keys.map(({ keyType, key, fingerprint }) => ({ keyType, key, fingerprint }))
    }
  }
  if (req.secrets) {
    for (const s of sessions) {
      const pw = src.sessionPassword(s.id)
      if (pw) payload.secrets.sessions[s.id] = pw
      if (s.auth === 'key' && s.keyPath) {
        const pp = src.passphrase(s.keyPath)
        if (pp) payload.secrets.keys[s.keyPath] = pp
      }
    }
    for (const p of proxies) {
      const pw = src.proxyPassword(p.id)
      if (pw) payload.secrets.proxies[p.id] = pw
    }
  }
  return payload
}

export function contentsOf(payload: TransferPayload): TransferContents {
  let sessions = 0
  let folders = 0
  walk(payload.tree, (n) => (n.type === 'session' ? sessions++ : folders++))
  return {
    sessions,
    folders,
    macros: payload.macros.length,
    proxies: payload.proxies.length,
    settings: !!payload.settings,
    knownHosts: Object.keys(payload.knownHosts).length,
    secrets: Object.keys(payload.secrets.sessions).length + Object.keys(payload.secrets.proxies).length + Object.keys(payload.secrets.keys).length
  }
}

export function passwordProblem(password: string): string | null {
  if ([...password].length < MIN_TRANSFER_PASSWORD) return `Пароль файла — не короче ${MIN_TRANSFER_PASSWORD} знаков.`
  if (password.length > MAX_TRANSFER_PASSWORD) return 'Слишком длинный пароль файла.'
  return null
}

export async function buildFile(payload: TransferPayload, password: string | null, app: string, now = new Date()): Promise<TransferFile> {
  const contents = contentsOf(payload)
  if (contents.secrets && password === null) throw new TransferError('Пароли выгружаются только в зашифрованный файл — задайте пароль файла.')
  if (password !== null) {
    const problem = passwordProblem(password)
    if (problem) throw new TransferError(problem)
  }
  const head = { format: TRANSFER_FORMAT, version: TRANSFER_VERSION, createdAt: now.toISOString(), app, contents } as const
  if (password === null) return { ...head, encrypted: false, payload }
  return { ...head, encrypted: true, sealed: await seal(payload, password) }
}

// ---------- чтение файла ----------

/** Заголовок файла: наш ли это файл и что в нём (содержимое ещё не проверено). */
export function parseFile(text: string): TransferFile {
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new TransferError('Это не файл переноса Termion.')
  }
  if (!isRecord(raw) || raw.format !== TRANSFER_FORMAT) throw new TransferError('Это не файл переноса Termion.')
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) throw new TransferError('Файл повреждён.', 'damaged')
  if (raw.version > TRANSFER_VERSION) throw new TransferError('Файл сделан более новой версией Termion — обновите программу, чтобы его открыть.')
  const c = isRecord(raw.contents) ? raw.contents : {}
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 1_000_000) : 0)
  const encrypted = raw.encrypted === true
  if (encrypted ? !isRecord(raw.sealed) : !isRecord(raw.payload)) throw new TransferError('Файл повреждён.', 'damaged')
  return {
    format: TRANSFER_FORMAT,
    version: raw.version,
    createdAt: typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt)) ? raw.createdAt.slice(0, 40) : '',
    app: typeof raw.app === 'string' ? raw.app.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 40) : '',
    contents: {
      sessions: n(c.sessions),
      folders: n(c.folders),
      macros: n(c.macros),
      proxies: n(c.proxies),
      settings: c.settings === true,
      knownHosts: n(c.knownHosts),
      secrets: n(c.secrets)
    },
    encrypted,
    payload: encrypted ? undefined : raw.payload,
    sealed: encrypted ? raw.sealed : undefined
  }
}

/** Содержимое файла после проверки: всё, что не прошло, отбрасывается (с пояснением в notes). */
export function checkPayload(raw: unknown): { payload: TransferPayload; notes: string[] } {
  const r = isRecord(raw) ? raw : {}
  const notes: string[] = []
  const { tree, dropped } = checkTree(r.tree ?? [], false)
  if (dropped.length) notes.push(`Пропущены повреждённые записи в списке сессий: ${dropped.length}.`)
  const macros = checkMacros(r.macros ?? [], false)
  if (macros.dropped.length) notes.push(`Пропущены повреждённые макросы: ${macros.dropped.length}.`)
  const proxies: ProxyDef[] = []
  const proxyIds = new Set<string>()
  for (const p of Array.isArray(r.proxies) ? r.proxies.slice(0, LIMITS.proxies) : []) {
    const checked = checkProxy(p)
    if (typeof checked === 'string' || proxyIds.has(checked.id)) {
      notes.push(`Пропущен прокси: ${typeof checked === 'string' ? checked : 'повтор идентификатора'}.`)
      continue
    }
    proxyIds.add(checked.id)
    proxies.push(checked)
  }
  const knownHosts: TransferPayload['knownHosts'] = {}
  if (isRecord(r.knownHosts)) {
    for (const [id, list] of Object.entries(r.knownHosts).slice(0, LIMITS.maxNodes)) {
      if (!/^\[[^\]\s]{1,253}\]:\d{1,5}$/.test(id) || !Array.isArray(list)) continue
      const keys = list
        .filter(isRecord)
        .filter(
          (k) =>
            typeof k.keyType === 'string' &&
            /^[a-z0-9@.-]{1,64}$/i.test(k.keyType) &&
            typeof k.key === 'string' &&
            /^[A-Za-z0-9+/=]{16,16384}$/.test(k.key) &&
            typeof k.fingerprint === 'string' &&
            k.fingerprint.length <= 200
        )
        .slice(0, 8)
        .map((k) => ({ keyType: k.keyType as string, key: k.key as string, fingerprint: k.fingerprint as string }))
      if (keys.length) knownHosts[id.toLowerCase()] = keys
    }
  }
  const s = isRecord(r.secrets) ? r.secrets : {}
  const strings = (v: unknown, keyOk: (k: string) => boolean): Record<string, string> => {
    const out: Record<string, string> = {}
    if (!isRecord(v)) return out
    for (const [k, val] of Object.entries(v)) {
      if (keyOk(k) && typeof val === 'string' && val.length > 0 && val.length <= LIMITS.passwordLength) out[k] = val
    }
    return out
  }
  return {
    payload: {
      tree,
      macros: macros.macros,
      proxies,
      settings: isRecord(r.settings) ? normalizeSettings(r.settings) : null,
      knownHosts,
      secrets: {
        sessions: strings(s.sessions, isValidId),
        proxies: strings(s.proxies, isValidId),
        keys: strings(s.keys, (k) => k.length > 0 && k.length <= LIMITS.keyPathLength && !/[\u0000-\u001f]/.test(k))
      }
    },
    notes
  }
}

const sessionKey = (s: Pick<SessionNode, 'host' | 'port' | 'username'>) => `${s.host.toLowerCase()}|${s.port}|${s.username}`
const proxyKey = (p: Pick<ProxyDef, 'host' | 'port' | 'username' | 'kind'>) => `${p.kind}|${p.host.toLowerCase()}|${p.port}|${p.username}`

/** Что увидит пользователь перед загрузкой. */
export function previewOf(payload: TransferPayload, existingTree: readonly TreeNode[]): Pick<ImportPreview, 'sessions' | 'macros' | 'proxies'> {
  const existing = new Set<string>()
  walk(existingTree, (n) => {
    if (n.type === 'session') existing.add(sessionKey(n))
  })
  const sessions: ImportSessionPreview[] = []
  const path: string[] = []
  walk(payload.tree, (n, depth) => {
    path.length = depth
    if (n.type === 'folder') {
      path[depth] = n.name
      return
    }
    sessions.push({
      name: n.name,
      folder: path.join(' / '),
      host: n.host,
      port: n.port,
      username: n.username,
      duplicate: existing.has(sessionKey(n)),
      keyFile: n.auth === 'key' && !!n.keyPath
    })
  })
  return { sessions, macros: payload.macros.map((m) => m.name), proxies: payload.proxies.map((p) => p.name) }
}

// ---------- загрузка ----------

export interface MergeTarget {
  tree: readonly TreeNode[]
  macros: readonly Macro[]
  proxies: readonly ProxyDef[]
  settings: Settings
}

export interface MergeOutcome {
  tree: TreeNode[]
  macros: Macro[]
  /** Новые прокси (их нужно добавить в список). */
  proxies: ProxyDef[]
  settings: Settings | null
  /** Пароли и фразы-пароли под id этой программы (ставятся, только если своих ещё нет). */
  secrets: TransferSecrets
  knownHosts: TransferPayload['knownHosts']
  result: Omit<ImportResult, 'knownHosts' | 'secrets'>
}

export type MergeOptions = Omit<ImportRequest, 'token'>

/**
 * Влить содержимое файла в текущие данные: новые id, ссылки — на новые или существующие
 * записи. То, на что сослаться нечем (прокси не загружается, сервер не выгружен), убирается.
 */
export function mergeImport(payload: TransferPayload, target: MergeTarget, req: MergeOptions, now = new Date()): MergeOutcome {
  const notes: string[] = []
  const sessionMap = new Map<string, string>()
  const folderMap = new Map<string, string>()
  const proxyMap = new Map<string, string>()
  const macroMap = new Map<string, string>()

  // Прокси. Такой же прокси (вид, адрес, порт, логин) уже есть — ссылки идут к нему,
  // даже если прокси из файла не загружаются.
  const proxyByKey = new Map(target.proxies.map((p) => [proxyKey(p), p.id]))
  const newProxies: ProxyDef[] = []
  for (const p of payload.proxies) {
    const same = proxyByKey.get(proxyKey(p))
    if (same) {
      proxyMap.set(p.id, same)
      continue
    }
    if (!req.proxies) continue
    if (target.proxies.length + newProxies.length >= LIMITS.proxies) {
      notes.push(`Прокси «${p.name}» не загружен: в списке уже ${LIMITS.proxies} прокси.`)
      continue
    }
    const id = newId()
    proxyMap.set(p.id, id)
    proxyByKey.set(proxyKey(p), id)
    newProxies.push({ ...p, id })
  }

  // Макросы: id нужны до сессий (макрос при входе).
  const toAdd: Macro[] = []
  if (req.macros) {
    for (const m of payload.macros) {
      if (target.macros.length + toAdd.length >= LIMITS.maxMacros) {
        notes.push(`Макрос «${m.name}» не загружен: макросов уже ${LIMITS.maxMacros}.`)
        continue
      }
      macroMap.set(m.id, newId())
      toAdd.push(m)
    }
  }

  // Сессии. Повтор (адрес, порт, пользователь) пропускается — ссылки идут к своей сессии.
  const existing = new Map<string, string>()
  let total = 0
  walk(target.tree, (n) => {
    total++
    if (n.type === 'session') existing.set(sessionKey(n), n.id)
  })
  let skipped = 0
  const pick = (nodes: readonly TreeNode[]): TreeNode[] => {
    const out: TreeNode[] = []
    for (const n of nodes) {
      if (n.type === 'folder') {
        const children = pick(n.children)
        if (children.length) {
          folderMap.set(n.id, newId())
          out.push({ ...n, children })
        }
        continue
      }
      const same = existing.get(sessionKey(n))
      if (same && req.skipDuplicates) {
        sessionMap.set(n.id, same)
        skipped++
        continue
      }
      sessionMap.set(n.id, newId())
      out.push(n)
    }
    return out
  }
  const picked = req.sessions ? pick(payload.tree) : []

  // Ссылки — на новые id (на сервер из файла можно сослаться, только когда известны все id).
  const remapRoute = (r: SessionRoute, self: string): SessionRoute | undefined => {
    if (r.type === 'proxy') {
      const id = proxyMap.get(r.proxyId)
      return id ? { type: 'proxy', proxyId: id } : undefined
    }
    const id = sessionMap.get(r.sessionId)
    return id && id !== self ? { type: 'jump', sessionId: id } : undefined
  }
  let lostRoutes = 0
  let added = 0
  const relink = (nodes: readonly TreeNode[]): TreeNode[] =>
    nodes.map((n): TreeNode => {
      if (n.type === 'folder') return { ...n, id: folderMap.get(n.id)!, children: relink(n.children) }
      const id = sessionMap.get(n.id)!
      added++
      const { via: oldVia, fallback: oldFallback, onConnect: oldMacro, ...rest } = n
      const s: SessionNode = { ...rest, id }
      const via = oldVia ? remapRoute(oldVia, id) : undefined
      if (oldVia && !via) lostRoutes++
      if (via) s.via = via
      let fallback: SessionFallback | undefined
      if (oldFallback?.type === 'direct') fallback = via ? { type: 'direct' } : undefined
      else if (oldFallback) fallback = remapRoute(oldFallback, id)
      if (fallback && !sameFallback(fallback, via)) s.fallback = fallback
      if (s.tunnels) s.tunnels = s.tunnels.map((t) => ({ ...t, id: newId() }))
      const macro = oldMacro ? macroMap.get(oldMacro) : undefined
      if (macro) s.onConnect = macro
      return s
    })
  const imported = relink(picked)
  if (lostRoutes) {
    notes.push(
      lostRoutes === 1
        ? 'У одной сессии маршрут шёл через прокси или сервер, которых нет в загрузке, — она будет подключаться напрямую.'
        : `У ${lostRoutes} сессий маршрут шёл через прокси или серверы, которых нет в загрузке, — они будут подключаться напрямую.`
    )
  }
  let importedNodes = 0
  walk(imported, () => importedNodes++)
  if (total + importedNodes + (req.folder !== null && imported.length ? 1 : 0) > LIMITS.maxNodes) {
    throw new TransferError(`Слишком много записей: в списке может быть не больше ${LIMITS.maxNodes} сессий и папок вместе.`, 'limit')
  }

  let folderId: string | null = null
  let tree: TreeNode[] = [...target.tree]
  if (imported.length) {
    if (req.folder !== null) {
      folderId = newId()
      const name = normalizeName(req.folder) ?? `Импорт ${now.toLocaleDateString('ru-RU')}`
      tree = [...tree, { type: 'folder', id: folderId, name, expanded: true, children: imported }]
    } else tree = [...tree, ...imported]
  }

  // Прокси Termion на сервере: «чей» — по новому id сервера; без сервера — обычный прокси из списка.
  for (const p of newProxies) {
    if (!p.managed) continue
    const server = sessionMap.get(p.managed.sessionId)
    p.managed = server ? { ...p.managed, sessionId: server } : null
  }

  // Макросы: области — на новые папки и сессии; занятая горячая клавиша не переносится.
  const macros = [...target.macros]
  const hotkeys = new Set(target.macros.map((m) => m.hotkey).filter(Boolean))
  for (const m of toAdd) {
    const hotkey = m.hotkey && !hotkeys.has(m.hotkey) ? m.hotkey : ''
    if (m.hotkey && !hotkey) notes.push(`У макроса «${m.name}» не перенесена клавиша ${m.hotkey}: она уже занята.`)
    if (hotkey) hotkeys.add(hotkey)
    macros.push({ ...m, id: macroMap.get(m.id)!, scope: remapScope(m.scope, folderMap, sessionMap), hotkey })
  }

  // Настройки — из файла; на обзоре — свои серверы и загруженные.
  let settings: Settings | null = null
  if (req.settings && payload.settings) {
    const servers = [...target.settings.dashboard.servers]
    for (const old of payload.settings.dashboard.servers) {
      const id = sessionMap.get(old)
      if (id && !servers.includes(id) && servers.length < LIMITS.dashboardServers) servers.push(id)
    }
    settings = normalizeSettings({ ...payload.settings, dashboard: { ...payload.settings.dashboard, servers } })
  }

  // Пароли — под новыми id; у пропущенных повторов — только если своего пароля нет.
  const secrets: TransferSecrets = { sessions: {}, proxies: {}, keys: {} }
  if (req.secrets) {
    for (const [old, pw] of Object.entries(payload.secrets.sessions)) {
      const id = sessionMap.get(old)
      if (id) secrets.sessions[id] = pw
    }
    for (const [old, pw] of Object.entries(payload.secrets.proxies)) {
      const id = proxyMap.get(old)
      if (id) secrets.proxies[id] = pw
    }
    if (req.sessions) {
      const paths = new Set<string>()
      walk(payload.tree, (n) => {
        if (n.type === 'session' && sessionMap.has(n.id) && n.keyPath) paths.add(n.keyPath)
      })
      for (const [path, pp] of Object.entries(payload.secrets.keys)) if (paths.has(path)) secrets.keys[path] = pp
    }
  }

  return {
    tree,
    macros,
    proxies: newProxies,
    settings,
    secrets,
    knownHosts: req.knownHosts ? payload.knownHosts : {},
    result: { sessions: added, skipped, macros: toAdd.length, proxies: newProxies.length, settings: !!settings, folderId, notes }
  }
}

function sameFallback(fallback: SessionFallback, via: SessionRoute | undefined): boolean {
  if (fallback.type === 'direct') return !via
  if (!via) return false
  return fallback.type === 'proxy' ? via.type === 'proxy' && via.proxyId === fallback.proxyId : via.type === 'jump' && via.sessionId === fallback.sessionId
}

function remapScope(scope: MacroScope, folders: Map<string, string>, sessions: Map<string, string>): MacroScope {
  if (scope.type === 'all') return scope
  const f = [...new Set(scope.folders.map((id) => folders.get(id)).filter((id): id is string => !!id))]
  const s = [...new Set(scope.sessions.map((id) => sessions.get(id)).filter((id): id is string => !!id))]
  // Ни одного места из старой программы здесь нет — макрос виден везде, а не нигде.
  if (!scope.local && !f.length && !s.length) return { type: 'all' }
  return { type: 'some', local: scope.local, folders: f, sessions: s }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// ---------- служба для окна ----------

export interface TransferDeps {
  sessions: SessionsStore
  macros: MacrosStore
  proxies: ProxiesStore
  settings: SettingsStore
  knownHosts: KnownHostsStore
  secrets: SecretsStore
  appVersion: string
}

interface Pending {
  token: string
  fileName: string
  file: TransferFile
  payload: TransferPayload | null
  notes: string[]
}

export interface ImportApplied {
  result: ImportResult
  /** Новые настройки, если они загружались. */
  settings: Settings | null
}

const asBool = (v: unknown) => v === true

/** Выгрузка в файл и загрузка из файла. Пароли не покидают главный процесс. */
export class TransferService {
  private pending: Pending | null = null

  constructor(private readonly deps: TransferDeps) {}

  /** Запрос из окна: только существующие сессии, только известные поля. */
  checkExport(raw: unknown): ExportRequest {
    const r = isRecord(raw) ? raw : {}
    const known = new Set(sessionIds(this.deps.sessions.tree))
    const ids = Array.isArray(r.sessionIds) ? [...new Set(r.sessionIds.filter((id): id is string => isValidId(id) && known.has(id)))] : []
    return {
      sessionIds: ids,
      macros: asBool(r.macros),
      proxies: asBool(r.proxies),
      settings: asBool(r.settings),
      knownHosts: asBool(r.knownHosts),
      secrets: asBool(r.secrets),
      password: typeof r.password === 'string' ? r.password : null
    }
  }

  /** Проверить запрос до окна выбора файла: ошибка видна сразу, а не после выбора места. */
  precheck(req: ExportRequest): TransferContents {
    return this.payloadFor(req).contents
  }

  async exportTo(path: string, req: ExportRequest): Promise<ExportResult> {
    const { payload, contents } = this.payloadFor(req)
    const file = await buildFile(payload, req.password, `Termion ${this.deps.appVersion}`)
    const text = JSON.stringify(file, null, 1) + '\n'
    // Сначала во временный файл: оборванная запись не испортит прежнюю выгрузку с тем же именем.
    const tmp = `${path}.${process.pid}.tmp`
    try {
      await fsp.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 })
      await fsp.rename(tmp, path)
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined)
      throw err
    }
    return { path, contents }
  }

  private payloadFor(req: ExportRequest): { payload: TransferPayload; contents: TransferContents } {
    const { sessions, macros, proxies, settings, knownHosts, secrets } = this.deps
    if (req.secrets && !secrets.canStore) throw new TransferError('Сохранённые пароли недоступны: шифрование Windows не работает.')
    if (req.password !== null) {
      const problem = passwordProblem(req.password)
      if (problem) throw new TransferError(problem)
    }
    const payload = buildPayload(
      {
        tree: sessions.tree,
        macros: macros.list,
        proxies: proxies.list,
        settings: settings.get(),
        knownHost: (host, port) => knownHosts.lookup(host, port),
        sessionPassword: (id) => secrets.getPassword(id),
        proxyPassword: (id) => secrets.getProxyPassword(id),
        passphrase: (keyPath) => secrets.getPassphrase(keyPath)
      },
      req
    )
    const contents = contentsOf(payload)
    if (!contents.sessions && !contents.macros && !contents.proxies && !contents.settings) throw new TransferError('Нечего выгружать: ничего не выбрано.')
    if (contents.secrets && req.password === null) throw new TransferError('Пароли выгружаются только в зашифрованный файл — задайте пароль файла.')
    return { payload, contents }
  }

  async open(path: string): Promise<ImportPreview> {
    this.pending = null
    const stat = await fsp.stat(path)
    if (!stat.isFile()) throw new TransferError('Это не файл.')
    if (stat.size > MAX_TRANSFER_BYTES) throw new TransferError('Файл слишком большой — это не файл переноса Termion.')
    const file = parseFile(await fsp.readFile(path, 'utf8'))
    const pending: Pending = { token: newId(), fileName: basename(path), file, payload: null, notes: [] }
    if (!file.encrypted) {
      const checked = checkPayload(file.payload)
      pending.payload = checked.payload
      pending.notes = checked.notes
    }
    this.pending = pending
    return this.preview(pending)
  }

  async unlock(token: unknown, password: unknown): Promise<ImportPreview> {
    const pending = this.take(token)
    if (pending.payload) return this.preview(pending)
    if (typeof password !== 'string' || !password || password.length > MAX_TRANSFER_PASSWORD) throw new TransferError('Пароль не подходит.', 'password')
    const checked = checkPayload(await unseal(pending.file.sealed, password))
    // Пока считался ключ, файл могли закрыть или открыть другой.
    if (this.pending !== pending) throw new TransferError('Файл уже закрыт — откройте его снова.')
    pending.payload = checked.payload
    pending.notes = checked.notes
    return this.preview(pending)
  }

  discard(token: unknown): void {
    if (this.pending && this.pending.token === token) this.pending = null
  }

  async apply(raw: unknown): Promise<ImportApplied> {
    const r = isRecord(raw) ? raw : {}
    const pending = this.take(r.token)
    if (!pending.payload) throw new TransferError('Сначала введите пароль файла.', 'password')
    const opts: MergeOptions = {
      sessions: asBool(r.sessions),
      macros: asBool(r.macros),
      proxies: asBool(r.proxies),
      settings: asBool(r.settings),
      knownHosts: asBool(r.knownHosts),
      secrets: asBool(r.secrets),
      skipDuplicates: r.skipDuplicates !== false,
      folder: typeof r.folder === 'string' ? r.folder : null
    }
    const { sessions, macros, proxies, settings, knownHosts, secrets } = this.deps
    const merged = mergeImport(pending.payload, { tree: sessions.tree, macros: macros.list, proxies: proxies.list, settings: settings.get() }, opts)
    // Итог проверяется так же строго, как данные из окна.
    let tree: TreeNode[]
    let macroList: Macro[]
    try {
      tree = checkTree(merged.tree, true).tree
      macroList = checkMacros(merged.macros, true).macros
    } catch (err) {
      if (err instanceof ValidationError) throw new TransferError(`Не получилось загрузить: ${err.message}`, 'limit')
      throw err
    }
    const notes = [...pending.notes, ...merged.result.notes]
    // Порядок важен: сначала прокси (на них ссылаются сессии), потом сессии, потом их пароли.
    if (merged.proxies.length) await proxies.putMany(merged.proxies)
    if (merged.result.sessions) await sessions.save(tree)
    if (merged.result.macros) await macros.save(macroList)
    let secretCount = 0
    const s = merged.secrets
    if (Object.keys(s.sessions).length + Object.keys(s.proxies).length + Object.keys(s.keys).length > 0) {
      if (secrets.canStore) secretCount = await secrets.importMissing(s)
      else notes.push('Пароли не сохранены: шифрование Windows недоступно. Их спросят при подключении.')
    }
    const hosts = await knownHosts.importKeys(merged.knownHosts)
    if (hosts.conflicts.length) {
      const list = hosts.conflicts.slice(0, 5).join(', ') + (hosts.conflicts.length > 5 ? ` и ещё ${hosts.conflicts.length - 5}` : '')
      notes.push(`Не перенесены ключи серверов ${list}: здесь для них уже записаны другие ключи. При подключении Termion покажет разницу и спросит.`)
    }
    const savedSettings = merged.settings ? await settings.save(merged.settings) : null
    this.pending = null
    return {
      result: { ...merged.result, notes, knownHosts: hosts.added, secrets: secretCount },
      settings: savedSettings
    }
  }

  private take(token: unknown): Pending {
    if (!this.pending || typeof token !== 'string' || this.pending.token !== token) throw new TransferError('Файл уже закрыт — откройте его снова.')
    return this.pending
  }

  private preview(p: Pending): ImportPreview {
    const base = { token: p.token, fileName: p.fileName, createdAt: p.file.createdAt, app: p.file.app, encrypted: p.file.encrypted }
    if (!p.payload) return { ...base, locked: true, contents: p.file.contents, sessions: [], macros: [], proxies: [] }
    return { ...base, locked: false, contents: contentsOf(p.payload), ...previewOf(p.payload, this.deps.sessions.tree) }
  }
}
