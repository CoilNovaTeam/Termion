// Подсветка в выводе терминала: где в строке буфера xterm слова об ошибках и предупреждениях.

import type { IBufferCell, IBufferLine } from '@xterm/xterm'
import { alertsInText, QUICK_RE, type AlertKind } from '@shared/termText'

export { looksLikePrompt } from '@shared/termText'

export interface CellAlert {
  kind: AlertKind
  /** Первая ячейка и ширина в ячейках (широкие символы занимают две). */
  x: number
  width: number
}

let cell: IBufferCell | undefined

/** Совпадения в строке буфера — в координатах ячеек терминала. */
export function findAlerts(line: IBufferLine, cols: number): CellAlert[] {
  const plain = line.translateToString(true)
  if (!QUICK_RE.test(plain)) return []
  // Текст строки и номер ячейки для каждого символа (широкие символы и эмодзи сдвигают счёт).
  let text = ''
  const at: number[] = []
  const n = Math.min(line.length, cols)
  for (let x = 0; x < n; x++) {
    cell = line.getCell(x, cell)
    if (!cell || cell.getWidth() === 0) continue
    const chars = cell.getChars() || ' '
    for (let k = 0; k < chars.length; k++) {
      text += chars[k]
      at.push(x)
    }
  }
  return alertsInText(text).map((a) => {
    const x = at[a.start]
    const lastCell = at[a.end - 1]
    const lastWidth = line.getCell(lastCell)?.getWidth() ?? 1
    return { kind: a.kind, x, width: lastCell - x + lastWidth }
  })
}
