// Перенос на другой компьютер.
// Выгрузка: что взять (все сессии или выбранные, макросы, прокси, настройки, ключи серверов,
// пароли) и пароль файла. Загрузка: пароль файла, что в нём, что из этого взять и куда положить.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { sessionIds, walk } from '@shared/tree'
import type { ExportResult, ImportPreview, ImportResult } from '@shared/types'
import { api, errorText } from '../../api'
import { plural } from '../../format'
import { closeDialog, flushSaves, reloadData, select, toast } from '../../store/actions'
import { useApp } from '../../store/app'
import { contentsText, importFolderName, transferDate } from '../../store/transfer'
import { Icon } from '../Icon'
import { SessionPicker } from '../SessionPicker'
import { Modal } from './Modal'

const MIN_PASSWORD = 8

/** Строка выбора: галочка, название с пояснением, сколько. */
function Option({
  checked,
  onChange,
  label,
  hint,
  count,
  disabled,
  children
}: {
  checked: boolean
  onChange: (v: boolean) => void
  label: string
  hint?: string
  count?: string
  disabled?: boolean
  children?: ReactNode
}) {
  return (
    <div className={`tr-opt${checked ? ' on' : ''}${disabled ? ' off' : ''}`}>
      <label className="tr-opt-row">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        <span className="tr-opt-text">
          <b>{label}</b>
          {hint && <small>{hint}</small>}
        </span>
        {count && <span className="tr-opt-count">{count}</span>}
      </label>
      {children}
    </div>
  )
}

/** Поле пароля с кнопкой «показать». */
function PasswordField({
  label,
  value,
  onChange,
  shown,
  onToggle,
  error,
  autoFocus,
  onEnter
}: {
  label: string
  value: string
  onChange: (v: string) => void
  shown: boolean
  onToggle?: () => void
  error?: string | null
  autoFocus?: boolean
  onEnter?: () => void
}) {
  return (
    <label className={`fld${error ? ' invalid' : ''}`}>
      <span>{label}</span>
      <div className="pw">
        <input
          type={shown ? 'text' : 'password'}
          value={value}
          autoFocus={autoFocus}
          data-autofocus={autoFocus ? true : undefined}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && onEnter?.()}
          autoComplete="new-password"
          spellCheck={false}
        />
        {onToggle && (
          <button type="button" className="icon-btn" title={shown ? 'Скрыть пароль' : 'Показать пароль'} aria-label={shown ? 'Скрыть пароль' : 'Показать пароль'} onClick={onToggle}>
            <Icon name={shown ? 'eyeOff' : 'eye'} />
          </button>
        )}
      </div>
      {error && <span className="err">{error}</span>}
    </label>
  )
}

const count = (n: number, one: string, few: string, many: string) => `${n} ${plural(n, one, few, many)}`

// ---------- выгрузка ----------

