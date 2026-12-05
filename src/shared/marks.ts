// Метки серверов: «Боевой», «Тестовый», «Разработка». Ставятся на сессию или на папку —
// тогда действуют на все серверы внутри, если у сервера нет своей.

import { locate } from './tree'
import type { ServerMark, TreeNode } from './types'

export const MARK_LABELS: Record<ServerMark, string> = {
  prod: 'Боевой',
  test: 'Тестовый',
  dev: 'Разработка'
}

/** Метка узла (сессии или папки) с учётом папок выше; null — без метки. */
export function nodeMark(tree: readonly TreeNode[], id: string): ServerMark | null {
  const found = locate(tree, id)
  if (!found) return null
  const own = found.node.mark
  if (own === 'none') return null
  if (own) return own
  return inheritedMark(found.ancestors)
}

/** Метка от ближайшей папки с меткой. */
export function inheritedMark(ancestors: readonly { mark?: ServerMark }[]): ServerMark | null {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const mark = ancestors[i].mark
    if (mark) return mark
  }
  return null
}

/** Метка, которую сессия получила бы от своих папок (для подсказки «как у папки»). */
export function parentMark(tree: readonly TreeNode[], id: string): ServerMark | null {
  const found = locate(tree, id)
  return found ? inheritedMark(found.ancestors) : null
}

/** Метки всех узлов дерева (с учётом папок выше). Узлы без метки в карту не попадают. */
export function markMap(tree: readonly TreeNode[]): Map<string, ServerMark> {
  const out = new Map<string, ServerMark>()
  const visit = (list: readonly TreeNode[], inherited: ServerMark | null) => {
    for (const node of list) {
      const own = node.mark === 'none' ? null : (node.mark ?? inherited)
      if (own) out.set(node.id, own)
      if (node.type === 'folder') visit(node.children, own)
    }
  }
  visit(tree, null)
  return out
}
