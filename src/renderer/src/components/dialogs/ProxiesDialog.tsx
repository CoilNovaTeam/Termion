// Окно «Прокси»: список прокси (созданных Termion на серверах и своих), проверка с этого
// компьютера, адреса для браузера и программ, изменение и удаление — с сервера или только из списка.

import { useState, type MouseEvent } from 'react'
import { findSession } from '@shared/tree'
import { formatMs } from '@shared/route'
import type { ProxyCheckResult, ProxyItem, SessionNode } from '@shared/types'
import { api, errorText } from '../../api'
import { plural } from '../../format'
import { closeDialog, copyText, openDialog, showMenu, toast } from '../../store/actions'
import { useApp } from '../../store/app'
import { forgetProxy, proxyAddress, proxySchemes, proxyUrl, proxyUrlMasked, proxyUsers, removeProxy } from '../../store/proxies'
import { Icon } from '../Icon'
import { Modal } from './Modal'

type Check = { state: 'busy' } | ({ state: 'done' } & ProxyCheckResult)

const KIND_LABEL = { socks5: 'SOCKS5', http: 'HTTP' } as const

function names(list: SessionNode[], max = 3): string {
  const shown = list.slice(0, max).map((s) => `«${s.name}»`)
  return list.length > max ? `${shown.join(', ')} и ещё ${list.length - max}` : shown.join(', ')
}

