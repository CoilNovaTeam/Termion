import type { CSSProperties } from 'react'
import { THEME_IDS, THEMES, type ThemeDef } from '@shared/themes'
import type { CursorStyle, LayoutId, Settings, TerminalFont, ThemeId } from '@shared/types'
import { api } from '../../api'
import { plural } from '../../format'
import { closeDialog, openDialog, updateSettings } from '../../store/actions'
import { startImport } from '../../store/transfer'
import { useApp } from '../../store/app'
import { FONT_LABELS } from '../../terminal/themes'
import { Icon, Logo } from '../Icon'
import { Modal } from './Modal'

const LAYOUTS: { id: LayoutId; label: string }[] = [
  { id: 'stacked', label: 'Слева стопкой' },
  { id: 'classic', label: 'Кнопки сверху' },
  { id: 'ide', label: 'Файлы справа' }
]

const box = (style: CSSProperties): CSSProperties => ({ position: 'absolute', borderRadius: 2, ...style })

/** Схематичное окно в цветах темы: заголовок, список сессий, терминал. */
function ThemeArt({ theme, accent, style }: { theme: ThemeDef; accent: string; style?: CSSProperties }) {
  const v = theme.vars
  const line = theme.terminal.foreground
  return (
    <div style={{ position: 'absolute', inset: 0, background: v['bg-panel'], ...style }}>
      <div style={box({ left: 0, right: 0, top: 0, height: 9, background: v['bg-title'], borderRadius: 0 })} />
      <div style={box({ left: 6, top: 15, width: 22, height: 4, background: accent, opacity: 0.8 })} />
      <div style={box({ left: 6, top: 23, width: 28, height: 4, background: v.text, opacity: 0.3 })} />
      <div style={box({ left: 6, top: 31, width: 18, height: 4, background: v.text, opacity: 0.3 })} />
      <div style={box({ left: 40, right: 0, top: 9, bottom: 0, background: theme.terminal.background, borderRadius: 0 })} />
      <div style={box({ left: 46, top: 16, width: 30, height: 4, background: theme.terminal.green })} />
      <div style={box({ left: 46, top: 25, width: 48, height: 4, background: line, opacity: 0.55 })} />
      <div style={box({ left: 46, top: 34, width: 36, height: 4, background: line, opacity: 0.55 })} />
      <div style={box({ left: 46, top: 43, width: 6, height: 7, background: accent })} />
    </div>
  )
}

/** Карточка «Как в Windows»: слева дневная тема, справа ночная. */
function SystemArt({ light, dark, accent }: { light: ThemeDef; dark: ThemeDef; accent: string | null }) {
  return (
    <>
      <ThemeArt theme={light} accent={accent ?? light.vars.accent} />
      <ThemeArt theme={dark} accent={accent ?? dark.vars.accent} style={{ clipPath: 'polygon(58% 0, 100% 0, 100% 100%, 42% 100%)' }} />
    </>
  )
}

/** Готовые цвета акцента. Любой другой — через палитру Windows. */
const ACCENTS: { color: string; label: string }[] = [
  { color: '#2fb3a3', label: 'Бирюзовый' },
  { color: '#3d8bff', label: 'Синий' },
  { color: '#8a6cff', label: 'Фиолетовый' },
  { color: '#e0569b', label: 'Розовый' },
  { color: '#e5534b', label: 'Красный' },
  { color: '#f08c2e', label: 'Оранжевый' },
  { color: '#e3b23c', label: 'Жёлтый' },
  { color: '#52b35a', label: 'Зелёный' }
]

function LayoutPreview({ id }: { id: LayoutId }) {
  const part = (style: CSSProperties, accent = false): CSSProperties =>
    box({ background: accent ? 'var(--accent)' : 'var(--border-strong)', opacity: accent ? 0.55 : 0.7, ...style })
  return (
    <div className="preview" style={{ background: 'var(--bg-input)' }}>
      {id === 'stacked' && (
        <>
          <div style={part({ left: 5, top: 5, width: 30, height: 24 })} />
          <div style={part({ left: 5, top: 32, width: 30, bottom: 5 }, true)} />
          <div style={part({ left: 39, top: 5, right: 5, bottom: 5 })} />
        </>
      )}
      {id === 'classic' && (
        <>
          <div style={part({ left: 5, top: 5, right: 5, height: 9 })} />
          <div style={part({ left: 5, top: 17, width: 7, bottom: 5 })} />
          <div style={part({ left: 15, top: 17, width: 28, bottom: 5 }, true)} />
          <div style={part({ left: 46, top: 17, right: 5, bottom: 5 })} />
        </>
      )}
      {id === 'ide' && (
        <>
          <div style={part({ left: 5, top: 5, width: 24, bottom: 5 })} />
          <div style={part({ left: 32, top: 5, right: 32, bottom: 5 })} />
          <div style={part({ right: 5, top: 5, width: 24, bottom: 5 }, true)} />
        </>
      )}
    </div>
  )
}

