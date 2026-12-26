// Добавить свой прокси или изменить сохранённый: адрес, вид, логин и пароль, проверка
// с этого компьютера и какие сессии подключать через него.

import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import type { ProxyCheckResult, ProxyItem, ProxyKind } from '@shared/types'
import { managedProxyPasswordProblem, normalizeHost, normalizeName, normalizePort, normalizeProxyUser, proxyPasswordProblem } from '@shared/validate'
import { api, errorText } from '../../api'
import { closeDialog, openDialog, toast } from '../../store/actions'
import { isTerminal, useApp } from '../../store/app'
import { addCreatedProxy, generateProxyPassword, proxyUsers, saveProxy, setRoutes } from '../../store/proxies'
import { Icon } from '../Icon'
import { SessionPicker } from '../SessionPicker'
import { Modal } from './Modal'

/** Разбирает вставленный адрес: socks5://user:pass@host:port, http://host:port, host:port. */
function parseProxyUrl(raw: string): { kind?: ProxyKind; host: string; port?: string; username?: string; password?: string } | null {
  const m = raw.trim().match(/^(?:(socks5h?|socks|https?):\/\/)?(?:([^:@\s/]+)(?::([^@\s/]*))?@)?(\[[^\]\s]+\]|[^:@\s/]+)(?::(\d{1,5}))?\/?$/i)
  if (!m || (!m[1] && !m[2] && !m[5])) return null
  const scheme = m[1]?.toLowerCase()
  const decode = (v?: string) => {
    try {
      return v === undefined ? undefined : decodeURIComponent(v)
    } catch {
      return v
    }
  }
  return {
    kind: scheme ? (scheme.startsWith('socks') ? 'socks5' : 'http') : undefined,
    host: m[4].replace(/^\[|\]$/g, ''),
    port: m[5],
    username: decode(m[2]),
    password: decode(m[3])
  }
}

