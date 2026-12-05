// Осторожность на боевых серверах: перед вставкой нескольких строк и запуском макроса
// Termion показывает, что именно уйдёт на сервер, и ждёт подтверждения.

import { MARK_LABELS, nodeMark } from '@shared/marks'
import type { ServerMark } from '@shared/types'
import { plural } from '../format'
import * as terminals from '../terminal/registry'
import { confirmAction, terminalTab } from './actions'
import { getState } from './app'
import { broadcastTargets, prodTabs } from './split'

/** Метка сервера вкладки (у терминала компьютера меток нет). */
export function tabMark(tabId: string): ServerMark | null {
  const tab = terminalTab(tabId)
  return tab && !tab.local ? nodeMark(getState().tree, tab.sessionId) : null
}

const preview = (lines: string[]) => lines.slice(0, 40).join('\n') + (lines.length > 40 ? `\n… ещё ${lines.length - 40}` : '')

function ask(title: string, message: string, confirmLabel: string, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    confirmAction({ title, message, confirmLabel, danger: true, icon: 'warn', preview: text, onConfirm: () => resolve(true), onCancel: () => resolve(false) })
  })
}

const names = (titles: string[]) => titles.map((t) => `«${t}»`).join(', ')

/**
 * Вставка из буфера. Спрашиваем, только если среди получателей есть боевой сервер и текст
 * что-то выполнит: несколько строк или строка с переводом строки в конце (без режима вставки
 * скобками оболочка выполнит её сразу).
 */
export function confirmPaste(tabId: string, text: string): Promise<boolean> {
  if (!getState().settings.safety.confirmProd) return Promise.resolve(true)
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
  const trailing = /[\r\n]$/.test(text)
  const bracketed = terminals.bracketedPaste(tabId)
  if (lines.length < 2 && !(trailing && !bracketed)) return Promise.resolve(true)
  const prod = prodTabs([tabId, ...broadcastTargets(tabId)])
  if (!prod.length) return Promise.resolve(true)
  const where = prod.length > 1 ? `боевые серверы ${names(prod)}` : `боевой сервер ${names(prod)}`
  const n = lines.length
  const rows = `${n} ${plural(n, 'строки', 'строк', 'строк')}`
  const message =
    n > 1
      ? bracketed
        ? `Текст из ${rows} попадёт в командную строку на ${where}. Проверьте его перед Enter.`
        : `Текст из ${rows} уйдёт на ${where}, и каждая строка сразу выполнится.`
      : `Команда уйдёт на ${where} и сразу выполнится.`
  return ask('Вставить на боевой сервер?', message, 'Вставить', preview(lines))
}

/** Запуск макроса вручную на боевом сервере. */
export function confirmMacro(tabId: string, name: string, commands: string): Promise<boolean> {
  if (!getState().settings.safety.confirmProd || tabMark(tabId) !== 'prod') return Promise.resolve(true)
  const tab = terminalTab(tabId)
  const lines = commands.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')
  return ask(
    'Выполнить макрос на боевом сервере?',
    `Макрос «${name}» напечатает ${lines.length > 1 ? `${lines.length} ${plural(lines.length, 'строку', 'строки', 'строк')}` : 'команду'} в «${tab?.title ?? ''}» (${MARK_LABELS.prod.toLowerCase()} сервер).`,
    'Выполнить',
    preview(lines)
  )
}
