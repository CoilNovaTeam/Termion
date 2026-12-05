// Палитра команд (Ctrl+P): поиск по вкладкам, сессиям, недавним файлам, макросам и действиям.
// Стрелки — выбор, Enter — выполнить, Esc — закрыть, «>» в начале — только действия.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { focusActive } from '../store/actions'
import { getState, useApp } from '../store/app'
import { closePalette, filterPalette, paletteItems, type PaletteItem } from '../store/palette'
import { Icon } from './Icon'

/** Подсветить в названии буквы запроса (подряд — если нашлись подряд). */
function marked(text: string, query: string): ReactNode {
  const q = query.trim().replace(/^>\s*/, '').split(/\s+/)[0]?.toLowerCase()
  if (!q) return text
  const at = text.toLowerCase().indexOf(q)
  if (at < 0) return text
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length)}
    </>
  )
}

export function CommandPalette() {
  const open = useApp((s) => s.palette)
  if (!open) return null
  return <Palette />
}

function Palette() {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  // Список собирается один раз при открытии: пока палитра на экране, он не прыгает.
  const all = useMemo(() => paletteItems(getState()), [])
  const shown = useMemo(() => filterPalette(all, query), [all, query])

  useEffect(() => setIndex(0), [query])
  useEffect(() => {
    listRef.current?.querySelector('.pl-item.sel')?.scrollIntoView({ block: 'nearest' })
  }, [index, shown])

  const close = () => {
    closePalette()
    focusActive()
  }
  const run = (item: PaletteItem | undefined) => {
    if (!item) return
    closePalette()
    item.run()
    if (!getState().dialog) focusActive()
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
      e.preventDefault()
      setIndex((i) => Math.min(shown.length - 1, i + 1))
    } else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) {
      e.preventDefault()
      setIndex((i) => Math.max(0, i - 1))
    } else if (e.key === 'PageDown') {
      e.preventDefault()
      setIndex((i) => Math.min(shown.length - 1, i + 8))
    } else if (e.key === 'PageUp') {
      e.preventDefault()
      setIndex((i) => Math.max(0, i - 8))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(shown[index])
    }
  }

  let lastGroup = ''
  return (
    <div className="pl-back" onMouseDown={close}>
      <div className="pl" role="dialog" aria-label="Палитра команд" onMouseDown={(e) => e.stopPropagation()}>
        <div className="pl-input">
          <Icon name="search" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            placeholder="Сессии, вкладки, файлы, макросы… «>» — только действия"
            spellCheck={false}
            aria-label="Что найти"
            role="combobox"
            aria-expanded
            aria-controls="pl-list"
          />
          <kbd>Esc</kbd>
        </div>
        <div className="pl-list" id="pl-list" role="listbox" ref={listRef}>
          {shown.map((item, i) => {
            const head = item.group !== lastGroup && !query.trim().replace(/^>/, '').trim()
            lastGroup = item.group
            return (
              <div key={item.id}>
                {head && <div className="pl-group">{item.group}</div>}
                <div
                  className={`pl-item${i === index ? ' sel' : ''}`}
                  role="option"
                  aria-selected={i === index}
                  onMouseMove={() => i !== index && setIndex(i)}
                  onClick={() => run(item)}
                >
                  <span className={`pl-ic g-${item.group === 'Недавние файлы' ? 'file' : item.icon}`}>
                    <Icon name={item.icon} />
                  </span>
                  <span className="pl-text">
                    <span className="pl-label">{marked(item.label, query)}</span>
                    {item.sub && <span className="pl-sub">{item.sub}</span>}
                  </span>
                  {item.hint && <span className="pl-hint">{item.hint}</span>}
                </div>
              </div>
            )
          })}
          {!shown.length && <div className="pl-empty">Ничего не найдено</div>}
        </div>
        <div className="pl-foot">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> выбрать
          </span>
          <span>
            <kbd>Enter</kbd> выполнить
          </span>
          <span>
            <kbd>&gt;</kbd> только действия
          </span>
        </div>
      </div>
    </div>
  )
}