/** Подтверждение удаления прямо в карточке: с сервера или только из списка, пароль sudo при необходимости. */
function RemovePanel({ proxy, server, users, onDone, onCancel }: { proxy: ProxyItem; server: SessionNode | null; users: SessionNode[]; onDone: () => void; onCancel: () => void }) {
  const [busy, setBusy] = useState<'server' | 'list' | null>(null)
  const [needSudo, setNeedSudo] = useState<string | null>(null)
  const [sudo, setSudo] = useState('')
  const [error, setError] = useState<string | null>(null)
  const managed = proxy.managed

  const fromServer = async () => {
    setBusy('server')
    setError(null)
    try {
      const res = await api.proxies.uninstall(proxy.id, needSudo ? sudo : undefined)
      if (res.problem === 'sudo-password' || res.problem === 'sudo-wrong') {
        setNeedSudo(res.message)
        setBusy(null)
        return
      }
      if (res.problem) {
        setError(res.message)
        setBusy(null)
        return
      }
      await forgetProxy(proxy.id)
      toast(`Прокси «${proxy.name}» удалён с сервера`, 'success')
      onDone()
    } catch (err) {
      setError(errorText(err))
      setBusy(null)
    }
  }

  const fromList = async () => {
    setBusy('list')
    try {
      await removeProxy(proxy.id)
      toast(managed ? `Прокси «${proxy.name}» убран из списка (на сервере он остался)` : `Прокси «${proxy.name}» удалён`, 'success')
      onDone()
    } catch (err) {
      setError(errorText(err))
      setBusy(null)
    }
  }

  return (
    <div className="px-remove">
      <b>{managed ? 'Удалить прокси?' : 'Убрать прокси из списка?'}</b>
      {managed && server && (
        <span>
          На сервере «{server.name}» он работает как служба <code>{managed.unit}</code>. «Удалить с сервера» остановит её и уберёт только её файлы
          {managed.firewall ? ' и правило брандмауэра, которое добавил Termion' : ''}.
        </span>
      )}
      {managed && !server && <span>Сессии сервера, на котором стоит прокси, больше нет — его можно только убрать из списка.</span>}
      {users.length > 0 && (
        <span className="px-remove-users">
          <Icon name="warn" size={14} />
          {users.length === 1 ? 'Сессия' : 'Сессии'} {names(users)} {users.length === 1 ? 'станет' : 'станут'} подключаться напрямую.
        </span>
      )}
      {needSudo && (
        <label className="fld">
          <span>{needSudo}</span>
          <input type="password" autoFocus value={sudo} onChange={(e) => setSudo(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && sudo && void fromServer()} autoComplete="off" />
        </label>
      )}
      {error && <span className="px-remove-err">{error}</span>}
      <div className="px-remove-actions">
        <button className="btn sm" onClick={onCancel} disabled={!!busy}>
          Отмена
        </button>
        {managed && (
          <button className={`btn sm${server ? '' : ' danger'}`} onClick={() => void fromList()} disabled={!!busy}>
            {busy === 'list' ? 'Убираем…' : 'Только из списка'}
          </button>
        )}
        {managed && server ? (
          <button className="btn sm danger" onClick={() => void fromServer()} disabled={!!busy || (!!needSudo && !sudo)}>
            {busy === 'server' ? (
              <>
                <Icon name="refresh" className="spin" />
                Удаляем с сервера…
              </>
            ) : (
              <>
                <Icon name="trash" />
                Удалить с сервера
              </>
            )}
          </button>
        ) : (
          !managed && (
            <button className="btn sm danger" onClick={() => void fromList()} disabled={!!busy}>
              <Icon name="trash" />
              Убрать
            </button>
          )
        )}
      </div>
    </div>
  )
}

function ProxyCard({ proxy, check, onCheck }: { proxy: ProxyItem; check: Check | undefined; onCheck: () => void }) {
  const tree = useApp((s) => s.tree)
  const [removing, setRemoving] = useState(false)
  const server = proxy.managed ? findSession(tree, proxy.managed.sessionId) : null
  const users = proxyUsers(tree, proxy.id)

  const copyMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const reveal = async (): Promise<string | null> => {
      try {
        const pw = await api.proxies.reveal(proxy.id)
        if (!pw) toast('Пароль этого прокси не сохранён', 'error')
        return pw
      } catch (err) {
        toast(errorText(err), 'error')
        return null
      }
    }
    const schemes = proxySchemes(proxy)
    const withLogin = !!proxy.username && proxy.hasPassword
    showMenu(r.left, r.bottom + 4, [
      // Ссылка целиком — то, что нужно чаще всего: вставил в программу или браузер, и всё.
      ...(withLogin
        ? [
            ...schemes.map((scheme) => ({
              label: proxyUrlMasked(proxy, scheme),
              hint: 'целиком',
              icon: 'key' as const,
              onSelect: () =>
                void reveal().then((pw) => pw && copyText(proxyUrl(proxy, scheme, pw), `Ссылка ${KIND_LABEL[scheme]} с логином и паролем скопирована`))
            })),
            'separator' as const
          ]
        : []),
      ...schemes.map((scheme) => ({
        label: proxyUrl(proxy, scheme),
        hint: withLogin ? 'без пароля' : undefined,
        icon: 'copy' as const,
        onSelect: () => copyText(proxyUrl(proxy, scheme), `Адрес ${KIND_LABEL[scheme]} скопирован`)
      })),
      { label: `Адрес и порт: ${proxyAddress(proxy)}`, icon: 'globe' as const, onSelect: () => copyText(proxyAddress(proxy), 'Адрес и порт скопированы') },
      ...(proxy.username
        ? [
            'separator' as const,
            { label: `Логин: ${proxy.username}`, icon: 'agent' as const, onSelect: () => copyText(proxy.username, 'Логин скопирован') },
            ...(proxy.hasPassword
              ? [{ label: 'Пароль', icon: 'lock' as const, onSelect: () => void reveal().then((pw) => pw && copyText(pw, 'Пароль скопирован')) }]
              : [])
          ]
        : [])
    ])
  }

  const status =
    check?.state === 'busy' ? (
      <span className="px-status busy">
        <Icon name="refresh" size={13} className="spin" />
        проверяем…
      </span>
    ) : check?.state === 'done' ? (
      <span className={`px-status ${check.ok ? 'ok' : 'bad'}`} title={check.text}>
        <i />
        {check.ok ? check.ms === null ? 'работает' : `работает · ${formatMs(check.ms)}` : check.text}
      </span>
    ) : (
      <span className="px-status">не проверен</span>
    )

  return (
    <div className={`px-card${removing ? ' removing' : ''}`}>
      <div className="px-top">
        <span className={`px-ic${proxy.managed ? ' managed' : ''}`}>
          <Icon name="globe" />
        </span>
        <div className="px-main">
          <div className="px-title">
            <b>{proxy.name}</b>
            {proxy.managed ? <span className="px-tag">Termion · SOCKS5 и HTTP</span> : <span className="px-tag plain">{KIND_LABEL[proxy.kind]}</span>}
          </div>
          <span className="px-addr mono">
            {proxyAddress(proxy)}
            {proxy.username ? ` · логин ${proxy.username}` : ' · без пароля'}
          </span>
          <span className="px-sub">
            {status}
            <span className="px-dot">·</span>
            {proxy.managed ? (server ? `на сервере «${server.name}»` : 'сервер удалён из сессий') : 'добавлен вручную'}
            <span className="px-dot">·</span>
            {users.length ? `${users.length} ${plural(users.length, 'сессия', 'сессии', 'сессий')} через него` : 'сессии не используют'}
          </span>
        </div>
        <div className="px-actions">
          <button className="icon-btn" title="Проверить с этого компьютера" onClick={onCheck} disabled={check?.state === 'busy'}>
            <Icon name="refresh" />
          </button>
          <button className="icon-btn" title="Копировать адрес" onClick={copyMenu}>
            <Icon name="copy" />
          </button>
          <button className="icon-btn" title="Изменить" onClick={() => openDialog({ type: 'proxy-edit', editId: proxy.id, back: 'proxies' })}>
            <Icon name="edit" />
          </button>
          <button className="icon-btn" title={proxy.managed ? 'Удалить…' : 'Убрать из списка…'} onClick={() => setRemoving(true)}>
            <Icon name="trash" />
          </button>
        </div>
      </div>
      {removing && <RemovePanel proxy={proxy} server={server} users={users} onDone={() => setRemoving(false)} onCancel={() => setRemoving(false)} />}
    </div>
  )
}