export function ProxyEditDialog({ editId, back }: { editId: string | null; back?: 'proxies' }) {
  const tree = useApp((s) => s.tree)
  const existing = useApp((s) => (editId ? (s.proxies.find((p) => p.id === editId) ?? null) : null))
  const managed = existing?.managed ?? null
  const initialUsers = useMemo(() => (existing ? proxyUsers(tree, existing.id).map((s) => s.id) : []), [tree, existing])

  const [name, setName] = useState(existing?.name ?? '')
  const [kind, setKind] = useState<ProxyKind>(existing?.kind ?? 'socks5')
  const [host, setHost] = useState(existing?.host ?? '')
  const [port, setPort] = useState(existing ? String(existing.port) : '')
  const [username, setUsername] = useState(existing?.username ?? '')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  // У сохранённого прокси пароль меняют явно: кнопкой «Заменить».
  const [replacePassword, setReplacePassword] = useState(!existing?.hasPassword)
  const [users, setUsers] = useState<Set<string>>(() => new Set(initialUsers))
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [check, setCheck] = useState<ProxyCheckResult | 'busy' | null>(null)

  const close = () => (back ? openDialog({ type: back }) : closeDialog())

  const h = normalizeHost(host)
  const p = normalizePort(port)
  const u = normalizeProxyUser(username)
  const keepPassword = !!existing?.hasPassword && !replacePassword && !!u
  const errors = {
    host: h ? null : host.trim() ? 'Некорректный адрес' : 'Укажите адрес прокси',
    port: p ? null : 'Порт — число от 1 до 65535',
    username: u === null ? 'Логин без пробелов и двоеточия' : null,
    password: u && !keepPassword ? proxyPasswordProblem(password) : null,
    name: name.trim() && !normalizeName(name) ? 'Название слишком длинное' : null
  }
  const bad = Object.values(errors).some(Boolean)
  const show = (k: keyof typeof errors) => (touched ? errors[k] : null)

  const onHostBlur = () => {
    const parsed = parseProxyUrl(host)
    if (!parsed || managed) return
    setHost(parsed.host)
    if (parsed.port) setPort(parsed.port)
    if (parsed.kind) setKind(parsed.kind)
    if (parsed.username !== undefined) setUsername(parsed.username)
    if (parsed.password !== undefined) {
      setPassword(parsed.password)
      setReplacePassword(true)
    }
  }

  const draft = () => ({
    id: existing?.id ?? null,
    kind,
    host: h ?? host,
    port: p ?? 0,
    // У прокси на сервере логин и пароль меняются на сервере (ManagedLogin) — здесь берём текущие.
    username: managed && existing ? existing.username : (u ?? ''),
    password: managed || keepPassword || !u ? null : password
  })

  const runCheck = async () => {
    setTouched(true)
    if (errors.host || errors.port || errors.username || errors.password) return
    setCheck('busy')
    try {
      setCheck(await api.proxies.check(draft(), null))
    } catch (err) {
      setCheck({ ok: false, text: errorText(err), ms: null })
    }
  }

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    setTouched(true)
    if (bad || !h || !p) return
    setBusy(true)
    setError(null)
    try {
      const saved = await saveProxy({ ...draft(), name: normalizeName(name) ?? `${h}:${p}` })
      const before = new Set(initialUsers)
      const added = [...users].filter((id) => !before.has(id))
      const removed = initialUsers.filter((id) => !users.has(id))
      if (added.length) await setRoutes(added, { type: 'proxy', proxyId: saved.id })
      if (removed.length) await setRoutes(removed, null)
      toast(existing ? 'Прокси сохранён' : `Прокси «${saved.name}» добавлен`, 'success')
      close()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={existing ? `Прокси «${existing.name}»` : 'Свой прокси'}
      subtitle={managed ? 'Создан Termion на сервере' : existing ? undefined : 'SOCKS5 или HTTP, с паролем или без'}
      icon="globe"
      width={560}
      onCancel={close}
      footer={
        <>
          <button className="btn left" onClick={() => void runCheck()} disabled={check === 'busy'}>
            <Icon name="refresh" className={check === 'busy' ? 'spin' : undefined} />
            Проверить
          </button>
          <button className="btn" onClick={close}>
            Отмена
          </button>
          <button className="btn primary" onClick={() => void submit()} disabled={busy}>
            Сохранить
          </button>
        </>
      }
    >
      <form className="form" onSubmit={(e) => void submit(e)}>
        <label className={`fld${show('name') ? ' invalid' : ''}`}>
          <span>Название</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={h && p ? `${h}:${p}` : 'например, Офисный прокси'} maxLength={120} data-autofocus={existing ? true : undefined} />
          {show('name') && <span className="err">{errors.name}</span>}
        </label>

        <div className="fld">
          <span className="fld-label">Вид</span>
          <div className="seg" role="radiogroup" aria-label="Вид прокси">
            {(['socks5', 'http'] as const).map((k) => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>
                {k === 'socks5' ? 'SOCKS5' : 'HTTP (CONNECT)'}
              </button>
            ))}
          </div>
          {managed && <span className="hint-text">Прокси Termion понимает оба вида на одном порту.</span>}
        </div>

        <div className="row2">
          <label className={`fld grow${show('host') ? ' invalid' : ''}`}>
            <span>Адрес</span>
            <input
              className="mono"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              onBlur={onHostBlur}
              placeholder="198.51.100.7 или socks5://логин:пароль@адрес:порт"
              spellCheck={false}
              data-autofocus={existing ? undefined : true}
            />
            {show('host') && <span className="err">{errors.host}</span>}
          </label>
          <label className={`fld w90${show('port') ? ' invalid' : ''}`}>
            <span>Порт</span>
            <input
              className="mono"
              value={port}
              onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, ''))}
              inputMode="numeric"
              maxLength={5}
              disabled={!!managed}
              title={managed ? 'Порт службы на сервере. Другой порт — новый прокси.' : undefined}
            />
          </label>
        </div>
        {show('port') && <span className="err" style={{ marginTop: -6, fontSize: 11.5, color: 'var(--err)' }}>{errors.port}</span>}

        {managed && existing ? (
          <ManagedLogin proxy={existing} />
        ) : (
          <div className="row2">
            <label className={`fld grow${show('username') ? ' invalid' : ''}`}>
              <span>Логин</span>
              <input className="mono" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="пусто — без пароля" spellCheck={false} autoComplete="off" />
              {show('username') && <span className="err">{errors.username}</span>}
            </label>
            {!!u && (
              <div className={`fld grow${show('password') ? ' invalid' : ''}`}>
                <span className="fld-label">Пароль</span>
                {keepPassword ? (
                  <div className="saved-secret">
                    <Icon name="check" />
                    <span>сохранён</span>
                    <button type="button" className="btn ghost sm" onClick={() => setReplacePassword(true)}>
                      Заменить
                    </button>
                  </div>
                ) : (
                  <div className="pw">
                    <input type={showPassword ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
                    <button type="button" className="icon-btn" style={{ width: 32, height: 32 }} title={showPassword ? 'Скрыть' : 'Показать'} onClick={() => setShowPassword((v) => !v)}>
                      <Icon name={showPassword ? 'eyeOff' : 'eye'} />
                    </button>
                  </div>
                )}
                {show('password') && <span className="err">{errors.password}</span>}
              </div>
            )}
          </div>
        )}

        {check && (
          <p className={`note${check === 'busy' ? '' : check.ok ? ' ok' : ' danger'}`}>
            <Icon name={check === 'busy' ? 'refresh' : check.ok ? 'check' : 'warn'} className={check === 'busy' ? 'spin' : undefined} />
            <span>{check === 'busy' ? 'Проверяем с этого компьютера…' : check.text}</span>
          </p>
        )}

        <div className="fld">
          <span className="fld-label">Подключать через этот прокси</span>
          <SessionPicker selected={users} onChange={setUsers} exclude={managed ? [managed.sessionId] : []} emptyText="Сессий пока нет." />
          <span className="hint-text">Termion соединится с сервером через прокси, а вход и ключ сервера проверит как обычно.</span>
        </div>

        {error && (
          <p className="note danger">
            <Icon name="warn" />
            <span>{error}</span>
          </p>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}

/**
 * Логин и пароль прокси Termion: заданы на сервере (там только их хеш). Смена — тоже на сервере:
 * Termion перезаписывает настройки службы и перезапускает её.
 */
function ManagedLogin({ proxy }: { proxy: ProxyItem }) {
  const through = useApp((s) => s.tabs.filter((t) => isTerminal(t) && t.state === 'connected' && t.via?.type === 'proxy' && t.via.proxyId === proxy.id).length)
  const [open, setOpen] = useState(false)
  const [username, setUsername] = useState(proxy.username || 'termion')
  const [password, setPassword] = useState(() => generateProxyPassword())
  const [showPassword, setShowPassword] = useState(false)
  const [sudo, setSudo] = useState<string | null>(null)
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const openRef = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  // Панель закрылась (сменили или отменили) — фокус обратно на кнопку, чтобы окно слушало Esc и Tab.
  useEffect(() => {
    if (!open && wasOpen.current) openRef.current?.focus()
    wasOpen.current = open
  }, [open])

  const u = normalizeProxyUser(username)
  const errors = {
    username: u ? null : 'Логин без пробелов и двоеточия',
    password: managedProxyPasswordProblem(password)
  }

  const submit = async () => {
    setTouched(true)
    if (busy || errors.username || errors.password || !u) return
    setBusy(true)
    setError(null)
    try {
      const res = await api.proxies.changeLogin({ id: proxy.id, username: u, password, ...(sudo !== null ? { sudoPassword: sudo } : {}) })
      if (res.problem === 'sudo-password' || res.problem === 'sudo-wrong') {
        setSudo('')
        setError(res.message)
        return
      }
      if (res.problem || !res.proxy) {
        setError(res.message ?? 'Не удалось сменить логин и пароль.')
        return
      }
      addCreatedProxy(res.proxy)
      toast('Логин и пароль прокси сменены на сервере', 'success')
      setOpen(false)
      setSudo(null)
      setTouched(false)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  // Enter в полях панели — сменить, а не сохранить всё окно.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    void submit()
  }

  if (!open) {
    return (
      <div className="note px-login">
        <Icon name="lock" />
        <span>
          Логин <code>{proxy.username}</code>, пароль задан на сервере (там хранится только хеш).
        </span>
        <button type="button" ref={openRef} className="btn sm" onClick={() => setOpen(true)}>
          Сменить логин и пароль…
        </button>
      </div>
    )
  }

  return (
    <div className="px-change" role="group" aria-label="Смена логина и пароля прокси">
      <div className="row2">
        <label className={`fld grow${touched && errors.username ? ' invalid' : ''}`}>
          <span>Новый логин</span>
          <input className="mono" value={username} onChange={(e) => setUsername(e.target.value)} onKeyDown={onKey} spellCheck={false} autoComplete="off" />
          {touched && errors.username && <span className="err">{errors.username}</span>}
        </label>
        <label className={`fld grow${touched && errors.password ? ' invalid' : ''}`}>
          <span>Новый пароль</span>
          <div className="pw">
            <input
              className="mono"
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={onKey}
              autoComplete="new-password"
              spellCheck={false}
            />
            <button type="button" className="icon-btn" style={{ width: 32, height: 32 }} title={showPassword ? 'Скрыть' : 'Показать'} onClick={() => setShowPassword((v) => !v)}>
              <Icon name={showPassword ? 'eyeOff' : 'eye'} />
            </button>
            <button type="button" className="icon-btn" style={{ width: 32, height: 32 }} title="Новый случайный пароль" onClick={() => setPassword(generateProxyPassword())}>
              <Icon name="refresh" />
            </button>
          </div>
          {touched && errors.password && <span className="err">{errors.password}</span>}
        </label>
      </div>
      {sudo !== null && (
        <label className="fld">
          <span>Пароль sudo на сервере</span>
          <input type="password" value={sudo} onChange={(e) => setSudo(e.target.value)} onKeyDown={onKey} autoFocus autoComplete="off" />
          <span className="hint-text">Нужен один раз, для перезапуска службы. Termion его не сохраняет.</span>
        </label>
      )}
      <p className={`note${through ? ' warn' : ''}`}>
        <Icon name={through ? 'warn' : 'info'} />
        <span>
          {through
            ? `Служба прокси на сервере перезапустится, и ${through === 1 ? 'открытая через него вкладка оборвётся' : `открытые через него вкладки (${through}) оборвутся`} — переподключите их (Ctrl+Shift+R).`
            : 'Служба прокси на сервере перезапустится на секунду; подключения через него в этот момент оборвутся.'}{' '}
          Новый пароль Termion сохранит сам — менять его в сессиях не нужно.
        </span>
      </p>
      {error && (
        <p className="note danger" style={{ whiteSpace: 'pre-line' }}>
          <Icon name="warn" />
          <span>{error}</span>
        </p>
      )}
      <div className="px-change-actions">
        <button type="button" className="btn" disabled={busy} onClick={() => setOpen(false)}>
          Отмена
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}>
          <Icon name={busy ? 'refresh' : 'check'} className={busy ? 'spin' : undefined} />
          {busy ? 'Меняю на сервере…' : 'Сменить на сервере'}
        </button>
      </div>
    </div>
  )
}
