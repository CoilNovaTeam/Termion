// Справка по горячим клавишам (F1): в ней есть всё, что Termion забирает себе, и она совпадает с README.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { hotkeyProblem, RESERVED } from '../src/shared/hotkeys'
import { isMouseWord, shortcutParts, shortcutSections, type ShortcutOptions } from '../src/shared/shortcuts'

const base: ShortcutOptions = { copyOnSelect: false, rightClickPaste: false, confirmProd: true }
const combos = (o: ShortcutOptions = base) => shortcutSections(o).flatMap((s) => s.rows.flatMap((r) => r.keys))

describe('справка по горячим клавишам', () => {
  it('перечисляет все сочетания, занятые в Termion', () => {
    const all = new Set(combos())
    for (const hotkey of RESERVED) expect(all, hotkey).toContain(hotkey)
    for (const hotkey of ['F1', 'Ctrl+P', 'Ctrl+K', 'Ctrl+,', 'Ctrl+Tab', 'Ctrl+S', 'Alt+Z']) expect(all, hotkey).toContain(hotkey)
  })

  it('F1 — в разделе «Основное», и макросу его не назначить', () => {
    const general = shortcutSections(base).find((s) => s.id === 'general')
    expect(general?.rows[0].keys).toEqual(['F1'])
    expect(hotkeyProblem('F1')).not.toBeNull()
  })

  it('в одном разделе сочетание не повторяется', () => {
    for (const s of shortcutSections(base)) {
      const keys = s.rows.flatMap((r) => r.keys)
      expect(new Set(keys).size, s.title).toBe(keys.length)
    }
  })

  it('клавиши и действия мышью разбираются на части', () => {
    expect(shortcutParts('Ctrl+Shift+P')).toEqual(['Ctrl', 'Shift', 'P'])
    expect(shortcutParts('Ctrl+,')).toEqual(['Ctrl', ','])
    expect(shortcutParts('Ctrl+щелчок').map(isMouseWord)).toEqual([false, true])
    for (const combo of combos({ copyOnSelect: true, rightClickPaste: true, confirmProd: true }))
      for (const part of shortcutParts(combo)) expect(part.trim(), combo).not.toBe('')
  })

  it('мышь в терминале описана по настройкам', () => {
    const terminal = (o: ShortcutOptions) => shortcutSections(o).find((s) => s.id === 'terminal')!.rows
    const right = (o: ShortcutOptions) => terminal(o).find((r) => r.keys[0] === 'правый щелчок')?.what
    expect(right(base)).toBe('Меню терминала')
    expect(right({ ...base, rightClickPaste: true })).toMatch(/вставить/)
    expect(terminal(base).some((r) => r.keys[0] === 'выделение')).toBe(false)
    expect(terminal({ ...base, copyOnSelect: true }).some((r) => r.keys[0] === 'выделение')).toBe(true)
    const paste = (o: ShortcutOptions) => terminal(o).find((r) => r.what === 'Вставить')?.note
    expect(paste(base)).toMatch(/боевой/)
    expect(paste({ ...base, confirmProd: false })).toBeUndefined()
  })

  it('README перечисляет те же основные сочетания', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
    const table = readme.slice(readme.indexOf('## Горячие клавиши'), readme.indexOf('## Где хранятся данные'))
    for (const s of shortcutSections(base).filter((x) => ['general', 'tabs'].includes(x.id)))
      for (const r of s.rows) for (const k of r.keys) if (k !== 'Esc') expect(table, k).toContain(`\`${k}\``)
  })
})
