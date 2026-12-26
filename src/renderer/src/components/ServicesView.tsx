// Вкладка «Службы»: службы systemd и контейнеры Docker сервера, действия и журнал.
// Всё — через подключение вкладки-терминала. Список обновляется сам, пока вкладка на экране.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { nodeMark } from '@shared/marks'
import { newId } from '@shared/tree'
import type { DockerContainer, ServiceAction, ServiceKind, ServicePrivilegeProblem, ServicesSnapshot, ServiceUnit } from '@shared/types'
import { api, errorText } from '../api'
import { activateTab, confirmAction, copyText, reconnect, showMenu, toast } from '../store/actions'
import { useApp, type MenuEntry, type ServicesTab, type TerminalTab } from '../store/app'
import {
  ACTION_LABEL,
  actionDone,
  containerStateText,
  enabledText,
  isContainerUp,
  isSshUnit,
  isUnitUp,
  matchFilter,
  onServicesRefresh,
  sortContainers,
  sortUnits,
  unitState,
  type ServiceFilter,
  type Tone
} from '../store/services'
import { Icon, type IconName } from './Icon'

const AUTO_REFRESH_MS = 15_000
const LOG_LINES = [100, 200, 500, 1000] as const
const MAX_LOG_CHARS = 1_000_000

type Item = { kind: 'systemd'; unit: ServiceUnit } | { kind: 'docker'; c: DockerContainer }
type Target = { kind: ServiceKind; name: string; label: string }

const itemTarget = (it: Item): Target => (it.kind === 'systemd' ? { kind: 'systemd', name: it.unit.name, label: it.unit.name } : { kind: 'docker', name: it.c.id, label: it.c.name })
const keyOf = (t: { kind: ServiceKind; name: string }) => `${t.kind}:${t.name}`

/** Что ждёт пароля sudo: действие, список Docker или журнал. */
type SudoAsk = { title: string; error: string | null; run: (password: string) => Promise<ServicePrivilegeProblem | null> }

interface LogState {
  target: Target
  text: string
  loading: boolean
  lines: number
  /** id слежения, если идёт. */
  follow: string | null
  problem: string | null
}

const FILTERS: { id: ServiceFilter; label: string }[] = [
  { id: 'all', label: 'Все' },
  { id: 'up', label: 'Работают' },
  { id: 'down', label: 'Остановлены' },
  { id: 'problem', label: 'С ошибкой' }
]

const TONE_ICON: Record<Tone, IconName | null> = { ok: null, warn: 'warn', err: 'x', off: null, busy: 'refresh' }

