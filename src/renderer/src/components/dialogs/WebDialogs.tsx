// Окна веб-панелей: открыть страницу сервера (адрес, найденное на сервере, сохранённое),
// сохранить панель в сессии, ответить странице, которая спрашивает логин и пароль.

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { findSession, newId } from '@shared/tree'
import type { WebAuthRequest, WebFound, WebScanResult } from '@shared/types'
import { normalizeWebUrl, parseWebAddress, webLabel } from '@shared/web'
import { api, errorText } from '../../api'
import { plural } from '../../format'
import { closeDialog, openDialog, toast } from '../../store/actions'
import { isTerminal, useApp } from '../../store/app'
import { answerAuth, linkFor, openWeb, openWebLink, removeWebLink, saveWebLink } from '../../store/web'
import { Icon } from '../Icon'
import { Modal } from './Modal'

/** Результат поиска хранится, пока открыта программа: повторно открыть окно — без ожидания. */
const scans = new Map<string, { at: number; result: WebScanResult }>()
const SCAN_FRESH = 2 * 60_000

function foundName(f: WebFound): string {
  return f.title || f.process || f.server || 'Страница без заголовка'
}

export function WebOpenDialog({ sessionId }: { sessionId: string }) {
  const session = useApp((s) => findSession(s.tree, sessionId))
  const live = useApp((s) => s.tabs.some((t) => isTerminal(t) && !t.local && t.sessionId === sessionId && t.state === 'connected'))
  const tree = useApp((s) => s.tree)
  const [address, setAddress] = useState('')
  const [touched, setTouched] = useState(false)
  const cached = scans.get(sessionId)
  const [scan, setScan] = useState<{ state: 'idle' | 'busy' | 'done' | 'error'; result?: WebScanResult; error?: string }>(() =>
    cached && Date.now() - cached.at < SCAN_FRESH ? { state: 'done', result: cached.result } : { state: 'idle' }
  )
  const jobRef = useRef<string | null>(null)

  const startScan = async () => {
    if (jobRef.current) return
    const jobId = newId()
    jobRef.current = jobId
    setScan({ state: 'busy' })
    try {
      const result = await api.web.scan(sessionId, jobId)
      if (jobRef.current !== jobId) return
      scans.set(sessionId, { at: Date.now(), result })
      setScan({ state: 'done', result })
    } catch (err) {
      if (jobRef.current !== jobId) return
      setScan({ state: 'error', error: errorText(err) })
    } finally {
      if (jobRef.current === jobId) jobRef.current = null
    }
  }

  // Сервер уже подключён — смотрим сразу (тем же подключением, без нового входа).
  useEffect(() => {
    if (live && scan.state === 'idle') void startScan()
    return () => {
      if (jobRef.current) api.web.cancelScan(jobRef.current)
      jobRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!session) return null
  const links = session.web ?? []
  const parsed = parseWebAddress(address)
  const addressError = touched && address.trim() && !parsed ? 'Например: 127.0.0.1:3000, localhost:8080/admin или https://127.0.0.1:9443' : null

  const open = (url: string, title?: string, linkId?: string) => {
    closeDialog()
    openWeb(sessionId, url, { title, linkId })
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setTouched(true)
    if (!parsed) {
      if (!address.trim()) toast('Введите адрес страницы на сервере', 'error')
      return
    }
    open(parsed)
  }
  const saveFound = (f: WebFound) =>
    openDialog({ type: 'web-link', sessionId, editId: null, name: foundName(f) === 'Страница без заголовка' ? webLabel(f.url) : foundName(f), url: f.url, back: 'web' })

  const result = scan.result
  return (
    <Modal
      title={`Веб-панель — «${session.name}»`}
      icon="browser"
      width={680}
      onCancel={closeDialog}
      footer={
        <button className="btn" onClick={closeDialog}>
          Закрыть
        </button>
      }
    >
      <div className="wb">
        <form className="wb-go" onSubmit={submit}>
          <label className={`fld grow${addressError ? ' invalid' : ''}`}>
            <span>Адрес на сервере</span>
            <input
              data-autofocus
              className="mono"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="127.0.0.1:3000 или localhost:8080/admin"
              spellCheck={false}
              aria-label="Адрес на сервере"
            />
            {addressError && <span className="err">{addressError}</span>}
          </label>
          <button type="submit" className="btn primary">
            <Icon name="browser" />
            Открыть
          </button>
        </form>
        <p className="note">
          <Icon name="info" />
          <span>
            Страница откроется во вкладке Termion, а все её запросы пойдут через сервер: <b>127.0.0.1</b> и <b>localhost</b> — это сам сервер. Открывать порт в интернет
            не нужно.
          </span>
        </p>

        {links.length > 0 && (
          <section className="wb-sec">
            <h4>Сохранённые в сессии</h4>
            <div className="tn-list">
              {links.map((l) => (
                <div key={l.id} className="tn-row wb-row">
                  <span className="tn-ic wb-ic saved">
                    <Icon name="starOn" />
                  </span>
                  <div className="tn-main">
                    <b>{l.name}</b>
                    <span className="mono">{webLabel(l.url)}</span>
                  </div>
                  <button
                    className="icon-btn"
                    title="Изменить"
                    aria-label={`Изменить «${l.name}»`}
                    onClick={() => openDialog({ type: 'web-link', sessionId, editId: l.id, name: l.name, url: l.url, back: 'web' })}
                  >
                    <Icon name="edit" />
                  </button>
                  <button
                    className="icon-btn"
                    title="Удалить из сессии"
                    aria-label={`Удалить «${l.name}»`}
                    onClick={() => void removeWebLink(sessionId, l.id).catch((err) => toast(errorText(err), 'error', 6000))}
                  >
                    <Icon name="trash" />
                  </button>
                  <button
                    className="btn sm"
                    onClick={() => {
                      closeDialog()
                      openWebLink(sessionId, l)
                    }}
                  >
                    Открыть
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className="wb-sec">
          <h4>
            Найдено на сервере
            {scan.state === 'done' && (
              <button className="btn xs" onClick={() => void startScan()} title="Посмотреть ещё раз">
                <Icon name="refresh" />
                Искать снова
              </button>
            )}
          </h4>
          {scan.state === 'idle' && (
            <div className="tn-empty wb-empty">
              <Icon name="search" size={22} />
              <span>Termion посмотрит, какие порты слушает сервер, и проверит, какие из них — веб-страницы. На сервере ничего не меняется.</span>
              <button className="btn sm primary" onClick={() => void startScan()}>
                <Icon name="plug" />
                Подключиться и найти
              </button>
            </div>
          )}
          {scan.state === 'busy' && (
            <div className="tn-empty wb-empty">
              <Icon name="refresh" size={22} className="spin" />
              <span>Смотрю, что слушает на сервере…</span>
            </div>
          )}
          {scan.state === 'error' && (
            <div className="tn-empty wb-empty">
              <Icon name="warn" size={22} />
              <span>{scan.error}</span>
              <button className="btn sm" onClick={() => void startScan()}>
                <Icon name="refresh" />
                Ещё раз
              </button>
            </div>
          )}
          {scan.state === 'done' && result && result.found.length > 0 && (
            <div className="tn-list">
              {result.found.map((f) => {
                const saved = linkFor(tree, sessionId, f.url)
                return (
                  <div key={f.url} className="tn-row wb-row" data-found={f.port}>
                    <span className={`tn-ic wb-ic ${f.local ? 'local' : 'open'}`}>
                      <Icon name="browser" />
                    </span>
                    <div className="tn-main">
                      <b>{foundName(f)}</b>
                      <span className="mono">
                        {webLabel(f.url)}
                        {f.process && f.process !== foundName(f) ? ` · ${f.process}` : ''}
                      </span>
                    </div>
                    {f.status === 401 && <span className="wb-tag">с паролем</span>}
                    <span
                      className={`wb-tag ${f.local ? 'local' : 'open'}`}
                      title={f.local ? 'Порт слушается только на самом сервере — из интернета его не видно' : 'Порт открыт и для других компьютеров (если не закрыт брандмауэром)'}
                    >
                      {f.local ? 'только на сервере' : 'открыт наружу'}
                    </span>
                    <button
                      className={`icon-btn${saved ? ' on' : ''}`}
                      title={saved ? `Сохранена как «${saved.name}»` : 'Сохранить в сессии'}
                      aria-label="Сохранить в сессии"
                      onClick={() => (saved ? undefined : saveFound(f))}
                      disabled={!!saved}
                    >
                      <Icon name={saved ? 'starOn' : 'star'} />
                    </button>
                    <button className="btn sm" onClick={() => open(f.url, f.title ?? undefined, saved?.id)}>
                      Открыть
                    </button>
                  </div>
                )
              })}
            </div>
          )}
          {scan.state === 'done' && result && !result.found.length && (
            <div className="tn-empty wb-empty">
              <Icon name="browser" size={22} />
              <b>Веб-страниц не нашлось</b>
              <span>
                {result.other ? `Других открытых портов: ${result.other} (базы данных, почта, SSH и т. п.). ` : ''}
                Если панель работает в контейнере Docker без опубликованного порта — введите её адрес вручную, например 172.17.0.2:9000.
              </span>
            </div>
          )}
          {scan.state === 'done' && result && result.found.length > 0 && result.other > 0 && (
            <p className="wb-more">
              Ещё {result.other} {plural(result.other, 'порт', 'порта', 'портов')} — не веб-страницы (базы данных, почта, SSH и т. п.).
            </p>
          )}
          {scan.state === 'done' && result?.note && (
            <p className="note warn">
              <Icon name="warn" />
              <span>{result.note}</span>
            </p>
          )}
        </section>
      </div>
    </Modal>
  )
}

export function WebLinkDialog({ sessionId, editId, name: initialName, url: initialUrl, back }: { sessionId: string; editId: string | null; name: string; url: string; back?: 'web' }) {
  const session = useApp((s) => findSession(s.tree, sessionId))
  const [name, setName] = useState(initialName)
  const [url, setUrl] = useState(initialUrl)
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const done = () => (back === 'web' ? openDialog({ type: 'web', sessionId }) : closeDialog())

  if (!session) return null
  const parsed = normalizeWebUrl(url) ?? parseWebAddress(url)
  const errors = {
    name: !name.trim() ? 'Введите название' : name.trim().length > 120 ? 'Не длиннее 120 знаков' : null,
    url: !parsed ? 'Например: http://127.0.0.1:3000/' : null
  }
  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    setTouched(true)
    if (errors.name || errors.url || !parsed) return
    setBusy(true)
    try {
      await saveWebLink(sessionId, editId, name.trim(), parsed)
      toast(editId ? 'Сохранено' : `Сохранено в сессии «${session.name}»`, 'success')
      done()
    } catch (err) {
      toast(errorText(err), 'error', 6000)
      setBusy(false)
    }
  }
  const remove = async () => {
    if (!editId) return
    try {
      await removeWebLink(sessionId, editId)
      toast('Удалено из сессии', 'success')
      done()
    } catch (err) {
      toast(errorText(err), 'error', 6000)
    }
  }
  return (
    <Modal
      title={editId ? 'Сохранённая веб-панель' : 'Сохранить веб-панель'}
      subtitle={`Сессия «${session.name}»`}
      icon="star"
      width={520}
      onCancel={done}
      footer={
        <>
          {editId && (
            <button className="btn danger-text left" onClick={() => void remove()}>
              <Icon name="trash" />
              Удалить
            </button>
          )}
          <button className="btn" onClick={done}>
            Отмена
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void submit()}>
            Сохранить
          </button>
        </>
      }
    >
      <form className="wb" onSubmit={(e) => void submit(e)}>
        <label className={`fld${touched && errors.name ? ' invalid' : ''}`}>
          <span>Название</span>
          <input data-autofocus value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="например, Мониторинг" />
          {touched && errors.name && <span className="err">{errors.name}</span>}
        </label>
        <label className={`fld${touched && errors.url ? ' invalid' : ''}`}>
          <span>Адрес на сервере</span>
          <input className="mono" value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
          {touched && errors.url && <span className="err">{errors.url}</span>}
        </label>
        <p className="note">
          <Icon name="info" />
          <span>Сохранённые панели открываются в один щелчок: из меню сессии, из сведений о сервере и из палитры команд (Ctrl+P).</span>
        </p>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}

/** Страница спрашивает логин и пароль средствами самого HTTP (окно входа браузера). */
export function WebAuthDialog({ req }: { req: WebAuthRequest }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [shown, setShown] = useState(false)
  const where = `${req.host.includes(':') ? `[${req.host}]` : req.host}:${req.port}`
  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    answerAuth(req.id, { username, password })
  }
  return (
    <Modal
      title="Вход на страницу"
      subtitle={where}
      icon="lock"
      width={440}
      closeOnBackdrop={false}
      onCancel={() => answerAuth(req.id, null)}
      footer={
        <>
          <button className="btn" onClick={() => answerAuth(req.id, null)}>
            Отмена
          </button>
          <button className="btn primary" onClick={() => submit()}>
            Войти
          </button>
        </>
      }
    >
      <form className="wb" onSubmit={submit}>
        <p className="wb-auth-text">
          Страница <b className="mono">{where}</b> просит логин и пароль{req.realm ? <> («{req.realm}»)</> : null}. Они уйдут только этой странице и не сохраняются.
        </p>
        <label className="fld">
          <span>Логин</span>
          <input data-autofocus value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
        <label className="fld">
          <span>Пароль</span>
          <div className="pw">
            <input type={shown ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" spellCheck={false} />
            <button type="button" className="icon-btn" style={{ width: 32, height: 32 }} title={shown ? 'Скрыть' : 'Показать'} onClick={() => setShown((v) => !v)}>
              <Icon name={shown ? 'eyeOff' : 'eye'} />
            </button>
          </div>
        </label>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}
