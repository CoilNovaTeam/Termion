// История для графиков обзора: по точке в минуту за последние сутки, по каждому серверу.
// Хранится в monitor-history.json, чтобы графики были сразу после запуска программы.
// Пишется не чаще раза в 5 минут (и при выходе) — диск лишний раз не трогаем.

import { join } from 'node:path'
import { addSample, checkPoint, HISTORY_MS, packPoint, pointValues } from '@shared/dashboard'
import type { MonitorPoint, ServerStats } from '@shared/types'
import { isValidId } from '@shared/validate'
import { JsonFile, type LoadResult } from '../store/jsonFile'

interface HistoryFile {
  version: 1
  series: Record<string, MonitorPoint[]>
}

const SAVE_DELAY = 5 * 60_000

const empty = (): HistoryFile => ({ version: 1, series: {} })

export class MonitorHistory {
  private readonly file: JsonFile<HistoryFile>
  private series = new Map<string, MonitorPoint[]>()
  private timer: NodeJS.Timeout | null = null
  private dirty = false

  constructor(
    dir: string,
    private readonly now: () => number = Date.now
  ) {
    this.file = new JsonFile<HistoryFile>(
      join(dir, 'monitor-history.json'),
      (raw) => {
        const series = typeof raw === 'object' && raw !== null ? (raw as { series?: unknown }).series : undefined
        if (typeof series !== 'object' || series === null || Array.isArray(series)) throw new Error('В файле нет истории')
        const out: Record<string, MonitorPoint[]> = {}
        const cutoff = this.now() - HISTORY_MS
        for (const [id, list] of Object.entries(series)) {
          if (!isValidId(id) || !Array.isArray(list)) continue
          const points = list
            .map(checkPoint)
            .filter((p): p is MonitorPoint => p !== null && p.t >= cutoff)
            .sort((a, b) => a.t - b.t)
          if (points.length) out[id] = points
        }
        // Повреждённые точки просто пропускаются: это не данные пользователя, а кэш графиков.
        return { value: { version: 1, series: out }, issues: [] }
      },
      empty,
      true
    )
  }

  async load(): Promise<LoadResult<HistoryFile>> {
    const result = await this.file.load()
    this.series = new Map(Object.entries(result.data.series))
    return result
  }

  /** Добавить замер сервера. Возвращает точку текущей минуты (её и шлём в окно). */
  add(sessionId: string, stats: ServerStats): MonitorPoint {
    let list = this.series.get(sessionId)
    if (!list) {
      list = []
      this.series.set(sessionId, list)
    }
    const point = addSample(list, stats.at, pointValues(stats))
    this.dirty = true
    this.timer ??= setTimeout(() => {
      this.timer = null
      void this.save()
    }, SAVE_DELAY)
    this.timer.unref?.()
    return point
  }

  /** Истории серверов (последние сутки). */
  get(ids: readonly string[]): Record<string, MonitorPoint[]> {
    const cutoff = this.now() - HISTORY_MS
    const out: Record<string, MonitorPoint[]> = {}
    for (const id of ids) {
      const list = this.series.get(id)
      if (list?.length) out[id] = list.filter((p) => p.t >= cutoff)
    }
    return out
  }

  /** Забыть серверы, которых больше нет среди сессий. */
  retain(exists: (id: string) => boolean): void {
    for (const id of [...this.series.keys()]) {
      if (exists(id)) continue
      this.series.delete(id)
      this.dirty = true
    }
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.dirty) await this.save()
    await this.file.flush()
  }

  private save(): Promise<void> {
    this.dirty = false
    const cutoff = this.now() - HISTORY_MS
    const series: Record<string, unknown[]> = {}
    for (const [id, list] of this.series) {
      const kept = list.filter((p) => p.t >= cutoff)
      if (kept.length) series[id] = kept.map(packPoint)
    }
    return this.file.save({ version: 1, series } as unknown as HistoryFile).catch(() => {
      this.dirty = true // попробуем в следующий раз
    })
  }
}
