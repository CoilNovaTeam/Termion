// Метки серверов в интерфейсе: выбор метки в окнах сессии и папки, значок метки.

import { MARK_LABELS } from '@shared/marks'
import type { ServerMark } from '@shared/types'
import { SERVER_MARKS } from '@shared/validate'

/** Цветная точка метки. */
export function MarkDot({ mark }: { mark: ServerMark }) {
  return <i className={`mk-dot mk-${mark}`} aria-hidden />
}

/** Подпись метки на светлом фоне её цвета: «Боевой». */
export function MarkBadge({ mark, long }: { mark: ServerMark; long?: boolean }) {
  return (
    <span className={`mk-badge mk-${mark}`}>
      <MarkDot mark={mark} />
      {long ? `${MARK_LABELS[mark]} сервер` : MARK_LABELS[mark]}
    </span>
  )
}

interface PickerProps {
  /** undefined — как у папки (для сессии) или без метки (для папки); 'none' — без метки, даже если у папки она есть. */
  value: ServerMark | 'none' | undefined
  /** Метка, которая достанется от папок выше. */
  inherited: ServerMark | null
  onChange(v: ServerMark | 'none' | undefined): void
  /** Можно ли снять метку, полученную от папки (у папок — нельзя: у них «как у папки выше» или своя). */
  allowNone?: boolean
}

/**
 * Выбор метки. Если у папки выше есть метка, первым идёт «Как у папки», и тогда
 * «Без метки» снимает её только с этого узла.
 */
export function MarkPicker({ value, inherited, onChange, allowNone = true }: PickerProps) {
  const options: { v: ServerMark | 'none' | undefined; label: string; mark?: ServerMark }[] = []
  if (inherited) options.push({ v: undefined, label: `Как у папки: ${MARK_LABELS[inherited].toLowerCase()}`, mark: inherited })
  if (!inherited || allowNone) options.push({ v: inherited ? 'none' : undefined, label: 'Без метки' })
  for (const m of SERVER_MARKS) options.push({ v: m, label: MARK_LABELS[m], mark: m })
  const current = value === 'none' && !inherited ? undefined : value
  return (
    <div className="mark-pick" role="radiogroup" aria-label="Метка">
      {options.map((o) => (
        <button
          key={String(o.v)}
          type="button"
          role="radio"
          aria-checked={current === o.v}
          className={`${current === o.v ? 'on' : ''}${o.mark ? ` mk-${o.mark}` : ''}`}
          onClick={() => onChange(o.v)}
        >
          {o.mark ? <MarkDot mark={o.mark} /> : <i className="mk-dot none" aria-hidden />}
          {o.label}
        </button>
      ))}
    </div>
  )
}
