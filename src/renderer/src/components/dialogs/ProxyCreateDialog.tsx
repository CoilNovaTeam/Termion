// Создать прокси Termion на сервере: выбрать сервер, порт, логин и пароль (подставлены
// случайные) → Termion входит на сервер, ставит службу и проверяет прокси с этого компьютера.
// В конце — адреса для копирования и какие сессии подключать через новый прокси.

import { useEffect, useMemo, useRef, useState } from 'react'
import { findSession, newId, walk } from '@shared/tree'
import type { ProxyCreateResult, ProxyItem, ProxyStepId, SessionNode } from '@shared/types'
import { normalizeName, normalizePort, normalizeProxyUser, managedProxyPasswordProblem } from '@shared/validate'
import { api, errorText } from '../../api'
import { closeDialog, copyText, openDialog, toast } from '../../store/actions'
import { getState, useApp } from '../../store/app'
import { addCreatedProxy, generateProxyPassword, proxyAddress, proxyUrl, proxyUrlMasked, randomProxyPort, setRoutes } from '../../store/proxies'
import { Icon, type IconName } from '../Icon'
import { SessionPicker } from '../SessionPicker'
import { Modal } from './Modal'

const STEPS: { id: ProxyStepId; label: string }[] = [
  { id: 'connect', label: 'Подключение к серверу' },
  { id: 'check', label: 'Проверка сервера: права администратора, Python 3, systemd' },
  { id: 'install', label: 'Установка прокси' },
  { id: 'start', label: 'Запуск службы' },
  { id: 'verify', label: 'Проверка с этого компьютера' }
]

type StepState = 'wait' | 'active' | 'done' | 'error' | 'warn'
type Steps = Record<ProxyStepId, { state: StepState; text?: string }>

const freshSteps = (): Steps => ({
  connect: { state: 'wait' },
  check: { state: 'wait' },
  install: { state: 'wait' },
  start: { state: 'wait' },
  verify: { state: 'wait' }
})

const STEP_ICON: Record<StepState, IconName | null> = { wait: null, active: 'refresh', done: 'check', error: 'x', warn: 'warn' }

/** Сессии по порядку дерева с путём папок — для выбора сервера. */
function serverOptions(tree: ReturnType<typeof getState>['tree']): { session: SessionNode; label: string }[] {
  const out: { session: SessionNode; label: string }[] = []
  const stack: string[] = []
  walk(tree, (node, depth) => {
    stack.length = depth
    if (node.type === 'folder') stack[depth] = node.name
    else out.push({ session: node, label: [...stack.filter(Boolean), node.name].join(' / ') })
  })
  return out
}

/** Строка «что — значение — копировать»; shown — как показать значение (например, со скрытым паролем). */
function CopyRow({ label, value, shown = value, copied, eye }: { label: string; value: string; shown?: string; copied: string; eye?: { on: boolean; toggle: () => void } }) {
  return (
    <div className="pc-copy">
      <span className="pc-copy-label">{label}</span>
      <span className="pc-copy-value mono" title={shown}>
        {shown}
      </span>
      {eye && (
        <button className="icon-btn" title={eye.on ? 'Скрыть пароль' : 'Показать пароль'} aria-label={eye.on ? 'Скрыть пароль' : 'Показать пароль'} onClick={eye.toggle}>
          <Icon name={eye.on ? 'eyeOff' : 'eye'} />
        </button>
      )}
      <button className="icon-btn" title={`Копировать: ${label}`} aria-label={`Копировать: ${label}`} onClick={() => copyText(value, copied)}>
        <Icon name="copy" />
      </button>
    </div>
  )
}

