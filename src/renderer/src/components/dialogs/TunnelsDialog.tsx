// Окно туннелей сессии: список с включением одной кнопкой, добавление и изменение.

import { useState, type FormEvent } from 'react'
import { findSession } from '@shared/tree'
import type { Tunnel, TunnelKind } from '@shared/types'
import { checkTunnel, normalizeHost, normalizePort } from '@shared/validate'
import { errorText } from '../../api'
import { plural } from '../../format'
import { closeDialog, toast } from '../../store/actions'
import { useApp } from '../../store/app'
import { newTunnel, saveTunnels, startTunnel, stopTunnel, tunnelRoute, tunnelTab } from '../../store/tunnels'
import { Icon, type IconName } from '../Icon'
import { Modal } from './Modal'

const KINDS: { id: TunnelKind; label: string; icon: IconName }[] = [
  { id: 'local', label: 'Порт компьютера → через сервер', icon: 'tunnel' },
  { id: 'remote', label: 'Порт сервера → на компьютер', icon: 'tunnelBack' },
  { id: 'socks', label: 'SOCKS-прокси', icon: 'globe' }
]

function kindHelp(t: { kind: TunnelKind; listenPort: string; host: string; port: string }): string {
  const lp = t.listenPort || '…'
  const target = `${t.host || '…'}:${t.port || '…'}`
  if (t.kind === 'local')
    return `На этом компьютере откроется порт ${lp}. Подключения к localhost:${lp} пойдут через сервер к ${target} — например, к базе данных, закрытой от интернета.`
  if (t.kind === 'remote')
    return `На сервере откроется порт ${lp} (только для самого сервера). Подключения к нему пойдут к ${target} на этом компьютере — например, показать серверу локальную разработку.`
  return `На этом компьютере откроется прокси SOCKS5 localhost:${lp}. Браузер или программа с этим прокси выходят в сеть через сервер.`
}

interface Draft {
  id: string
  kind: TunnelKind
  name: string
  listenPort: string
  host: string
  port: string
  auto: boolean
}

const toDraft = (t: Tunnel): Draft => ({
  id: t.id,
  kind: t.kind,
  name: t.name,
  listenPort: t.listenPort ? String(t.listenPort) : '',
  host: t.host || 'localhost',
  port: t.port ? String(t.port) : '',
  auto: t.auto
})

function TunnelForm({ draft, others, onSave, onCancel }: { draft: Draft; others: Tunnel[]; onSave: (t: Tunnel) => Promise<void>; onCancel: () => void }) {
  const [d, setD] = useState(draft)
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }))

  const listen = normalizePort(d.listenPort)
  const clash = listen && others.some((o) => o.id !== d.id && o.listenPort === listen && (o.kind === 'remote') === (d.kind === 'remote'))
  const errors = {
    listenPort: !listen ? 'Порт — число от 1 до 65535' : clash ? 'Этот порт уже у другого туннеля' : null,
    host: d.kind !== 'socks' && !normalizeHost(d.host) ? 'Укажите адрес' : null,
    port: d.kind !== 'socks' && !normalizePort(d.port) ? 'Порт — число от 1 до 65535' : null
  }
  const bad = Object.values(errors).some(Boolean)
  const show = (k: keyof typeof errors) => (touched ? errors[k] : null)

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    setTouched(true)
    if (bad) return
    const t = checkTunnel({ ...d, listenPort: listen, port: d.kind === 'socks' ? 0 : normalizePort(d.port), name: d.name })
    if (typeof t === 'string') {
      toast(t, 'error')
      return
    }
    setBusy(true)
    try {
      await onSave(t)
    } catch (err) {
      toast(errorText(err), 'error', 6000)
      setBusy(false)
    }
  }

  return (
    <form className="tn-form" onSubmit={(e) => void submit(e)}>
      <div className="seg tn-kinds" role="radiogroup" aria-label="Вид туннеля">
        {KINDS.map((k) => (
          <button key={k.id} type="button" role="radio" aria-checked={d.kind === k.id} className={d.kind === k.id ? 'on' : ''} onClick={() => set('kind', k.id)}>
            <Icon name={k.icon} />
            {k.label}
          </button>
        ))}
      </div>
      <div className="row2">
        <label className={`fld w150${show('listenPort') ? ' invalid' : ''}`}>
          <span>{d.kind === 'remote' ? 'Порт на сервере' : 'Порт на компьютере'}</span>
          <input data-autofocus inputMode="numeric" value={d.listenPort} onChange={(e) => set('listenPort', e.target.value)} placeholder="5432" />
          {show('listenPort') && <span className="err">{errors.listenPort}</span>}
        </label>
        {d.kind !== 'socks' && (
          <>
            <label className={`fld grow${show('host') ? ' invalid' : ''}`}>
              <span>{d.kind === 'local' ? 'Куда: адрес, видный с сервера' : 'Куда: адрес на этом компьютере'}</span>
              <input className="mono" value={d.host} onChange={(e) => set('host', e.target.value)} placeholder="localhost" spellCheck={false} />
              {show('host') && <span className="err">{errors.host}</span>}
            </label>
            <label className={`fld w90${show('port') ? ' invalid' : ''}`}>
              <span>Порт</span>
              <input inputMode="numeric" value={d.port} onChange={(e) => set('port', e.target.value)} placeholder="5432" />
              {show('port') && <span className="err">{errors.port}</span>}
            </label>
          </>
        )}
      </div>
      <label className="fld">
        <span>Подпись — необязательно</span>
        <input value={d.name} onChange={(e) => set('name', e.target.value)} placeholder={d.kind === 'socks' ? 'например, Браузер через сервер' : 'например, База данных'} maxLength={120} />
      </label>
      <label className="check">
        <input type="checkbox" checked={d.auto} onChange={(e) => set('auto', e.target.checked)} />
        Включать сразу после входа на сервер
      </label>
      <p className="note">
        <Icon name="info" />
        <span>{kindHelp(d)}</span>
      </p>
      <div className="tn-form-actions">
        <button type="button" className="btn" onClick={onCancel}>
          Отмена
        </button>
        <button type="submit" className="btn primary" disabled={busy}>
          Сохранить туннель
        </button>
      </div>
    </form>
  )
}