export function ProxiesDialog() {
  const proxies = useApp((s) => s.proxies)
  const [checks, setChecks] = useState<Record<string, Check>>({})

  const check = async (p: ProxyItem) => {
    setChecks((c) => ({ ...c, [p.id]: { state: 'busy' } }))
    let result: ProxyCheckResult
    try {
      result = await api.proxies.check({ id: p.id, kind: p.kind, host: p.host, port: p.port, username: p.username, password: null })
    } catch (err) {
      result = { ok: false, text: errorText(err), ms: null }
    }
    setChecks((c) => ({ ...c, [p.id]: { state: 'done', ...result } }))
  }

  return (
    <Modal
      title="Прокси"
      subtitle="Для серверов, к которым не подключиться напрямую"
      icon="globe"
      width={680}
      onCancel={closeDialog}
      footer={
        <>
          {proxies.length > 1 && (
            <button className="btn left" onClick={() => proxies.forEach((p) => void check(p))}>
              <Icon name="refresh" />
              Проверить все
            </button>
          )}
          <button className="btn primary" onClick={closeDialog} data-autofocus>
            Готово
          </button>
        </>
      }
    >
      <div className="px">
        {proxies.length ? (
          <>
            <div className="px-list">
              {proxies.map((p) => (
                <ProxyCard key={p.id} proxy={p} check={checks[p.id]} onCheck={() => void check(p)} />
              ))}
            </div>
            <div className="px-add">
              <button className="btn" onClick={() => openDialog({ type: 'proxy-create', sessionId: null, back: 'proxies' })}>
                <Icon name="server" />
                Создать на сервере…
              </button>
              <button className="btn ghost" onClick={() => openDialog({ type: 'proxy-edit', editId: null, back: 'proxies' })}>
                <Icon name="plus" />
                Добавить свой
              </button>
            </div>
          </>
        ) : (
          <div className="px-empty">
            <div className="px-empty-art" aria-hidden="true">
              <span>
                <Icon name="term" />
              </span>
              <i />
              <span className="mid">
                <Icon name="globe" />
              </span>
              <i />
              <span>
                <Icon name="server" />
              </span>
            </div>
            <b>Прокси пока нет</b>
            <span>
              Если сервер не отвечает напрямую, Termion может пойти к нему через другой сервер. Поставьте прокси на сервер, который доступен, и
              подключайте закрытые серверы через него. Прокси пригодится и браузеру.
            </span>
            <div className="px-empty-actions">
              <button className="btn primary" onClick={() => openDialog({ type: 'proxy-create', sessionId: null, back: 'proxies' })}>
                <Icon name="server" />
                Создать на сервере…
              </button>
              <button className="btn" onClick={() => openDialog({ type: 'proxy-edit', editId: null, back: 'proxies' })}>
                <Icon name="plus" />
                Добавить свой
              </button>
            </div>
            <span className="px-empty-hint">
              <Icon name="info" size={14} />
              Если на промежуточный сервер можно войти по SSH, прокси не обязателен: в настройках сессии выберите «Подключение → Через сервер».
            </span>
          </div>
        )}
      </div>
    </Modal>
  )
}
