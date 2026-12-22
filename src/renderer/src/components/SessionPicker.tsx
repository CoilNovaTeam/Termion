// Выбор сессий галочками (какие подключать через прокси): поиск, папки подписью, текущий маршрут.

import { useMemo, useState } from 'react'
import { sessionMatches, walk } from '@shared/tree'
import type { FolderNode, SessionNode } from '@shared/types'
import { useApp } from '../store/app'
import { routeLabel } from '../store/proxies'
import { Icon } from './Icon'

interface Row {
  session: SessionNode
  path: string
}

export function SessionPicker({
  selected,
  onChange,
  exclude = [],
  emptyText = 'Других сессий пока нет.'
}: {
  selected: ReadonlySet<string>
  onChange: (next: Set<string>) => void
  /** Сессии, которые нельзя выбрать (например, сервер, на котором стоит этот прокси). */
  exclude?: readonly string[]
  emptyText?: string
}) {
  const tree = useApp((s) => s.tree)
  const proxies = useApp((s) => s.proxies)
  const [query, setQuery] = useState('')

  const rows = useMemo(() => {
    const out: Row[] = []
    const stack: string[] = []
    walk(tree, (node, depth) => {
      stack.length = depth
      if (node.type === 'folder') stack[depth] = (node as FolderNode).name
      else if (!exclude.includes(node.id)) out.push({ session: node, path: stack.filter(Boolean).join(' / ') })
    })
    return out
  }, [tree, exclude])
  const shown = query.trim() ? rows.filter((r) => sessionMatches(r.session, query)) : rows

  const toggle = (id: string) => {
    const next = new Set(selected)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    onChange(next)
  }

  if (!rows.length) return <div className="pick-empty">{emptyText}</div>

  return (
    <div className="pick">
      {rows.length > 6 && (
        <div className="pick-search">
          <Icon name="search" size={14} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Найти сессию…" spellCheck={false} />
        </div>
      )}
      <div className="pick-list" role="group" aria-label="Сессии">
        {shown.map(({ session: s, path }) => {
          const route = routeLabel(s, tree, proxies)
          return (
            <label key={s.id} className={`pick-item${selected.has(s.id) ? ' on' : ''}`}>
              <input type="checkbox" checked={selected.has(s.id)} onChange={() => toggle(s.id)} />
              <span className="pick-main">
                <b>{s.name}</b>
                <span className="mono">
                  {s.username}@{s.host}
                  {path ? ` · ${path}` : ''}
                </span>
              </span>
              {route && !selected.has(s.id) && <span className="pick-route">сейчас {route}</span>}
            </label>
          )
        })}
        {!shown.length && <div className="pick-empty">Ничего не найдено</div>}
      </div>
    </div>
  )
}
