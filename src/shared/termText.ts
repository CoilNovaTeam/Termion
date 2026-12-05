// Текст вывода терминала: слова об ошибках и предупреждениях (для подсветки) и признак
// того, что курсор стоит сразу после приглашения оболочки (значит, команда закончилась).

export type AlertKind = 'error' | 'warn'

// \b в JavaScript понимает только латиницу, поэтому русские слова — отдельно, без него.
const ERROR_RE =
  /\b(?:errors?|err|failed|failure|fatal|panic|exception|traceback|denied|refused|critical|segmentation fault|no such file or directory|command not found)\b|ошибк[аиуе]|не удалось|отказано|не найден[аоы]?/giu
const WARN_RE = /\b(?:warn|warnings?|deprecated)\b|предупреждени[еяй]/giu
export const QUICK_RE = /err|fail|fatal|panic|exception|traceback|denied|refused|critical|segmentation|no such|not found|warn|deprecat|ошибк|не удалось|отказано|не найден|предупрежд/i

export interface TextAlert {
  kind: AlertKind
  /** Позиция в строке (в символах JavaScript). */
  start: number
  end: number
}

/** Слова-сигналы в строке текста; пересекающиеся совпадения не дублируются. */
export function alertsInText(text: string): TextAlert[] {
  if (!QUICK_RE.test(text)) return []
  const out: TextAlert[] = []
  for (const [kind, re] of [
    ['error', ERROR_RE],
    ['warn', WARN_RE]
  ] as const) {
    re.lastIndex = 0
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0
      const end = start + m[0].length
      if (!out.some((a) => start < a.end && end > a.start)) out.push({ kind, start, end })
    }
  }
  return out.sort((a, b) => a.start - b.start)
}

/**
 * Похоже ли на приглашение оболочки то, что слева от курсора: «user@host:~$ », «root# »,
 * «PS C:\> », «❯ ». Пробел после знака обязателен — так прогресс «100%» или «####»
 * не принимается за приглашение.
 */
export function looksLikePrompt(beforeCursor: string): boolean {
  return /(?:^|\S)[$#%>] $/u.test(beforeCursor) || /[❯➜»] $/u.test(beforeCursor)
}