export function TunnelsDialog({ sessionId }: { sessionId: string }) {
  const session = useApp((s) => findSession(s.tree, sessionId))
  const tab = useApp(() => tunnelTab(sessionId))
  const statuses = useApp((s) => (tab?.connId ? s.tunnels[tab.connId] : undefined))
  const [editing, setEditing] = useState<Draft | null>(null)
  const list = session?.tunnels ?? []

  if (!session) return null

  const save = async (t: Tunnel) => {
    const next = list.some((x) => x.id === t.id) ? list.map((x) => (x.id === t.id ? t : x)) : [...list, t]
    await saveTunnels(sessionId, next)
    setEditing(null)
  }

  const remove = async (t: Tunnel) => {
    if (tab && statuses?.[t.id] && statuses[t.id].state !== 'off') stopTunnel(tab, t.id)
    try {
      await saveTunnels(
        sessionId,
        list.filter((x) => x.id !== t.id)
      )
    } catch (err) {
      toast(errorText(err), 'error', 6000)
    }
  }

  return (
    <Modal
      title={`Туннели — «${session.name}»`}
      icon="tunnel"
      width={640}
      onCancel={closeDialog}
      footer={
        <button className="btn primary" onClick={closeDialog} data-autofocus={editing ? undefined : true}>
          Готово
        </button>
      }
    >
      <div className="tn">
        {!tab && (
          <p className="note">
            <Icon name="plug" />
            <span>Сессия сейчас не подключена. Туннели можно настроить, а включаются они в открытой вкладке этого сервера.</span>
          </p>
        )}
        {list.length > 0 ? (
          <div className="tn-list">
            {list.map((t) => {
              const st = statuses?.[t.id]
              const state = st?.state ?? 'off'
              const on = state === 'on' || state === 'starting'
              return (
                <div key={t.id} className={`tn-row is-${state}`}>
                  <label className="switch tn-switch" title={tab ? (on ? 'Выключить' : 'Включить') : 'Подключитесь к серверу, чтобы включить'}>
                    <input
                      type="checkbox"
                      aria-label={on ? 'Выключить туннель' : 'Включить туннель'}
                      checked={on}
                      disabled={!tab}
                      onChange={(e) => {
                        if (!tab) return
                        if (e.target.checked) void startTunnel(tab, t.id)
                        else stopTunnel(tab, t.id)
                      }}
                    />
                  </label>
                  <span className="tn-ic">
                    <Icon name={KINDS.find((k) => k.id === t.kind)?.icon ?? 'tunnel'} />
                  </span>
                  <div className="tn-main">
                    <b>{t.name || tunnelRoute(t)}</b>
                    <span className="mono">
                      {t.name ? tunnelRoute(t) : KINDS.find((k) => k.id === t.kind)?.label}
                      {t.auto ? ' · сам после входа' : ''}
                    </span>
                  </div>
                  <span className={`tn-state ${state}`} title={st?.error}>
                    {state === 'on'
                      ? st?.open
                        ? `работает · ${st.open} ${plural(st.open, 'соединение', 'соединения', 'соединений')}`
                        : 'работает'
                      : state === 'starting'
                        ? 'включается…'
                        : state === 'error'
                          ? (st?.error ?? 'ошибка')
                          : 'выключен'}
                  </span>
                  <button className="icon-btn" title="Изменить" onClick={() => setEditing(toDraft(t))}>
                    <Icon name="edit" />
                  </button>
                  <button className="icon-btn" title="Удалить" onClick={() => void remove(t)}>
                    <Icon name="trash" />
                  </button>
                </div>
              )
            })}
          </div>
        ) : (
          !editing && (
            <div className="tn-empty">
              <Icon name="tunnel" size={22} />
              <b>Туннелей пока нет</b>
              <span>Туннель открывает порт на компьютере и ведёт его через сервер — например, к базе данных или админке, закрытой от интернета.</span>
            </div>
          )
        )}
        {editing ? (
          <TunnelForm key={editing.id} draft={editing} others={list} onSave={save} onCancel={() => setEditing(null)} />
        ) : (
          <button className="btn tn-add" onClick={() => setEditing(toDraft(newTunnel()))}>
            <Icon name="plus" />
            Добавить туннель
          </button>
        )}
      </div>
    </Modal>
  )
}
