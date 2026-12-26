// Перенос на другой компьютер: открыть файл для загрузки и подписи «что в файле».
// Сами данные (и пароли) читает и пишет главный процесс — окно видит только сводку.

import type { TransferContents } from '@shared/types'
import { api, errorText } from '../api'
import { plural } from '../format'
import { openDialog, toast } from './actions'

/** Спросить файл и показать, что в нём. */
export async function startImport(): Promise<void> {
  try {
    const preview = await api.transfer.open()
    if (preview) openDialog({ type: 'import', preview })
  } catch (err) {
    toast(`Файл не открылся: ${errorText(err)}`, 'error', 8000)
  }
}

/** «12 сессий в 3 папках, 4 макроса, 2 прокси, настройки, ключи 10 серверов, 15 паролей». */
export function contentsText(c: TransferContents): string {
  const parts: string[] = []
  if (c.sessions) {
    const folders = c.folders ? ` в ${c.folders} ${plural(c.folders, 'папке', 'папках', 'папках')}` : ''
    parts.push(`${c.sessions} ${plural(c.sessions, 'сессия', 'сессии', 'сессий')}${folders}`)
  }
  if (c.macros) parts.push(`${c.macros} ${plural(c.macros, 'макрос', 'макроса', 'макросов')}`)
  if (c.proxies) parts.push(`${c.proxies} прокси`)
  if (c.settings) parts.push('настройки')
  if (c.knownHosts) parts.push(`ключи ${c.knownHosts} ${plural(c.knownHosts, 'сервера', 'серверов', 'серверов')}`)
  if (c.secrets) parts.push(`${c.secrets} ${plural(c.secrets, 'пароль', 'пароля', 'паролей')}`)
  return parts.join(', ') || 'ничего'
}

/** Когда выгружен файл: «26.12.2026, 14:05». */
export function transferDate(iso: string): string {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  return new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** Название папки для загруженных сессий по умолчанию. */
export function importFolderName(now = new Date()): string {
  return `Импорт ${now.toLocaleDateString('ru-RU')}`
}