function ThemeSelect({ value, onChange }: { value: ThemeId; onChange: (id: ThemeId) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value as ThemeId)}>
      <optgroup label="Светлые">
        {THEME_IDS.filter((id) => !THEMES[id].dark).map((id) => (
          <option key={id} value={id}>
            {THEMES[id].label}
          </option>
        ))}
      </optgroup>
      <optgroup label="Тёмные">
        {THEME_IDS.filter((id) => THEMES[id].dark).map((id) => (
          <option key={id} value={id}>
            {THEMES[id].label}
          </option>
        ))}
      </optgroup>
    </select>
  )
}

export function SettingsDialog() {
  const settings = useApp((s) => s.settings)
  const info = useApp((s) => s.info)
  const term = settings.terminal
  const shells = useApp((s) => s.shells)
  const setTerm = (patch: Partial<Settings['terminal']>) => updateSettings((s) => ({ ...s, terminal: { ...s.terminal, ...patch } }))
  const dash = settings.dashboard
  const setDash = (patch: Partial<Settings['dashboard']>) => updateSettings((s) => ({ ...s, dashboard: { ...s.dashboard, ...patch } }))

  return (
    <Modal
      title="Настройки"
      icon="gear"
      width={600}
      onCancel={closeDialog}
      footer={
        <button className="btn primary" onClick={closeDialog} data-autofocus>
          Готово
        </button>
      }
    >
      <div className="settings">
        <section>
          <h4>Тема</h4>
          <div className="cards themes">
            <button className={`card${settings.theme === 'system' ? ' on' : ''}`} onClick={() => updateSettings((s) => ({ ...s, theme: 'system' }))}>
              <div className="preview">
                <SystemArt light={THEMES[settings.systemThemes.light]} dark={THEMES[settings.systemThemes.dark]} accent={settings.accent} />
              </div>
              <span className="label">
                Как в Windows
                {settings.theme === 'system' && <Icon name="check" size={14} />}
              </span>
            </button>
            {THEME_IDS.map((id) => {
              const t = THEMES[id]
              return (
                <button key={id} className={`card${settings.theme === id ? ' on' : ''}`} onClick={() => updateSettings((s) => ({ ...s, theme: id }))}>
                  <div className="preview">
                    <ThemeArt theme={t} accent={settings.accent ?? t.vars.accent} />
                  </div>
                  <span className="label">
                    {t.label}
                    {settings.theme === id && <Icon name="check" size={14} />}
                  </span>
                </button>
              )
            })}
          </div>
          {settings.theme === 'system' && (
            <div className="theme-pair">
              <span className="fld-label">Когда в Windows светлое оформление</span>
              <ThemeSelect value={settings.systemThemes.light} onChange={(light) => updateSettings((s) => ({ ...s, systemThemes: { ...s.systemThemes, light } }))} />
              <span className="fld-label">Когда тёмное</span>
              <ThemeSelect value={settings.systemThemes.dark} onChange={(dark) => updateSettings((s) => ({ ...s, systemThemes: { ...s.systemThemes, dark } }))} />
            </div>
          )}
        </section>

        <section>
          <h4>Цвета</h4>
          <div className="setting-line">
            <span className="fld-label">Акцент — кнопки, выделение, курсор</span>
            <div className="swatches" role="radiogroup" aria-label="Цвет акцента">
              <button
                className={`swatch theme${settings.accent === null ? ' on' : ''}`}
                role="radio"
                aria-checked={settings.accent === null}
                title="Как у темы"
                onClick={() => updateSettings((s) => ({ ...s, accent: null }))}
              >
                Как у темы
              </button>
              {ACCENTS.map((a) => (
                <button
                  key={a.color}
                  className={`swatch${settings.accent === a.color ? ' on' : ''}`}
                  role="radio"
                  aria-checked={settings.accent === a.color}
                  aria-label={a.label}
                  title={a.label}
                  style={{ background: a.color }}
                  onClick={() => updateSettings((s) => ({ ...s, accent: a.color }))}
                />
              ))}
              <label
                className={`swatch custom${settings.accent && !ACCENTS.some((a) => a.color === settings.accent) ? ' on' : ''}`}
                title="Свой цвет…"
                style={settings.accent && !ACCENTS.some((a) => a.color === settings.accent) ? { background: settings.accent } : undefined}
              >
                <input
                  type="color"
                  aria-label="Свой цвет акцента"
                  value={settings.accent ?? '#3fb6a8'}
                  onChange={(e) => updateSettings((s) => ({ ...s, accent: e.target.value.toLowerCase() }))}
                />
              </label>
            </div>
          </div>
          <div className="setting-line">
            <span className="fld-label">Цвета терминала</span>
            <select value={term.scheme} onChange={(e) => setTerm({ scheme: e.target.value as ThemeId | 'theme' })}>
              <option value="theme">Как у темы окна</option>
              {THEME_IDS.map((id) => (
                <option key={id} value={id}>
                  {THEMES[id].label}
                </option>
              ))}
            </select>
          </div>
          <label className={`switch${info?.glassSupported ? '' : ' off'}`}>
            <span className="sw-text">
              Полупрозрачное окно
              <small>
                {info?.glassSupported
                  ? 'Сквозь заголовок и боковые панели мягко просвечивает рабочий стол. Терминал остаётся непрозрачным'
                  : 'Нужна Windows 11 версии 22H2 или новее'}
              </small>
            </span>
            <input
              type="checkbox"
              disabled={!info?.glassSupported}
              checked={settings.glass && !!info?.glassSupported}
              onChange={(e) => updateSettings((s) => ({ ...s, glass: e.target.checked }))}
            />
          </label>
        </section>

        <section>
          <h4>Раскладка</h4>
          <div className="cards">
            {LAYOUTS.map((l) => (
              <button key={l.id} className={`card${settings.layout === l.id ? ' on' : ''}`} onClick={() => updateSettings((s) => ({ ...s, layout: l.id }))}>
                <LayoutPreview id={l.id} />
                <span className="label">
                  {l.label}
                  {settings.layout === l.id && <Icon name="check" size={14} />}
                </span>
              </button>
            ))}
          </div>
        </section>

        <section>
          <h4>Терминал</h4>
          {shells.length > 0 && (
            <div className="setting-line">
              <span className="fld-label">Терминал компьютера по умолчанию</span>
              <select value={shells.some((sh) => sh.id === term.defaultShell) ? term.defaultShell : ''} onChange={(e) => setTerm({ defaultShell: e.target.value })}>
                <option value="">Автоматически ({shells[0].name})</option>
                {shells.map((sh) => (
                  <option key={sh.id} value={sh.id}>
                    {sh.name}
                    {sh.kind === 'wsl' ? ' (WSL)' : ''}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="setting-line">
            <span className="fld-label">Шрифт</span>
            <select value={term.font} onChange={(e) => setTerm({ font: e.target.value as TerminalFont })}>
              {(Object.keys(FONT_LABELS) as TerminalFont[]).map((f) => (
                <option key={f} value={f}>
                  {FONT_LABELS[f]}
                  {f === 'consolas' ? ' (системный)' : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="setting-line">
            <span className="fld-label">Размер шрифта</span>
            <div className="stepper">
              <button title="Меньше" onClick={() => setTerm({ fontSize: Math.max(9, term.fontSize - 1) })}>
                <Icon name="minus" size={14} />
              </button>
              <span>{term.fontSize}</span>
              <button title="Больше" onClick={() => setTerm({ fontSize: Math.min(28, term.fontSize + 1) })}>
                <Icon name="plus" size={14} />
              </button>
            </div>
          </div>
          <div className="setting-line">
            <span className="fld-label">Межстрочный интервал</span>
            <select value={term.lineHeight} onChange={(e) => setTerm({ lineHeight: Number(e.target.value) })}>
              {[1, 1.1, 1.2, 1.3, 1.4, 1.5].map((v) => (
                <option key={v} value={v}>
                  {v.toFixed(1)}
                </option>
              ))}
            </select>
          </div>
          <div className="setting-line">
            <span className="fld-label">Курсор</span>
            <div className="seg">
              {(
                [
                  ['block', 'Блок'],
                  ['bar', 'Черта'],
                  ['underline', 'Подчёркивание']
                ] as [CursorStyle, string][]
              ).map(([v, label]) => (
                <button key={v} className={term.cursorStyle === v ? 'on' : ''} onClick={() => setTerm({ cursorStyle: v })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="setting-line">
            <span className="fld-label">История прокрутки</span>
            <select value={term.scrollback} onChange={(e) => setTerm({ scrollback: Number(e.target.value) })}>
              {[1000, 5000, 10000, 50000, 100000].map((v) => (
                <option key={v} value={v}>
                  {v.toLocaleString('ru-RU')} строк
                </option>
              ))}
            </select>
          </div>
          <label className="switch">
            <span className="sw-text">Мигающий курсор</span>
            <input type="checkbox" checked={term.cursorBlink} onChange={(e) => setTerm({ cursorBlink: e.target.checked })} />
          </label>
          <label className="switch">
            <span className="sw-text">
              Копировать при выделении
              <small>Выделенный мышью текст сразу попадает в буфер обмена</small>
            </span>
            <input type="checkbox" checked={term.copyOnSelect} onChange={(e) => setTerm({ copyOnSelect: e.target.checked })} />
          </label>
          <label className="switch">
            <span className="sw-text">
              Подсвечивать ошибки и предупреждения
              <small>Слова error, failed, denied, warning, «ошибка» и похожие в выводе выделяются цветом. Поиск по выводу — Ctrl+Shift+F</small>
            </span>
            <input type="checkbox" checked={term.highlight} onChange={(e) => setTerm({ highlight: e.target.checked })} />
          </label>
          <label className="switch">
            <span className="sw-text">
              Правый клик вставляет
              <small>Правый щелчок в терминале вставляет текст из буфера обмена. Если выключено — правый клик открывает меню</small>
            </span>
            <input type="checkbox" checked={term.rightClickPaste} onChange={(e) => setTerm({ rightClickPaste: e.target.checked })} />
          </label>
        </section>

        <section>
          <h4>Боевые серверы</h4>
          <label className="switch">
            <span className="sw-text">
              Спрашивать перед опасными действиями
              <small>
                На серверах с меткой «Боевой» Termion покажет, что уйдёт на сервер, перед вставкой нескольких строк, запуском макроса и включением ввода
                во все терминалы. Метка ставится в настройках сессии или папки
              </small>
            </span>
            <input
              type="checkbox"
              checked={settings.safety.confirmProd}
              onChange={(e) => updateSettings((s) => ({ ...s, safety: { ...s.safety, confirmProd: e.target.checked } }))}
            />
          </label>
        </section>

        <section>
          <h4>Уведомления</h4>
          <label className="switch">
            <span className="sw-text">
              Долгая команда завершилась
              <small>Если команда шла дольше 10 секунд, а вкладка не на экране или окно свёрнуто. Щелчок по уведомлению открывает вкладку</small>
            </span>
            <input
              type="checkbox"
              checked={settings.notify.commands}
              onChange={(e) => updateSettings((s) => ({ ...s, notify: { ...s.notify, commands: e.target.checked } }))}
            />
          </label>
          <label className="switch">
            <span className="sw-text">
              Сервер с обзора перестал отвечать или диск заполнен
              <small>Для серверов на обзоре: пропала связь или корневой диск занят на 90 % и больше</small>
            </span>
            <input
              type="checkbox"
              checked={settings.notify.servers}
              onChange={(e) => updateSettings((s) => ({ ...s, notify: { ...s.notify, servers: e.target.checked } }))}
            />
          </label>
        </section>

        <section>
          <h4>Макросы</h4>
          <label className="switch">
            <span className="sw-text">
              Полоса макросов под терминалом
              <small>Кнопки макросов, которые видны в активной вкладке. Горячие клавиши работают и без неё</small>
            </span>
            <input
              type="checkbox"
              checked={settings.macros.showBar}
              onChange={(e) => updateSettings((s) => ({ ...s, macros: { ...s.macros, showBar: e.target.checked } }))}
            />
          </label>
        </section>

        <section>
          <h4>Обзор серверов</h4>
          <label className="switch">
            <span className="sw-text">
              Вкладка «Обзор»
              <small>
                Процессор, память и диски выбранных серверов с графиками. Серверы добавляете вы сами — к остальным Termion не подключается. О
                добавленных сведения собираются через открытую вкладку или фоновым подключением с сохранёнными ключами и паролями, без вопросов: пока
                обзор на экране — раз в 5 секунд, иначе раз в минуту
              </small>
            </span>
            <input type="checkbox" checked={dash.enabled} onChange={(e) => setDash({ enabled: e.target.checked })} />
          </label>
          <div className="setting-line">
            <span className="fld-label">
              {dash.servers.length
                ? `На обзоре ${dash.servers.length} ${plural(dash.servers.length, 'сервер', 'сервера', 'серверов')}`
                : 'На обзоре пока нет серверов — добавьте их на самом обзоре или из меню сессии'}
            </span>
            <button className="btn sm" disabled={!dash.servers.length} onClick={() => setDash({ servers: [] })}>
              Убрать все
            </button>
          </div>
        </section>

        <section>
          <h4>Сервер</h4>
          <label className="switch">
            <span className="sw-text">
              Нагрузка сервера в строке состояния
              <small>Процессор, память и свободное место на диске у сервера активной вкладки. Обновляется раз в 5 секунд, только пока окно на экране</small>
            </span>
            <input
              type="checkbox"
              checked={settings.monitor.statusBar}
              onChange={(e) => updateSettings((s) => ({ ...s, monitor: { ...s.monitor, statusBar: e.target.checked } }))}
            />
          </label>
        </section>

        <section>
          <h4>Файлы и редактор</h4>
          <label className="switch">
            <span className="sw-text">
              Показывать скрытые файлы
              <small>Файлы и папки, имя которых начинается с точки: .env, .bashrc, .git</small>
            </span>
            <input
              type="checkbox"
              checked={settings.files.showHidden}
              onChange={(e) => updateSettings((s) => ({ ...s, files: { ...s.files, showHidden: e.target.checked } }))}
            />
          </label>
          <label className="switch">
            <span className="sw-text">
              Следовать за папкой терминала
              <small>После cd в терминале дерево файлов переходит в ту же папку</small>
            </span>
            <input
              type="checkbox"
              checked={settings.files.followTerminal}
              onChange={(e) => updateSettings((s) => ({ ...s, files: { ...s.files, followTerminal: e.target.checked } }))}
            />
          </label>
          <label className="switch">
            <span className="sw-text">
              Спрашивать перед перемещением
              <small>Когда файлы перетаскивают мышью в другую папку дерева</small>
            </span>
            <input
              type="checkbox"
              checked={settings.files.confirmMove}
              onChange={(e) => updateSettings((s) => ({ ...s, files: { ...s.files, confirmMove: e.target.checked } }))}
            />
          </label>
          <label className="switch">
            <span className="sw-text">
              Перенос длинных строк в редакторе
              <small>Переключается и в самом редакторе — Alt+Z</small>
            </span>
            <input
              type="checkbox"
              checked={settings.editor.wordWrap}
              onChange={(e) => updateSettings((s) => ({ ...s, editor: { ...s.editor, wordWrap: e.target.checked } }))}
            />
          </label>
        </section>

        <section>
          <h4>Перенос на другой компьютер</h4>
          <div className="transfer-row">
            <p className="mtext">Сессии с папками, макросы, прокси, настройки и (по желанию) сохранённые пароли — в один файл, который открывается в Termion на другом компьютере.</p>
            <div className="transfer-acts">
              <button className="btn sm" onClick={() => openDialog({ type: 'export' })}>
                <Icon name="upload" />
                Выгрузить в файл…
              </button>
              <button className="btn sm" onClick={() => void startImport()}>
                <Icon name="download" />
                Загрузить из файла…
              </button>
            </div>
          </div>
        </section>

        {info && (
          <section>
            <h4>О программе</h4>
            <div className="about">
              <Logo size={30} />
              <div className="grow">
                <b>Termion {info.version}</b> · Electron {info.electron}
                <span className="path mono" title={info.dataDir}>
                  {info.dataDir}
                </span>
              </div>
              <button className="btn sm" onClick={() => void api.app.openDataDir()}>
                <Icon name="folder" />
                Папка данных
              </button>
            </div>
          </section>
        )}
      </div>
    </Modal>
  )
}