export function ServicesView({ tab, active }: { tab: ServicesTab; active: boolean }) {
  const owner = useApp((s) => s.tabs.find((t): t is TerminalTab => t.id === tab.ownerId && t.kind === 'terminal'))
  const prod = useApp((s) => (owner ? nodeMark(s.tree, owner.sessionId) === 'prod' : false))
  const connId = owner?.state === 'connected' ? owner.connId : null

  const [snap, setSnap] = useState<ServicesSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [section, setSection] = useState<ServiceKind | null>(null)
  const [filter, setFilter] = useState<ServiceFilter>('all')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<Record<string, ServiceAction>>({})
  const [sudo, setSudo] = useState<SudoAsk | null>(null)
  const [failure, setFailure] = useState<{ target: Target; text: string } | null>(null)
  const [log, setLog] = useState<LogState | null>(null)
  const loadingRef = useRef(false)
  const logRef = useRef<HTMLPreElement>(null)
  const stick = useRef(true)

  // ---------- список ----------

  const load = useCallback(
    async (sudoPassword?: string): Promise<ServicePrivilegeProblem | null> => {
      if (!connId || loadingRef.current) return null
      loadingRef.current = true
      setLoading(true)
      try {
        const next = await api.services.list(connId, sudoPassword)
        setSnap(next)
        setError(null)
        setSection((cur) => cur ?? (next.systemd ? 'systemd' : next.docker ? 'docker' : 'systemd'))
        return null
      } catch (err) {
        const text = errorText(err)
        if (sudoPassword && /не подошёл/.test(text)) return 'sudo-wrong'
        setError(text)
        return null
      } finally {
        loadingRef.current = false
        setLoading(false)
      }
    },
    [connId]
  )

  useEffect(() => {
    if (connId) void load()
  }, [connId, load])

  useEffect(() => onServicesRefresh(tab.id, () => void load()), [tab.id, load])

  // Пока вкладка на экране — список обновляется сам.
  useEffect(() => {
    if (!active || !connId) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && !sudo) void load()
    }, AUTO_REFRESH_MS)
    return () => clearInterval(timer)
  }, [active, connId, load, sudo])

  // ---------- журнал ----------

  const stopFollow = useCallback(() => {
    setLog((cur) => {
      if (cur?.follow && connId) api.services.stopFollow(connId, cur.follow)
      return cur ? { ...cur, follow: null } : cur
    })
  }, [connId])

  useEffect(() => {
    const off = api.services.onLog((e) => {
      setLog((cur) => {
        if (!cur || cur.follow !== e.jobId) return cur
        const text = (cur.text + e.text).slice(-MAX_LOG_CHARS)
        return { ...cur, text, follow: e.done ? null : cur.follow }
      })
    })
    return off
  }, [])

  // Подключение пропало или вкладку закрыли — слежение заканчивается (на сервере — тоже).
  useEffect(() => {
    if (!connId) setLog((cur) => (cur?.follow ? { ...cur, follow: null } : cur))
  }, [connId])
  const logNow = useRef(log)
  logNow.current = log
  useEffect(
    () => () => {
      const cur = logNow.current
      if (cur?.follow && connId) api.services.stopFollow(connId, cur.follow)
    },
    [connId]
  )

  const loadLog = useCallback(
    async (target: Target, lines: number, sudoPassword?: string): Promise<ServicePrivilegeProblem | null> => {
      if (!connId) return null
      setLog((cur) => {
        if (cur?.follow) api.services.stopFollow(connId, cur.follow)
        return { target, text: cur && keyOf(cur.target) === keyOf(target) ? cur.text : '', loading: true, lines, follow: null, problem: null }
      })
      stick.current = true
      try {
        const res = await api.services.logs({ connId, kind: target.kind, name: target.name, lines, ...(sudoPassword ? { sudoPassword } : {}) })
        if (res.problem === 'sudo-password' || res.problem === 'sudo-wrong') {
          setLog((cur) => (cur && keyOf(cur.target) === keyOf(target) ? { ...cur, text: res.text, loading: false, problem: res.message } : cur))
          if (!sudoPassword || res.problem === 'sudo-wrong') {
            setSudo({
              title: `Журнал «${target.label}» виден целиком только с правами администратора`,
              error: sudoPassword ? 'Пароль sudo не подошёл.' : null,
              run: (pw) => loadLog(target, lines, pw)
            })
          }
          return res.problem
        }
        setLog((cur) =>
          cur && keyOf(cur.target) === keyOf(target) ? { ...cur, text: res.text, loading: false, problem: res.problem === 'no-sudo' || res.problem === 'failed' ? res.message : null } : cur
        )
        return null
      } catch (err) {
        setLog((cur) => (cur && keyOf(cur.target) === keyOf(target) ? { ...cur, loading: false, problem: errorText(err) } : cur))
        return null
      }
    },
    [connId]
  )

  const startFollow = async () => {
    if (!connId || !log) return
    const jobId = newId()
    const { target, lines } = log
    setLog({ ...log, text: '', follow: jobId, problem: null })
    stick.current = true
    try {
      await api.services.follow({ jobId, connId, kind: target.kind, name: target.name, lines: Math.min(lines, 200) })
    } catch (err) {
      setLog((cur) => (cur?.follow === jobId ? { ...cur, follow: null, problem: errorText(err) } : cur))
    }
  }

  // Новые строки — вниз, если пользователь и так внизу.
  useEffect(() => {
    const el = logRef.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [log?.text])

  const select = (it: Item) => {
    const target = itemTarget(it)
    if (log && keyOf(log.target) === keyOf(target)) return
    void loadLog(target, log?.lines ?? 200)
  }

  // ---------- действия ----------

  const runAction = useCallback(
    async (target: Target, action: ServiceAction, sudoPassword?: string): Promise<ServicePrivilegeProblem | null> => {
      if (!connId) return null
      const key = keyOf(target)
      setBusy((b) => ({ ...b, [key]: action }))
      setFailure(null)
      try {
        const res = await api.services.action({ connId, kind: target.kind, name: target.name, action, ...(sudoPassword ? { sudoPassword } : {}) })
        if (res.problem === 'sudo-password' || res.problem === 'sudo-wrong') {
          if (!sudoPassword || res.problem === 'sudo-wrong') {
            setSudo({
              title: `Нужен пароль sudo: ${ACTION_LABEL[action].toLowerCase()} «${target.label}»`,
              error: sudoPassword ? 'Пароль sudo не подошёл.' : null,
              run: (pw) => runAction(target, action, pw)
            })
          }
          return res.problem
        }
        if (res.problem === 'no-sudo') {
          toast(res.message ?? 'Нет прав администратора.', 'error', 6000)
          return null
        }
        if (!res.ok) {
          setFailure({ target, text: res.message ?? 'Команда не выполнилась.' })
        } else toast(actionDone(target.kind, target.label, action), 'success')
        await load()
        if (logNow.current && keyOf(logNow.current.target) === key && !logNow.current.follow) void loadLog(target, logNow.current.lines)
        return null
      } catch (err) {
        toast(errorText(err), 'error', 6000)
        return null
      } finally {
        setBusy((b) => {
          const next = { ...b }
          delete next[key]
          return next
        })
      }
    },
    [connId, load, loadLog]
  )

  const act = (it: Item, action: ServiceAction) => {
    const target = itemTarget(it)
    const what = it.kind === 'systemd' ? `службу «${target.label}»` : `контейнер «${target.label}»`
    const where = prod ? ' на боевом сервере' : ''
    const ssh = it.kind === 'systemd' && isSshUnit(it.unit.name)
    const go = () => void runAction(target, action)
    if (action === 'stop' || action === 'disable') {
      confirmAction({
        title: action === 'stop' ? `Остановить ${what}${where}?` : `Выключить автозапуск${where}?`,
        message: ssh
          ? 'Это служба SSH. После остановки новые подключения к серверу перестанут проходить, пока её не запустят снова — например, из консоли хостинга.'
          : action === 'stop'
            ? `${it.kind === 'systemd' ? 'Служба' : 'Контейнер'} перестанет работать до запуска вручную${it.kind === 'systemd' && it.unit.enabled === 'enabled' ? ' или до перезагрузки сервера' : ''}.`
            : `После перезагрузки сервера «${target.label}» не запустится сам.`,
        confirmLabel: action === 'stop' ? 'Остановить' : 'Выключить',
        danger: true,
        icon: action === 'stop' ? 'warn' : 'info',
        onConfirm: go
      })
      return
    }
    if (action === 'restart' && (prod || ssh)) {
      confirmAction({
        title: `Перезапустить ${what}${where}?`,
        message: ssh
          ? 'Открытые подключения обычно остаются, но если в настройках SSH ошибка, новые подключения перестанут проходить.'
          : 'На несколько секунд служба будет недоступна.',
        confirmLabel: 'Перезапустить',
        icon: 'refresh',
        onConfirm: go
      })
      return
    }
    go()
  }

  // ---------- список на экране ----------

  const units = useMemo(() => (snap?.systemd ? sortUnits(snap.systemd) : []), [snap])
  const containers = useMemo(() => (snap?.docker?.containers ? sortContainers(snap.docker.containers) : []), [snap])
  const q = query.trim().toLowerCase()
  const items: Item[] = useMemo(() => {
    if (section === 'docker') {
      return containers
        .filter((c) => matchFilter(containerStateText(c).tone, isContainerUp(c), filter))
        .filter((c) => !q || c.name.toLowerCase().includes(q) || c.image.toLowerCase().includes(q))
        .map((c) => ({ kind: 'docker', c }))
    }
    return units
      .filter((u) => matchFilter(unitState(u).tone, isUnitUp(u), filter))
      .filter((u) => !q || u.name.toLowerCase().includes(q) || u.description.toLowerCase().includes(q))
      .map((unit) => ({ kind: 'systemd', unit }))
  }, [section, units, containers, filter, q])

  const problems = {
    systemd: units.filter((u) => unitState(u).tone === 'err').length,
    docker: containers.filter((c) => containerStateText(c).tone === 'err' || containerStateText(c).tone === 'warn').length
  }

  const rowMenu = (e: MouseEvent, it: Item) => {
    e.preventDefault()
    const target = itemTarget(it)
    const up = it.kind === 'systemd' ? isUnitUp(it.unit) : isContainerUp(it.c)
    const locked = it.kind === 'systemd' && (it.unit.enabled === 'masked' || it.unit.load === 'masked')
    const entries: MenuEntry[] = [
      { label: 'Журнал', icon: 'file', onSelect: () => void loadLog(target, log?.lines ?? 200) },
      'separator',
      { label: 'Запустить', icon: 'play', disabled: up || locked, onSelect: () => act(it, 'start') },
      { label: 'Перезапустить', icon: 'refresh', disabled: locked, onSelect: () => act(it, 'restart') },
      { label: 'Остановить', icon: 'unplug', disabled: !up, onSelect: () => act(it, 'stop') }
    ]
    if (it.kind === 'systemd' && (it.unit.enabled === 'enabled' || it.unit.enabled === 'disabled')) {
      entries.push(
        'separator',
        it.unit.enabled === 'enabled'
          ? { label: 'Выключить автозапуск', icon: 'minus', onSelect: () => act(it, 'disable') }
          : { label: 'Включить автозапуск', icon: 'bolt', onSelect: () => act(it, 'enable') }
      )
    }
    entries.push('separator', { label: 'Копировать имя', icon: 'copy', onSelect: () => copyText(target.label, 'Имя скопировано') })
    if (it.kind === 'docker') entries.push({ label: 'Копировать id', icon: 'copy', onSelect: () => copyText(it.c.id, 'Id контейнера скопирован') })
    showMenu(e.clientX, e.clientY, entries)
  }

  // ---------- нет подключения ----------

  if (!owner) {
    return (
      <div className={`svc${active ? ' active' : ''}`}>
        <Empty icon="unplug" text="Вкладка сервера закрыта — службы показывать неоткуда." />
      </div>
    )
  }
  if (!connId) {
    const connecting = owner.state === 'connecting' || owner.state === 'authenticating'
    return (
      <div className={`svc${active ? ' active' : ''}`}>
        <Empty icon={connecting ? 'refresh' : 'plug'} text={connecting ? `Подключаюсь к «${owner.title}»…` : `Нет подключения к «${owner.title}».`}>
          {!connecting && (
            <button
              className="btn sm primary"
              onClick={() => {
                activateTab(owner.id)
                reconnect(owner.id)
              }}
            >
              <Icon name="refresh" />
              Переподключиться
            </button>
          )}
        </Empty>
      </div>
    )
  }

  const docker = snap?.docker ?? null
  const nothing = snap && !snap.systemd && !snap.docker
  const selectedKey = log ? keyOf(log.target) : null

  return (
    <div className={`svc${active ? ' active' : ''}${log ? ' with-log' : ''}`}>
      <div className="svc-bar">
        <div className="seg svc-seg" role="tablist" aria-label="Что показать">
          <button role="tab" aria-selected={section !== 'docker'} className={section !== 'docker' ? 'on' : ''} disabled={!snap?.systemd} onClick={() => setSection('systemd')}>
            Службы
            {snap?.systemd && <span className="svc-count">{snap.systemd.length}</span>}
            {problems.systemd > 0 && <span className="svc-bad" title="С ошибкой">{problems.systemd}</span>}
          </button>
          <button role="tab" aria-selected={section === 'docker'} className={section === 'docker' ? 'on' : ''} disabled={!docker} onClick={() => setSection('docker')}>
            Docker
            {docker && !docker.problem && <span className="svc-count">{docker.containers.length}</span>}
            {problems.docker > 0 && <span className="svc-bad" title="С ошибкой или нездоровы">{problems.docker}</span>}
          </button>
        </div>
        <label className="svc-search">
          <Icon name="search" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={section === 'docker' ? 'Имя или образ' : 'Имя или описание'} aria-label="Поиск служб" spellCheck={false} />
          {query && (
            <button className="icon-btn" title="Очистить" onClick={() => setQuery('')}>
              <Icon name="x" size={12} />
            </button>
          )}
        </label>
        <div className="svc-filters" role="group" aria-label="Фильтр">
          {FILTERS.map((f) => (
            <button key={f.id} className={`svc-chip${filter === f.id ? ' on' : ''}`} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
        <span className="svc-spacer" />
        {snap && <span className="svc-at" title="Список обновляется сам каждые 15 секунд, пока вкладка на экране">обновлено {new Date(snap.at).toLocaleTimeString('ru-RU')}</span>}
        <button className="icon-btn" title="Обновить (Ctrl+Shift+R)" aria-label="Обновить список" onClick={() => void load()} disabled={loading}>
          <Icon name="refresh" className={loading ? 'spin' : undefined} />
        </button>
      </div>

      {sudo && <SudoBar ask={sudo} onClose={() => setSudo(null)} onDone={() => setSudo(null)} />}

      {failure && (
        <div className="note danger svc-failure" role="alert">
          <Icon name="warn" />
          <div>
            <b>«{failure.target.label}» — не получилось</b>
            <pre className="mono">{failure.text}</pre>
            <div className="svc-failure-actions">
              <button className="btn sm" onClick={() => void loadLog(failure.target, log?.lines ?? 200)}>
                <Icon name="file" />
                Показать журнал
              </button>
              <button className="btn sm" onClick={() => setFailure(null)}>
                Скрыть
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="svc-main">
        <div className="svc-list" role="list" aria-label={section === 'docker' ? 'Контейнеры Docker' : 'Службы systemd'}>
          {error && !snap && (
            <Empty icon="warn" text={error}>
              <button className="btn sm" onClick={() => void load()}>
                <Icon name="refresh" />
                Повторить
              </button>
            </Empty>
          )}
          {!snap && !error && <Empty icon="refresh" text="Загружаю службы и контейнеры…" />}
          {nothing && <Empty icon="info" text="На сервере нет ни systemd, ни Docker — показывать нечего." />}
          {snap && error && (
            <p className="note warn svc-stale">
              <Icon name="warn" />
              <span>Не удалось обновить: {error}</span>
            </p>
          )}
          {section === 'docker' && docker?.problem && (
            <DockerProblem
              view={docker}
              hasDockerUnit={!!snap?.systemd?.some((u) => u.name === 'docker.service')}
              onSudo={() =>
                setSudo({
                  title: 'Docker виден только с правами администратора',
                  error: null,
                  run: (pw) => load(pw)
                })
              }
              onStartDocker={() => {
                const unit = snap?.systemd?.find((u) => u.name === 'docker.service')
                if (unit) act({ kind: 'systemd', unit }, 'start')
              }}
            />
          )}
          {snap && !nothing && !(section === 'docker' && docker?.problem) && items.length === 0 && (
            <Empty icon="search" text={q || filter !== 'all' ? 'Ничего не нашлось — измените поиск или фильтр.' : section === 'docker' ? 'Контейнеров нет.' : 'Служб нет.'} />
          )}
          {items.map((it) => {
            const target = itemTarget(it)
            const key = keyOf(target)
            return (
              <Row
                key={key}
                it={it}
                selected={selectedKey === key}
                busy={busy[key] ?? null}
                onSelect={() => select(it)}
                onAction={(a) => act(it, a)}
                onMenu={(e) => rowMenu(e, it)}
              />
            )
          })}
        </div>

        {log && (
          <section className="svc-log" aria-label={`Журнал ${log.target.label}`}>
            <header className="svc-log-head">
              <Icon name="file" />
              <b className="mono" title={log.target.label}>
                {log.target.label}
              </b>
              <span className="svc-spacer" />
              <select aria-label="Сколько строк" value={log.lines} onChange={(e) => void loadLog(log.target, Number(e.target.value))} disabled={!!log.follow}>
                {LOG_LINES.map((n) => (
                  <option key={n} value={n}>
                    {n} строк
                  </option>
                ))}
              </select>
              <button
                className={`btn xs${log.follow ? ' cast-on' : ''}`}
                aria-pressed={!!log.follow}
                title={log.follow ? 'Остановить слежение' : 'Показывать новые строки сразу'}
                onClick={() => (log.follow ? stopFollow() : void startFollow())}
              >
                <Icon name="pulse" />
                {log.follow ? 'Слежу' : 'Следить'}
              </button>
              <button className="icon-btn" title="Обновить журнал" onClick={() => void loadLog(log.target, log.lines)} disabled={log.loading || !!log.follow}>
                <Icon name="refresh" className={log.loading ? 'spin' : undefined} />
              </button>
              <button className="icon-btn" title="Копировать журнал" onClick={() => copyText(log.text, 'Журнал скопирован')} disabled={!log.text}>
                <Icon name="copy" />
              </button>
              <button
                className="icon-btn"
                title="Закрыть журнал"
                onClick={() => {
                  stopFollow()
                  setLog(null)
                }}
              >
                <Icon name="x" />
              </button>
            </header>
            {log.problem && (
              <p className="note warn svc-log-note">
                <Icon name="lock" />
                <span>{log.problem}</span>
              </p>
            )}
            <pre
              ref={logRef}
              className="svc-log-text mono"
              tabIndex={0}
              onScroll={(e) => {
                const el = e.currentTarget
                stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
              }}
            >
              {log.text || (log.loading ? 'Загружаю журнал…' : log.follow ? 'Жду новых строк…' : 'Журнал пуст.')}
            </pre>
          </section>
        )}
      </div>
    </div>
  )
}

function Row({
  it,
  selected,
  busy,
  onSelect,
  onAction,
  onMenu
}: {
  it: Item
  selected: boolean
  busy: ServiceAction | null
  onSelect: () => void
  onAction: (a: ServiceAction) => void
  onMenu: (e: MouseEvent) => void
}) {
  const state = it.kind === 'systemd' ? unitState(it.unit) : containerStateText(it.c)
  const up = it.kind === 'systemd' ? isUnitUp(it.unit) : isContainerUp(it.c)
  const locked = it.kind === 'systemd' && (it.unit.enabled === 'masked' || it.unit.load === 'masked')
  const name = it.kind === 'systemd' ? it.unit.name.replace(/\.service$/, '') : it.c.name
  const sub = it.kind === 'systemd' ? it.unit.description : it.c.image
  const extra = it.kind === 'systemd' ? enabledText(it.unit.enabled) : it.c.ports
  const icon = TONE_ICON[state.tone]
  const onKey = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onSelect()
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = (e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling) as HTMLElement | null
      if (next?.classList.contains('svc-row')) next.focus()
    }
  }
  return (
    <div
      className={`svc-row tone-${state.tone}${selected ? ' selected' : ''}`}
      role="listitem"
      tabIndex={0}
      aria-label={`${name}: ${state.text}`}
      onClick={onSelect}
      onKeyDown={onKey}
      onContextMenu={onMenu}
      title={it.kind === 'docker' ? `${it.c.status}\n${it.c.id.slice(0, 12)}` : `${it.unit.name}\n${it.unit.active} / ${it.unit.sub}`}
    >
      <span className={`svc-dot tone-${state.tone}`}>{icon && <Icon name={icon} size={10} className={state.tone === 'busy' ? 'spin' : undefined} />}</span>
      <span className="svc-name">
        <b className="mono">{name}</b>
        {sub && <span>{sub}</span>}
      </span>
      <span className={`svc-state tone-${state.tone}`}>{busy ? <i>{ACTION_LABEL[busy].toLowerCase()}…</i> : state.text}</span>
      <span className="svc-extra mono" title={extra}>
        {extra}
      </span>
      <span className="svc-acts" onClick={(e) => e.stopPropagation()}>
        {up ? (
          <>
            <button className="icon-btn" title="Перезапустить" aria-label={`Перезапустить ${name}`} disabled={!!busy || locked} onClick={() => onAction('restart')}>
              <Icon name="refresh" />
            </button>
            <button className="icon-btn" title="Остановить" aria-label={`Остановить ${name}`} disabled={!!busy} onClick={() => onAction('stop')}>
              <Icon name="stop" />
            </button>
          </>
        ) : (
          <button className="icon-btn" title={locked ? 'Служба заблокирована (masked) — её нельзя запустить' : 'Запустить'} aria-label={`Запустить ${name}`} disabled={!!busy || locked} onClick={() => onAction('start')}>
            <Icon name="play" />
          </button>
        )}
        <button className="icon-btn" title="Ещё" aria-label={`Ещё: ${name}`} onClick={(e) => onMenu(e)}>
          <Icon name="more" />
        </button>
      </span>
    </div>
  )
}

function DockerProblem({
  view,
  hasDockerUnit,
  onSudo,
  onStartDocker
}: {
  view: Extract<NonNullable<ServicesSnapshot['docker']>, { problem: 'denied' | 'daemon' | 'other' }>
  hasDockerUnit: boolean
  onSudo: () => void
  onStartDocker: () => void
}) {
  if (view.problem === 'denied') {
    return (
      <div className="svc-docker-problem">
        <p className="note warn">
          <Icon name="lock" />
          <span>
            Нет доступа к Docker: пользователь не входит в группу <code>docker</code>. Можно посмотреть с правами администратора — или добавить пользователя в группу
            (после этого нужно переподключиться):
          </span>
        </p>
        <div className="svc-cmd">
          <code className="mono">sudo usermod -aG docker $USER</code>
          <button className="icon-btn" title="Копировать команду" onClick={() => copyText('sudo usermod -aG docker $USER', 'Команда скопирована')}>
            <Icon name="copy" />
          </button>
        </div>
        <button className="btn sm primary" onClick={onSudo}>
          <Icon name="lock" />
          Показать с паролем sudo
        </button>
      </div>
    )
  }
  return (
    <div className="svc-docker-problem">
      <p className="note warn">
        <Icon name="warn" />
        <span>{view.problem === 'daemon' ? 'Служба Docker не запущена.' : 'Docker не ответил.'}</span>
      </p>
      {view.text && <pre className="mono svc-docker-text">{view.text}</pre>}
      {view.problem === 'daemon' && hasDockerUnit && (
        <button className="btn sm primary" onClick={onStartDocker}>
          <Icon name="play" />
          Запустить Docker
        </button>
      )}
    </div>
  )
}

/** Пароль sudo для действия: не сохраняется на диск, помнится до отключения от сервера. */
function SudoBar({ ask, onClose, onDone }: { ask: SudoAsk; onClose: () => void; onDone: () => void }) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(ask.error)
  useEffect(() => setError(ask.error), [ask])
  const submit = async () => {
    if (!password || busy) return
    setBusy(true)
    const problem = await ask.run(password)
    setBusy(false)
    if (problem === 'sudo-wrong') {
      setError('Пароль sudo не подошёл.')
      setPassword('')
      return
    }
    if (problem === 'no-sudo') {
      setError('У пользователя нет прав администратора (sudo) на этом сервере.')
      return
    }
    onDone()
  }
  return (
    <div className="svc-sudo" role="group" aria-label="Пароль sudo">
      <Icon name="lock" />
      <div className="svc-sudo-main">
        <b>{ask.title}</b>
        <span className="hint-text">Termion запомнит пароль до отключения от сервера и не записывает его на диск.</span>
        {error && <span className="err">{error}</span>}
      </div>
      <input
        type="password"
        aria-label="Пароль sudo"
        placeholder="пароль sudo"
        value={password}
        autoFocus
        autoComplete="off"
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void submit()
          if (e.key === 'Escape') onClose()
        }}
      />
      <button className="btn sm primary" disabled={!password || busy} onClick={() => void submit()}>
        {busy ? <Icon name="refresh" className="spin" /> : <Icon name="check" />}
        Продолжить
      </button>
      <button className="btn sm" onClick={onClose} disabled={busy}>
        Отмена
      </button>
    </div>
  )
}

function Empty({ icon, text, children }: { icon: IconName; text: string; children?: ReactNode }) {
  return (
    <div className="empty-panel svc-empty">
      <Icon name={icon} className={icon === 'refresh' ? 'spin' : undefined} />
      <p>{text}</p>
      {children && <div className="ep-actions">{children}</div>}
    </div>
  )
}
