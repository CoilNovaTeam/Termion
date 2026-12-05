// Справка по горячим клавишам (F1): все сочетания Termion по разделам и сочетания ваших макросов.

import { isMouseWord, shortcutParts, shortcutSections, type ShortcutRow } from '@shared/shortcuts'
import { Fragment } from 'react'
import { closeDialog } from '../../store/actions'
import { useApp } from '../../store/app'
import { Modal } from './Modal'

function Keys({ keys }: { keys: string[] }) {
  return (
    <span className="hk-keys">
      {keys.map((combo, i) => (
        <Fragment key={combo}>
          {i > 0 && <span className="hk-or">или</span>}
          <span className="hk-combo">
            {shortcutParts(combo).map((part, j) => (
              <Fragment key={j}>
                {j > 0 && <span className="hk-plus">+</span>}
                {isMouseWord(part) ? <span className="hk-mouse">{part}</span> : <kbd>{part}</kbd>}
              </Fragment>
            ))}
          </span>
        </Fragment>
      ))}
    </span>
  )
}

function Row({ row }: { row: ShortcutRow }) {
  return (
    <div className="hk-row">
      <div className="hk-what">
        {row.what}
        {row.note && <div className="hk-note">{row.note}</div>}
      </div>
      <Keys keys={row.keys} />
    </div>
  )
}

export function HotkeysDialog() {
  const terminal = useApp((s) => s.settings.terminal)
  const confirmProd = useApp((s) => s.settings.safety.confirmProd)
  const macros = useApp((s) => s.macros)
  const sections = shortcutSections({ copyOnSelect: terminal.copyOnSelect, rightClickPaste: terminal.rightClickPaste, confirmProd })
  const withKeys = macros.filter((m) => m.hotkey)

  return (
    <Modal
      title="Горячие клавиши"
      subtitle="Работают в любой раскладке клавиатуры"
      icon="keyboard"
      width={860}
      onCancel={closeDialog}
      footer={
        <button className="btn primary" onClick={closeDialog} data-autofocus>
          Закрыть
        </button>
      }
    >
      <div className="hk-grid">
        {sections.map((s) => (
          <section key={s.id} className="hk-section" aria-label={s.title}>
            <h4>{s.title}</h4>
            {s.rows.map((row) => (
              <Row key={row.keys.join('|') + row.what} row={row} />
            ))}
          </section>
        ))}
        <section className="hk-section" aria-label="Ваши макросы">
          <h4>Ваши макросы</h4>
          {withKeys.length ? (
            withKeys.map((m) => <Row key={m.id} row={{ keys: [m.hotkey], what: m.name }} />)
          ) : (
            <p className="hk-empty">
              Макросу можно назначить сочетание в его окне — например <kbd>Ctrl+Alt+1</kbd> или <kbd>Ctrl+F5</kbd>.
            </p>
          )}
        </section>
      </div>
      <div className="hk-notes">
        <p>
          В nano, vim, mc и htop клавиши <kbd>F1</kbd> и <kbd>Ctrl+P</kbd> остаются программе — палитра там открывается по <kbd>Ctrl+Shift+P</kbd>.
        </p>
        <p>
          <kbd>Ctrl+W</kbd>, <kbd>Ctrl+N</kbd> и другие сочетания, нужные bash, nano и vim, Termion не занимает. <kbd>Ctrl+S</kbd> сохраняет файл только во
          вкладке редактора, а в терминале уходит на сервер.
        </p>
      </div>
    </Modal>
  )
}