export function ProxyCreateDialog({ sessionId, back }: { sessionId: string | null; back?: 'proxies' }) {
  const tree = useApp((s) => s.tree)
  const options = useMemo(() => serverOptions(tree), [tree])
  // Сервер по умолчанию: переданный, иначе выделенная сессия, иначе первая.
  const [serverId, setServerId] = useState(() => {
    if (sessionId && findSession(tree, sessionId)) return sessionId
    const selected = getState().selectedId
    if (selected && findSession(tree, selected)) return selected
    return options[0]?.session.id ?? ''
  })
  const server = findSession(tree, serverId)
  const [name, setName] = useState('')
  const [port, setPort] = useState(() => String(randomProxyPort(new Set(getState().proxies.map((p) => p.port)))))
  const [username, setUsername] = useState('termion')
  const [password, setPassword] = useState(() => generateProxyPassword())
  const [showPassword, setShowPassword] = useState(false)
  const [touched, setTouched] = useState(false)

  const [stage, setStage] = useState<'form' | 'run' | 'done'>('form')
  const [steps, setSteps] = useState<Steps>(freshSteps)
  const [result, setResult] = useState<ProxyCreateResult | null>(null)
  const [created, setCreated] = useState<ProxyItem | null>(null)
  const [sudo, setSudo] = useState('')
  const [users, setUsers] = useState<Set<string>>(() => new Set())
  const [showSecret, setShowSecret] = useState(false)
  const jobRef = useRef<string | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    const off = api.proxies.onProgress((p) => {
      if (p.jobId !== jobRef.current) return
      setSteps((s) => ({ ...s, [p.step]: { state: p.state, text: p.text ?? s[p.step].text } }))
    })
    return () => {
      mounted.current = false
      off()
    }
  }, [])

  const defaultName = server ? `${server.name} — прокси` : 'Прокси'
  const p = normalizePort(port)
  const u = normalizeProxyUser(username)
  const errors = {
    server: server ? null : 'Выберите сервер',
    port: p && p >= 1024 ? null : 'Порт — число от 1024 до 65535',
    username: u ? null : 'Логин без пробелов и двоеточия',
    password: managedProxyPasswordProblem(password),
    name: name.trim() && !normalizeName(name) ? 'Название слишком длинное' : null
  }
  const bad = Object.values(errors).some(Boolean)
  const show = (k: keyof typeof errors) => (touched ? errors[k] : null)
  const running = stage === 'run' && !result

  const close = () => {
    // Пока идёт вход на сервер, задачу можно отменить. Установку не прерываем: она сама доведёт дело
    // до конца или уберёт за собой, а созданный прокси появится в списке.
    if (running && jobRef.current) {
      const connecting = steps.connect.state === 'active' || steps.connect.state === 'wait'
      if (connecting) api.proxies.cancel(jobRef.current)
      else toast('Установка продолжается — прокси появится в списке, когда будет готов.', 'info', 5000)
    }
    if (back) openDialog({ type: back })
    else closeDialog()
  }

  const run = async (sudoPassword?: string, portOverride?: number) => {
    setTouched(true)
    const usePort = portOverride ?? p
    if (bad || !server || !usePort || !u) return
    const jobId = newId()
    jobRef.current = jobId
    setStage('run')
    setSteps(freshSteps())
    setResult(null)
    const proxyName = normalizeName(name) ?? defaultName
    let res: ProxyCreateResult
    try {
      res = await api.proxies.create({ jobId, sessionId: server.id, name: proxyName, port: usePort, username: u, password, ...(sudoPassword ? { sudoPassword } : {}) })
    } catch (err) {
      res = { proxy: null, problem: 'failed', message: errorText(err), log: '' }
    }
    if (res.proxy) {
      addCreatedProxy(res.proxy)
      if (!mounted.current) toast(`Прокси «${res.proxy.name}» создан`, 'success')
    }
    if (!mounted.current || jobRef.current !== jobId) return
    setResult(res)
    if (res.proxy) {
      setCreated(res.proxy)
      setStage('done')
    }
  }

  const otherPort = () => {
    const next = randomProxyPort(new Set([...getState().proxies.map((x) => x.port), p ?? 0]))
    setPort(String(next))
    void run(undefined, next)
  }

  const leave = () => (back ? openDialog({ type: back }) : closeDialog())

  const finish = async () => {
    if (created && users.size) {
      try {
        await setRoutes([...users], { type: 'proxy', proxyId: created.id })
        toast(`Через прокси «${created.name}»: ${users.size} ${users.size === 1 ? 'сессия' : users.size < 5 ? 'сессии' : 'сессий'}`, 'success')
      } catch (err) {
        toast(errorText(err), 'error', 6000)
        return
      }
    }
    leave()
  }

  // ---------- нет сессий ----------
  if (!options.length) {
    return (
      <Modal title="Прокси на сервере" icon="globe" onCancel={close} footer={<button className="btn primary" onClick={close}>Понятно</button>}>
        <p className="mtext">Сначала добавьте сессию сервера, к которому Termion подключается: на нём и будет работать прокси.</p>
      </Modal>
    )
  }

  // ---------- готово ----------
  if (stage === 'done' && created) {
    return (
      <Modal
        title="Прокси работает"
        subtitle={`«${created.name}» на сервере «${server?.name ?? ''}»`}
        icon="check"
        tone="success"
        width={600}
        onCancel={leave}
        footer={
          <button className="btn primary" data-autofocus onClick={() => void finish()}>
            {users.size ? 'Готово — подключать через прокси' : 'Готово'}
          </button>
        }
      >
        <div className="pc">
          {result?.message && (
            <p className="note warn">
              <Icon name="warn" />
              <span>{result.message}</span>
            </p>
          )}
          <div className="pc-copies">
            {(['socks5', 'http'] as const).map((scheme) => (
              <CopyRow
                key={scheme}
                label={scheme === 'socks5' ? 'SOCKS5' : 'HTTP'}
                value={proxyUrl(created, scheme, password)}
                shown={showSecret ? proxyUrl(created, scheme, password) : proxyUrlMasked(created, scheme)}
                copied={`Ссылка ${scheme === 'socks5' ? 'SOCKS5' : 'HTTP'} с логином и паролем скопирована`}
              />
            ))}
            <CopyRow label="Адрес" value={proxyAddress(created)} copied="Адрес и порт скопированы" />
            <CopyRow label="Логин" value={created.username} copied="Логин скопирован" />
            <CopyRow
              label="Пароль"
              value={password}
              shown={showSecret ? password : '•'.repeat(Math.min(password.length, 20))}
              copied="Пароль скопирован"
              eye={{ on: showSecret, toggle: () => setShowSecret((v) => !v) }}
            />
          </div>
          <span className="pc-hint">
            <Icon name="lock" size={13} />
            Ссылки SOCKS5 и HTTP копируются целиком, с логином и паролем, — их можно сразу вставить в программу или браузер. Пароль сохранён в защищённом
            хранилище Windows, скопировать его можно и позже, в окне «Прокси».
          </span>
          <div className="fld">
            <span className="fld-label">Подключать через этот прокси</span>
            <SessionPicker selected={users} onChange={setUsers} exclude={[created.managed?.sessionId ?? '']} emptyText="Других сессий пока нет — их можно будет выбрать позже в окне «Прокси»." />
          </div>
        </div>
      </Modal>
    )
  }

  // ---------- ход установки ----------
  if (stage === 'run') {
    const problem = result?.problem ?? null
    const needSudo = problem === 'sudo-password' || problem === 'sudo-wrong'
    return (
      <Modal
        title={running ? 'Создаём прокси…' : 'Прокси не создан'}
        subtitle={server ? `${server.username}@${server.host} · порт ${p}` : undefined}
        icon="globe"
        tone={problem ? 'warning' : 'default'}
        width={600}
        closeOnBackdrop={false}
        onCancel={close}
        footer={
          running ? (
            <button className="btn" onClick={close}>
              {steps.connect.state === 'active' || steps.connect.state === 'wait' ? 'Отменить' : 'Скрыть'}
            </button>
          ) : (
            <>
              <button className="btn left" onClick={() => setStage('form')}>
                Назад
              </button>
              <button className="btn" onClick={close}>
                Закрыть
              </button>
              {needSudo ? (
                <button className="btn primary" disabled={!sudo} onClick={() => void run(sudo)}>
                  Продолжить
                </button>
              ) : problem === 'port-busy' ? (
                <button className="btn primary" onClick={otherPort}>
                  <Icon name="refresh" />
                  Другой порт
                </button>
              ) : (
                <button className="btn primary" onClick={() => void run(sudo || undefined)}>
                  <Icon name="refresh" />
                  Повторить
                </button>
              )}
            </>
          )
        }
      >
        <div className="pc">
          <ol className="pc-steps">
            {STEPS.map((s) => {
              const st = steps[s.id]
              const icon = STEP_ICON[st.state]
              return (
                <li key={s.id} className={`pc-step is-${st.state}`}>
                  <span className="pc-step-ic">{icon ? <Icon name={icon} size={13} className={st.state === 'active' ? 'spin' : undefined} /> : <i />}</span>
                  <span className="pc-step-main">
                    <b>{s.label}</b>
                    {st.text && <span>{st.text}</span>}
                  </span>
                </li>
              )
            })}
          </ol>
          {result && problem && (
            <div className="pc-problem">
              <p className={`note ${needSudo ? '' : 'danger'}`}>
                <Icon name={needSudo ? 'lock' : 'warn'} />
                <span>{result.message}</span>
              </p>
              {needSudo && (
                <label className="fld">
                  <span>Пароль sudo</span>
                  <input
                    type="password"
                    autoFocus
                    value={sudo}
                    onChange={(e) => setSudo(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && sudo && void run(sudo)}
                    autoComplete="off"
                  />
                  <span className="hint-text">Termion не сохраняет пароль sudo: он нужен только для этой установки.</span>
                </label>
              )}
              {result.log && (
                <details className="pc-log">
                  <summary>Подробности с сервера</summary>
                  <pre className="mono">{result.log}</pre>
                </details>
              )}
            </div>
          )}
        </div>
      </Modal>
    )
  }

  // ---------- форма ----------
  return (
    <Modal
      title="Прокси на сервере"
      subtitle="Termion поставит свой прокси на сервер и проверит его"
      icon="globe"
      width={600}
      onCancel={close}
      footer={
        <>
          <button className="btn" onClick={close}>
            Отмена
          </button>
          <button className="btn primary" onClick={() => void run(sudo || undefined)}>
            <Icon name="bolt" />
            Создать прокси
          </button>
        </>
      }
    >
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault()
          void run(sudo || undefined)
        }}
      >
        <label className={`fld${show('server') ? ' invalid' : ''}`}>
          <span>Сервер, на котором будет работать прокси</span>
          <select data-autofocus value={serverId} onChange={(e) => setServerId(e.target.value)}>
            {options.map(({ session, label }) => (
              <option key={session.id} value={session.id}>
                {label} — {session.username}@{session.host}
              </option>
            ))}
          </select>
          <span className="hint-text">Тот, к которому Termion подключается. Через него пойдут подключения к закрытым серверам.</span>
        </label>

        <div className="row2">
          <label className={`fld grow${show('name') ? ' invalid' : ''}`}>
            <span>Название</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} maxLength={120} />
            {show('name') && <span className="err">{errors.name}</span>}
          </label>
          <label className={`fld w150${show('port') ? ' invalid' : ''}`}>
            <span>Порт</span>
            <div className="pw">
              <input className="mono" value={port} onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, ''))} inputMode="numeric" maxLength={5} />
              <button type="button" className="icon-btn" style={{ width: 32, height: 32 }} title="Другой случайный порт" onClick={() => setPort(String(randomProxyPort(new Set(getState().proxies.map((x) => x.port)))))}>
                <Icon name="refresh" />
              </button>
            </div>
            {show('port') && <span className="err">{errors.port}</span>}
          </label>
        </div>

        <div className="row2">
          <label className={`fld grow${show('username') ? ' invalid' : ''}`}>
            <span>Логин</span>
            <input className="mono" value={username} onChange={(e) => setUsername(e.target.value)} spellCheck={false} autoComplete="off" />
            {show('username') && <span className="err">{errors.username}</span>}
          </label>
          <label className={`fld grow${show('password') ? ' invalid' : ''}`}>
            <span>Пароль</span>
            <div className="pw">
              <input className="mono" type={showPassword ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" spellCheck={false} />
              <button type="button" className="icon-btn" style={{ width: 32, height: 32 }} title={showPassword ? 'Скрыть' : 'Показать'} onClick={() => setShowPassword((v) => !v)}>
                <Icon name={showPassword ? 'eyeOff' : 'eye'} />
              </button>
              <button type="button" className="icon-btn" style={{ width: 32, height: 32 }} title="Новый случайный пароль" onClick={() => setPassword(generateProxyPassword())}>
                <Icon name="refresh" />
              </button>
            </div>
            {show('password') && <span className="err">{errors.password}</span>}
          </label>
        </div>

        <div className="pc-what">
          <b>Что сделает Termion</b>
          <ul>
            <li>
              Войдёт на «{server?.name ?? '…'}» и поставит небольшой прокси на Python 3 — службу <code>termion-proxy-{p ?? '…'}</code>, которая
              запускается и после перезагрузки.
            </li>
            <li>SOCKS5 и HTTP на одном порту, только по логину и паролю. На сервере хранится лишь хеш пароля.</li>
            <li>Нужны права администратора: вход под root или sudo. Другие программы и настройки сервера не меняются.</li>
            <li>Если на сервере включён брандмауэр (ufw или firewalld), Termion откроет в нём этот порт, а при удалении закроет.</li>
          </ul>
        </div>
        <p className="note">
          <Icon name="info" />
          <span>
            У многих хостингов есть и свой брандмауэр в панели управления. Если проверка с компьютера не пройдёт — откройте там порт {p ?? '…'}/TCP.
          </span>
        </p>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}
