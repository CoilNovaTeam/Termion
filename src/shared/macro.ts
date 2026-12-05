// Макросы: где виден макрос и что именно он «напечатает» в терминал.

import type { Macro, TreeNode } from './types'
import { isInside, locate } from './tree'

/** Вкладка, в которой запускают макрос: SSH-сессия или терминал компьютера. */
export interface MacroTarget {
  local: boolean
  sessionId: string
}

/** Выбранные папки и сессии, которые ещё есть в дереве. */
export function scopeTargets(macro: Macro, tree: readonly TreeNode[]): { folders: string[]; sessions: string[] } {
  if (macro.scope.type !== 'some') return { folders: [], sessions: [] }
  const exists = (id: string, type: TreeNode['type']) => locate(tree, id)?.node.type === type
  return {
    folders: macro.scope.folders.filter((id) => exists(id, 'folder')),
    sessions: macro.scope.sessions.filter((id) => exists(id, 'session'))
  }
}

/** Все выбранные папки и сессии удалены (и компьютер не выбран) — тогда макрос виден везде, с пометкой. */
export function scopeMissing(macro: Macro, tree: readonly TreeNode[]): boolean {
  const { scope } = macro
  if (scope.type !== 'some' || scope.local || (!scope.folders.length && !scope.sessions.length)) return false
  const live = scopeTargets(macro, tree)
  return !live.folders.length && !live.sessions.length
}

/** Виден ли макрос во вкладке (и работает ли там его горячая клавиша). */
export function macroApplies(macro: Macro, target: MacroTarget, tree: readonly TreeNode[]): boolean {
  const { scope } = macro
  if (scope.type === 'all' || scopeMissing(macro, tree)) return true
  if (target.local) return scope.local
  if (!target.sessionId) return false
  if (scope.sessions.includes(target.sessionId)) return true
  return scope.folders.some((id) => isInside(tree, id, target.sessionId))
}

/**
 * Что отправить в терминал: строки с Enter (\r) между ними. После последней строки Enter
 * нажимается, только если включено «Нажать Enter после последней строки». Пустые строки
 * в конце отбрасываются.
 */
export function macroChunks(commands: string, enter: boolean): string[] {
  const lines = commands.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 1 && !lines[lines.length - 1].trim()) lines.pop()
  return lines.map((line, i) => (i < lines.length - 1 || enter ? `${line}\r` : line))
}