export function ExportDialog() {
  const tree = useApp((s) => s.tree)
  const macros = useApp((s) => s.macros)
  const proxies = useApp((s) => s.proxies)
  const all = useMemo(() => sessionIds(tree), [tree])

  const [sessionsOn, setSessionsOn] = useState(all.length > 0)
  const [picked, setPicked] = useState<Set<string>>(() => new Set(all))
  const [choosing, setChoosing] = useState(false)
  const [macrosOn, setMacrosOn] = useState(macros.length > 0)
  const [proxiesOn, setProxiesOn] = useState(proxies.length > 0)
  const [settingsOn, setSettingsOn] = useState(true)
  const [hostsOn, setHostsOn] = useState(true)
  const [secretsOn, setSecretsOn] = useState(true)
  const [encrypt, setEncrypt] = useState(true)
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [shown, setShown] = useState(false)
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<ExportResult | null>(null)

  const chosen = sessionsOn ? all.filter((id) => picked.has(id)) : []
  const keyFiles = useMemo(() => {
    let n = 0
    const set = new Set(chosen)
    walk(tree, (node) => {
      if (node.type === 'session' && set.has(node.id) && node.auth === 'key' && node.keyPath) n++
    })
    return n
  }, [tree, chosen])

  const locked = encrypt || secretsOn
  const pwProblem = !locked ? null : [...password].length < MIN_PASSWORD ? `Не короче ${MIN_PASSWORD} знаков` : null
  const repeatProblem = !locked || shown ? null : repeat !== password ? 'Пароли не совпадают' : null
  const nothing = !chosen.length && !macrosOn && !proxiesOn && !settingsOn
  const ready = !nothing && !pwProblem && !repeatProblem && !busy

  const run = async () => {
    setTouched(true)
    if (!ready) return
    setBusy(true)
    setError(null)
    try {
      await flushSaves()
      const res = await api.transfer.export({
        sessionIds: chosen,
        macros: macrosOn,
        proxies: proxiesOn,
        settings: settingsOn,
        knownHosts: hostsOn && chosen.length > 0,
        secrets: secretsOn,
        password: locked ? password : null
      })
      if (res) setDone(res)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    return (
      <Modal
        key="done"
        title="Файл готов"
        subtitle={done.path.split(/[\\/]/).pop()}
        icon="check"
        tone="success"
        width={560}
        onCancel={closeDialog}
        footer={
          <>
            <button className="btn left" onClick={() => void api.app.showInFolder(done.path)}>
              <Icon name="folder" />
              Показать в папке
            </button>
            <button className="btn primary" data-autofocus onClick={closeDialog}>
              Готово
            </button>
          </>
        }
      >
        <div className="tr">
          <p className="note ok">
            <Icon name="check" />
            <span>В файле: {contentsText(done.contents)}.</span>
          </p>
          <span className="tr-path mono" title={done.path}>
            {done.path}
          </span>
          <p className="mtext">
            На другом компьютере: Termion → Настройки → «Перенос на другой компьютер» → <b>Загрузить из файла</b>.
            {locked && ' Понадобится пароль файла — Termion его нигде не сохраняет.'}
          </p>
          {keyFiles > 0 && (
            <p className="note warn">
              <Icon name="key" />
              <span>
                Файлы ключей в выгрузку не входят ({count(keyFiles, 'сессия входит', 'сессии входят', 'сессий входят')} по ключу) — перенесите их сами, лучше по тем же путям.
              </span>
            </p>
          )}
        </div>
      </Modal>
    )
  }

  return (
    <Modal
      key="form"
      title="Выгрузить в файл"
      subtitle="Для Termion на другом компьютере"
      icon="upload"
      width={600}
      closeOnBackdrop={false}
      onCancel={closeDialog}
      footer={
        <>
          <button className="btn" onClick={closeDialog}>
            Отмена
          </button>
          <button className="btn primary" disabled={busy || nothing} onClick={() => void run()}>
            <Icon name={busy ? 'refresh' : 'upload'} className={busy ? 'spin' : undefined} />
            {busy ? 'Выгружаю…' : 'Выгрузить…'}
          </button>
        </>
      }
    >
      <div className="tr">
        <div className="tr-opts" role="group" aria-label="Что выгрузить">
          <Option
            checked={sessionsOn}
            onChange={setSessionsOn}
            disabled={!all.length}
            label="Сессии и папки"
            hint="Адреса, способы входа, маршруты, туннели, метки"
            count={all.length ? (all.every((id) => picked.has(id)) ? `все ${all.length}` : `${all.filter((id) => picked.has(id)).length} из ${all.length}`) : 'нет'}
          >
            {sessionsOn && all.length > 0 && (
              <div className="tr-sub">
                <button className="link-btn" onClick={() => setChoosing((v) => !v)} aria-expanded={choosing}>
                  {choosing ? 'Скрыть список' : 'Выбрать сессии…'}
                </button>
                {choosing && (
                  <>
                    <span className="tr-sub-acts">
                      <button className="link-btn" onClick={() => setPicked(new Set(all))}>
                        Все
                      </button>
                      <button className="link-btn" onClick={() => setPicked(new Set())}>
                        Ни одной
                      </button>
                    </span>
                    <div className="fld tr-pick">
                      <SessionPicker selected={picked} onChange={setPicked} />
                    </div>
                  </>
                )}
              </div>
            )}
          </Option>
          <Option checked={macrosOn} onChange={setMacrosOn} disabled={!macros.length} label="Макросы" count={macros.length ? String(macros.length) : 'нет'} />
          <Option checked={proxiesOn} onChange={setProxiesOn} disabled={!proxies.length} label="Прокси" count={proxies.length ? String(proxies.length) : 'нет'} />
          <Option checked={settingsOn} onChange={setSettingsOn} label="Настройки и внешний вид" hint="Тема, шрифт, терминал, обзор серверов" />
          <Option
            checked={hostsOn && chosen.length > 0}
            onChange={setHostsOn}
            disabled={!chosen.length}
            label="Доверенные ключи серверов"
            hint="Чтобы на новом компьютере не подтверждать каждый сервер заново"
          />
          <Option
            checked={secretsOn}
            onChange={(v) => {
              setSecretsOn(v)
              if (v) setEncrypt(true)
            }}
            label="Сохранённые пароли"
            hint="Пароли сессий и прокси, фразы-пароли ключей — только в зашифрованный файл"
          />
        </div>

        <div className="tr-lock">
          <label className="check">
            <input type="checkbox" checked={locked} disabled={secretsOn} onChange={(e) => setEncrypt(e.target.checked)} />
            Зашифровать файл паролем
            {secretsOn && <span className="check-hint">— обязательно, раз в файле пароли</span>}
          </label>
          {locked ? (
            <div className="row2">
              <div className="grow">
                <PasswordField
                  label="Пароль файла"
                  value={password}
                  onChange={setPassword}
                  shown={shown}
                  onToggle={() => setShown((v) => !v)}
                  error={touched || password ? pwProblem : null}
                  onEnter={() => void run()}
                />
              </div>
              {!shown && (
                <div className="grow">
                  <PasswordField label="Ещё раз" value={repeat} onChange={setRepeat} shown={false} error={touched || repeat ? repeatProblem : null} onEnter={() => void run()} />
                </div>
              )}
            </div>
          ) : (
            <p className="note warn">
              <Icon name="warn" />
              <span>Файл откроется без пароля, а в нём адреса серверов и имена пользователей. Не оставляйте его там, где его могут взять другие.</span>
            </p>
          )}
          {locked && (
            <span className="tr-hint">
              <Icon name="lock" size={13} />
              Файл шифруется (AES-256). Без этого пароля его не открыть — Termion пароль файла не запоминает.
            </span>
          )}
        </div>

        {keyFiles > 0 && (
          <p className="note">
            <Icon name="key" />
            <span>
              {count(keyFiles, 'сессия входит', 'сессии входят', 'сессий входят')} по файлу ключа. Сами файлы ключей в выгрузку не входят — их нужно перенести отдельно.
            </span>
          </p>
        )}
        {nothing && touched && (
          <p className="note warn">
            <Icon name="warn" />
            <span>Ничего не выбрано.</span>
          </p>
        )}
        {error && (
          <p className="note danger" role="alert">
            <Icon name="warn" />
            <span>{error}</span>
          </p>
        )}
      </div>
    </Modal>
  )
}

// ---------- загрузка ----------

export function ImportDialog({ preview: initial }: { preview: ImportPreview }) {
  const tree = useApp((s) => s.tree)
  const fresh = useMemo(() => sessionIds(tree).length === 0, [tree])
  const [preview, setPreview] = useState(initial)
  const [password, setPassword] = useState('')
  const [shown, setShown] = useState(false)
  const [pwError, setPwError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  const applied = useRef(false)

  const c = preview.contents
  const dupes = preview.sessions.filter((s) => s.duplicate).length
  const keyFiles = preview.sessions.filter((s) => s.keyFile).length
  const [sessionsOn, setSessionsOn] = useState(true)
  const [macrosOn, setMacrosOn] = useState(true)
  const [proxiesOn, setProxiesOn] = useState(true)
  // В чистую программу — как было; в программу со своими сессиями — настройки свои, сессии в отдельную папку.
  const [settingsOn, setSettingsOn] = useState(fresh)
  const [hostsOn, setHostsOn] = useState(true)
  const [secretsOn, setSecretsOn] = useState(true)
  const [skipDupes, setSkipDupes] = useState(true)
  const [folderOn, setFolderOn] = useState(!fresh)
  const [folder, setFolder] = useState(importFolderName)

  // Закрыли, ничего не загрузив, — главный процесс забывает расшифрованный файл.
  useEffect(
    () => () => {
      if (!applied.current) api.transfer.discard(initial.token)
    },
    [initial.token]
  )

  const unlock = async () => {
    if (!password || busy) return
    setBusy(true)
    setPwError(null)
    try {
      setPreview(await api.transfer.unlock(preview.token, password))
      setPassword('')
    } catch (err) {
      setPwError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const nothing = !(sessionsOn && c.sessions) && !(macrosOn && c.macros) && !(proxiesOn && c.proxies) && !(settingsOn && c.settings)

  const apply = async () => {
    if (busy || nothing) return
    setBusy(true)
    setError(null)
    try {
      await flushSaves()
      const res = await api.transfer.apply({
        token: preview.token,
        sessions: sessionsOn,
        macros: macrosOn,
        proxies: proxiesOn,
        settings: settingsOn,
        knownHosts: hostsOn && sessionsOn,
        secrets: secretsOn,
        skipDuplicates: skipDupes,
        folder: folderOn ? folder : null
      })
      applied.current = true
      await reloadData()
      if (res.folderId) select(res.folderId)
      setResult(res)
    } catch (err) {
      setError(errorText(err))
      if (applied.current) toast('Загружено, но список не обновился — перезапустите Termion.', 'error', 8000)
    } finally {
      setBusy(false)
    }
  }

  const subtitle = [preview.fileName, transferDate(preview.createdAt), preview.app].filter(Boolean).join(' · ')

  // ---------- итог ----------
  if (result) {
    const parts: string[] = []
    if (result.sessions) parts.push(count(result.sessions, 'сессия', 'сессии', 'сессий'))
    if (result.macros) parts.push(count(result.macros, 'макрос', 'макроса', 'макросов'))
    if (result.proxies) parts.push(`${result.proxies} прокси`)
    if (result.settings) parts.push('настройки')
    if (result.knownHosts) parts.push(`ключи ${count(result.knownHosts, 'сервера', 'серверов', 'серверов')}`)
    if (result.secrets) parts.push(count(result.secrets, 'пароль', 'пароля', 'паролей'))
    return (
      <Modal
        key="done"
        title="Загружено"
        subtitle={preview.fileName}
        icon="check"
        tone="success"
        width={560}
        onCancel={closeDialog}
        footer={
          <button className="btn primary" data-autofocus onClick={closeDialog}>
            Готово
          </button>
        }
      >
        <div className="tr">
          <p className="note ok">
            <Icon name="check" />
            <span>
              {parts.length ? `Добавлено: ${parts.join(', ')}.` : 'Ничего нового — всё это уже было.'}
              {result.skipped > 0 && ` ${count(result.skipped, 'сессия уже была', 'сессии уже были', 'сессий уже были')} — их не трогал.`}
            </span>
          </p>
          {result.notes.map((n) => (
            <p key={n} className="note warn">
              <Icon name="warn" />
              <span>{n}</span>
            </p>
          ))}
          {keyFiles > 0 && result.sessions > 0 && (
            <p className="note">
              <Icon name="key" />
              <span>Сессиям со входом по ключу нужны сами файлы ключей — положите их по тем же путям или укажите новые в настройках сессии.</span>
            </p>
          )}
        </div>
      </Modal>
    )
  }

  // ---------- нужен пароль ----------
  if (preview.locked) {
    return (
      <Modal
        key="locked"
        title="Загрузить из файла"
        subtitle={subtitle}
        icon="lock"
        width={520}
        onCancel={closeDialog}
        footer={
          <>
            <button className="btn" onClick={closeDialog}>
              Отмена
            </button>
            <button className="btn primary" disabled={!password || busy} onClick={() => void unlock()}>
              <Icon name={busy ? 'refresh' : 'lock'} className={busy ? 'spin' : undefined} />
              {busy ? 'Проверяю…' : 'Открыть'}
            </button>
          </>
        }
      >
        <div className="tr">
          <p className="mtext">
            Файл зашифрован. В нём: <b>{contentsText(c)}</b>.
          </p>
          <PasswordField
            label="Пароль файла"
            value={password}
            onChange={(v) => {
              setPassword(v)
              setPwError(null)
            }}
            shown={shown}
            onToggle={() => setShown((v) => !v)}
            error={pwError}
            autoFocus
            onEnter={() => void unlock()}
          />
        </div>
      </Modal>
    )
  }

  // ---------- что загрузить ----------
  return (
    <Modal
      key="open"
      title="Загрузить из файла"
      subtitle={subtitle}
      icon="download"
      width={640}
      closeOnBackdrop={false}
      onCancel={closeDialog}
      footer={
        <>
          <button className="btn" onClick={closeDialog}>
            Отмена
          </button>
          <button className="btn primary" data-autofocus disabled={busy || nothing} onClick={() => void apply()}>
            <Icon name={busy ? 'refresh' : 'download'} className={busy ? 'spin' : undefined} />
            {busy ? 'Загружаю…' : 'Загрузить'}
          </button>
        </>
      }
    >
      <div className="tr">
        <div className="tr-opts" role="group" aria-label="Что загрузить">
          <Option
            checked={sessionsOn && c.sessions > 0}
            onChange={setSessionsOn}
            disabled={!c.sessions}
            label="Сессии и папки"
            count={c.sessions ? `${c.sessions}${dupes ? `, уже есть ${dupes}` : ''}` : 'нет'}
          >
            {sessionsOn && c.sessions > 0 && (
              <div className="tr-sub">
                <ul className="tr-list" aria-label="Сессии в файле">
                  {preview.sessions.map((s, i) => (
                    <li key={i} className={s.duplicate && skipDupes ? 'is-dupe' : undefined}>
                      <span className="tr-list-name">
                        <b>{s.name}</b>
                        <span className="mono">
                          {s.username}@{s.host}
                          {s.port !== 22 ? `:${s.port}` : ''}
                          {s.folder ? ` · ${s.folder}` : ''}
                        </span>
                      </span>
                      {s.keyFile && (
                        <span className="tr-tag" title="Вход по файлу ключа — сам ключ не переносится">
                          <Icon name="key" size={12} />
                          ключ
                        </span>
                      )}
                      {s.duplicate && <span className="tr-tag dupe">уже есть</span>}
                    </li>
                  ))}
                </ul>
                {dupes > 0 && (
                  <label className="check">
                    <input type="checkbox" checked={skipDupes} onChange={(e) => setSkipDupes(e.target.checked)} />
                    Не добавлять те, что уже есть ({dupes})
                    <span className="check-hint">— тот же адрес, порт и пользователь</span>
                  </label>
                )}
                <div className="tr-folder">
                  <label className="check">
                    <input type="checkbox" checked={folderOn} onChange={(e) => setFolderOn(e.target.checked)} />
                    Положить в отдельную папку
                  </label>
                  {folderOn && (
                    <input className="tr-folder-name" value={folder} onChange={(e) => setFolder(e.target.value)} aria-label="Название папки" maxLength={120} spellCheck={false} />
                  )}
                </div>
              </div>
            )}
          </Option>
          <Option checked={macrosOn && c.macros > 0} onChange={setMacrosOn} disabled={!c.macros} label="Макросы" hint={preview.macros.slice(0, 6).join(', ') || undefined} count={c.macros ? String(c.macros) : 'нет'} />
          <Option checked={proxiesOn && c.proxies > 0} onChange={setProxiesOn} disabled={!c.proxies} label="Прокси" hint={preview.proxies.slice(0, 4).join(', ') || undefined} count={c.proxies ? String(c.proxies) : 'нет'} />
          <Option
            checked={settingsOn && c.settings}
            onChange={setSettingsOn}
            disabled={!c.settings}
            label="Настройки и внешний вид"
            hint={c.settings ? 'Заменят текущие: тема, шрифт, терминал, обзор серверов' : undefined}
            count={c.settings ? undefined : 'нет'}
          />
          <Option
            checked={hostsOn && c.knownHosts > 0 && sessionsOn}
            onChange={setHostsOn}
            disabled={!c.knownHosts || !sessionsOn}
            label="Доверенные ключи серверов"
            hint="Свои ключи не заменяются: если ключ другой, Termion спросит при подключении"
            count={c.knownHosts ? String(c.knownHosts) : 'нет'}
          />
          <Option
            checked={secretsOn && c.secrets > 0}
            onChange={setSecretsOn}
            disabled={!c.secrets}
            label="Сохранённые пароли"
            hint="Хранятся здесь в защищённом хранилище Windows; свои пароли не заменяются"
            count={c.secrets ? String(c.secrets) : 'нет'}
          />
        </div>
        {error && (
          <p className="note danger" role="alert">
            <Icon name="warn" />
            <span>{error}</span>
          </p>
        )}
      </div>
    </Modal>
  )
}
