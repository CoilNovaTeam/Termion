import type { ITerminalInitOnlyOptions, ITerminalOptions } from '@xterm/xterm'
import type { Settings, TerminalFont } from '@shared/types'
import { terminalTheme } from '../appearance'

export const FONT_LABELS: Record<TerminalFont, string> = {
  cascadia: 'Cascadia Mono',
  jetbrains: 'JetBrains Mono',
  consolas: 'Consolas'
}

export const FONT_STACKS: Record<TerminalFont, string> = {
  cascadia: '"Cascadia Mono", Consolas, monospace',
  jetbrains: '"JetBrains Mono", Consolas, monospace',
  consolas: 'Consolas, "Courier New", monospace'
}

// Встроенные шрифты подключены через @fontsource и разбиты по наборам символов.
// Загружаем латиницу, кириллицу и псевдографику заранее: иначе WebGL-отрисовщик
// успеет закешировать символы запасным шрифтом.
const BUNDLED: Partial<Record<TerminalFont, string>> = {
  cascadia: 'Cascadia Mono',
  jetbrains: 'JetBrains Mono'
}
const SAMPLE = 'AaZz09ЁёЯяĀāŁł─│┌┐└┘█▒'
const loading = new Map<TerminalFont, Promise<void>>()

export function ensureFont(font: TerminalFont): Promise<void> {
  const face = BUNDLED[font]
  if (!face) return Promise.resolve()
  let job = loading.get(font)
  if (!job) {
    job = Promise.all([
      document.fonts.load(`300 14px "${face}"`, SAMPLE),
      document.fonts.load(`600 14px "${face}"`, SAMPLE)
    ]).then(
      () => undefined,
      () => undefined
    )
    loading.set(font, job)
  }
  return job
}

export function terminalOptions(s: Settings): ITerminalOptions & ITerminalInitOnlyOptions {
  const bundled = !!BUNDLED[s.terminal.font]
  return {
    allowProposedApi: true,
    fontFamily: FONT_STACKS[s.terminal.font],
    fontSize: s.terminal.fontSize,
    lineHeight: s.terminal.lineHeight,
    letterSpacing: 0,
    fontWeight: bundled ? 300 : 'normal',
    fontWeightBold: bundled ? 600 : 'bold',
    cursorStyle: s.terminal.cursorStyle,
    cursorInactiveStyle: 'outline',
    cursorBlink: s.terminal.cursorBlink,
    scrollback: s.terminal.scrollback,
    theme: terminalTheme(s),
    drawBoldTextInBrightColors: true,
    minimumContrastRatio: 1,
    rightClickSelectsWord: false,
    altClickMovesCursor: true,
    smoothScrollDuration: 0,
    scrollOnUserInput: true,
    wordSeparator: ' ()[]{}\'",;<>|`'
  }
}
