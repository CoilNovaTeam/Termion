import { join } from 'node:path'
import { addVisit, USAGE_KEEP } from '@shared/dashboard'
import { isWithin, rebase } from '@shared/remotePath'
import type { RecentFile, UsageMap, UsageSnapshot } from '@shared/types'
import { isValidId, normalizeRemotePath } from '@shared/validate'
import { JsonFile, type LoadResult } from './jsonFile'

interface UsageData {
  version: 1
  /** Когда подключались к сессии (мс), по id сессии. */
  visits: UsageMap
  /** Недавно открытые файлы на серверах, новые первыми. */
  files: RecentFile[]
}

/** Сколько недавних файлов помнить (на все сессии вместе). */
export const RECENT_FILES = 40

const empty = (): UsageData => ({ version: 1, visits: {}, files: [] })

function parseFiles(raw: unknown): RecentFile[] {
  if (!Array.isArray(raw)) return []
  const out: RecentFile[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const r = typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {}
    const path = normalizeRemotePath(r.path)
    if (!isValidId(r.sessionId) || !path || typeof r.at !== 'number' || !Number.isFinite(r.at)) continue
    const key = `${r.sessionId}
${path}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ sessionId: r.sessionId, path, at: r.at })
  }
  return out.sort((a, b) => b.at - a.at).slice(0, RECENT_FILES)
}

function parse(raw: unknown): { value: UsageData; issues: string[] } {
  const visits = typeof raw === 'object' && raw !== null ? (raw as { visits?: unknown }).visits : undefined
  if (typeof visits !== 'object' || visits === null || Array.isArray(visits)) throw new Error('В файле нет истории подключений')
  const out: UsageMap = {}
  const issues: string[] = []
  for (const [id, list] of Object.entries(visits)) {
    if (!isValidId(id) || !Array.isArray(list)) {
      issues.push(`запись ${id.slice(0, 40)}`)
      continue
    }
    const times = list.filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t > 0)
    if (times.length) out[id] = times.sort((a, b) => a - b).slice(-USAGE_KEEP)
  }
  const files = parseFiles((raw as { files?: unknown }).files)
  return { value: { version: 1, visits: out, files }, issues }
}

/**
 * История в usage.json: время подключений (для «частых» и «недавних» серверов на обзоре)
 * и пути недавно открытых файлов (для быстрого перехода Ctrl+P). Содержимое файлов
 * и команды не запоминаются.
 */
export class UsageStore {
  private readonly file: JsonFile<UsageData>
  private data: UsageData = empty()

  constructor(dir: string) {
    this.file = new JsonFile<UsageData>(join(dir, 'usage.json'), parse, empty)
  }

  async load(): Promise<LoadResult<UsageData>> {
    const result = await this.file.load()
    this.data = result.data
    return result
  }

  get visits(): UsageMap {
    return this.data.visits
  }

  snapshot(): UsageSnapshot {
    return { visits: this.data.visits, files: this.data.files }
  }

  /** Открыли файл на сервере: в начало списка, без повторов. */
  addFile(sessionId: string, path: string, at = Date.now()): Promise<void> {
    const files = [{ sessionId, path, at }, ...this.data.files.filter((f) => f.sessionId !== sessionId || f.path !== path)].slice(0, RECENT_FILES)
    this.data = { ...this.data, files }
    return this.file.save(this.data)
  }

  /**
   * Файл или папку на сервере переименовали либо переместили (to — новый путь) или удалили (to = null):
   * недавние файлы внутри следуют за ними или забываются.
   */
  moveFiles(sessionId: string, from: string, to: string | null): Promise<void> {
    const seen = new Set<string>()
    const files: RecentFile[] = []
    for (const f of this.data.files) {
      let path = f.path
      if (f.sessionId === sessionId && isWithin(f.path, from)) {
        if (!to) continue
        path = rebase(f.path, from, to)
      }
      const key = `${f.sessionId}
${path}`
      if (seen.has(key)) continue
      seen.add(key)
      files.push(path === f.path ? f : { ...f, path })
    }
    if (files.length === this.data.files.length && files.every((f, i) => f === this.data.files[i])) return Promise.resolve()
    this.data = { ...this.data, files }
    return this.file.save(this.data)
  }

  /** Подключились к сессии. Сессии, которых больше нет, при этом забываются. */
  touch(sessionId: string, exists: (id: string) => boolean, at = Date.now()): Promise<void> {
    const visits: UsageMap = {}
    for (const [id, list] of Object.entries(this.data.visits)) if (exists(id)) visits[id] = list
    visits[sessionId] = addVisit(visits[sessionId], at)
    this.data = { version: 1, visits, files: this.data.files.filter((f) => exists(f.sessionId)) }
    return this.file.save(this.data)
  }

  flush(): Promise<void> {
    return this.file.flush()
  }
}
