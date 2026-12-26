import { join } from 'node:path'
import type { ProxyDef } from '@shared/types'
import { checkProxies } from '@shared/validate'
import { JsonFile, type LoadResult } from './jsonFile'

interface ProxiesData {
  version: 1
  proxies: ProxyDef[]
}

const empty = (): ProxiesData => ({ version: 1, proxies: [] })

/** Список прокси в proxies.json (пароли — в secrets.json). Та же атомарная запись с резервной копией. */
export class ProxiesStore {
  private readonly file: JsonFile<ProxiesData>
  private data: ProxiesData = empty()

  constructor(dir: string) {
    this.file = new JsonFile<ProxiesData>(
      join(dir, 'proxies.json'),
      (raw) => {
        const list = typeof raw === 'object' && raw !== null ? (raw as { proxies?: unknown }).proxies : undefined
        if (list === undefined) throw new Error('В файле нет списка прокси')
        const { proxies, dropped } = checkProxies(list, false)
        return { value: { version: 1, proxies }, issues: dropped }
      },
      empty
    )
  }

  async load(): Promise<LoadResult<ProxiesData>> {
    const result = await this.file.load()
    this.data = result.data
    return result
  }

  get list(): ProxyDef[] {
    return this.data.proxies
  }

  find(id: string): ProxyDef | null {
    return this.data.proxies.find((p) => p.id === id) ?? null
  }

  /** Добавить или заменить запись. Проверку данных из окна делает ProxyService. */
  async put(proxy: ProxyDef): Promise<void> {
    const rest = this.data.proxies.filter((p) => p.id !== proxy.id)
    await this.save([...rest, proxy])
  }

  /** Добавить несколько новых записей одной записью файла (загрузка из файла переноса). */
  async putMany(list: readonly ProxyDef[]): Promise<void> {
    const ids = new Set(list.map((p) => p.id))
    await this.save([...this.data.proxies.filter((p) => !ids.has(p.id)), ...list])
  }

  async remove(id: string): Promise<void> {
    await this.save(this.data.proxies.filter((p) => p.id !== id))
  }

  private async save(proxies: ProxyDef[]): Promise<void> {
    this.data = { version: 1, proxies }
    await this.file.save(this.data)
  }

  flush(): Promise<void> {
    return this.file.flush()
  }
}
