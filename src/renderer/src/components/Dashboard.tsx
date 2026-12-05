// Обзор серверов — стартовый экран: карточки серверов с графиками нагрузки и заполнения.
// Данные собирает главный процесс (monitor/hub.ts), окно только показывает.

import { memo, useEffect, useMemo, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { GAP_MS, POINT_MS } from '@shared/dashboard'
import { findSession, locate, walk } from '@shared/tree'
import type { DashboardRange, DiskUsage, MonitorPoint, MonitorServer, MonitorStatus, ServerStats, SessionNode } from '@shared/types'
import { LIMITS } from '@shared/validate'
import { formatDecimal, formatPair, formatRate, formatSize, formatUptime, plural } from '../format'
import { activateTab, openDialog, openSession, showMenu } from '../store/actions'
import { getState, isTerminal, useApp, type MenuEntry } from '../store/app'
import {
  addToDashboard,
  dashboardServers,
  dashboardSuggestions,
  moveOnDashboard,
  removeFromDashboard,
  retryServer,
  setDashboard,
  toggleDashboard
} from '../store/dashboard'
import { Icon } from './Icon'

// ---------- данные для графиков ----------

const RANGES: Record<DashboardRange, { label: string; title: string; ms: number; bucket: number }> = {
  '1h': { label: '1 ч', title: 'за последний час', ms: 3600_000, bucket: POINT_MS },
  '6h': { label: '6 ч', title: 'за 6 часов', ms: 6 * 3600_000, bucket: 5 * POINT_MS },
  '24h': { label: '24 ч', title: 'за сутки', ms: 24 * 3600_000, bucket: 15 * POINT_MS }
}

type Metric = 'cpu' | 'mem' | 'disk'

interface Series {
  start: number
  bucket: number
  /** Среднее за каждый отрезок; null — данных нет (программа была закрыта, сервер недоступен). */
  values: (number | null)[]
}

/** Точки истории → отрезки равной длины на весь период. Границы отрезков не «плывут» между обновлениями. */
function buildSeries(points: readonly MonitorPoint[], metric: Metric, range: DashboardRange, now: number): Series {
  const { ms, bucket } = RANGES[range]
  const count = Math.round(ms / bucket)
  const end = Math.floor(now / bucket) * bucket + bucket
  const start = end - count * bucket
  const sum = new Array<number>(count).fill(0)
  const num = new Array<number>(count).fill(0)
  for (const p of points) {
    const v = p[metric]
    if (v === null || p.t < start || p.t >= end) continue
    const i = Math.floor((p.t - start) / bucket)
    sum[i] += v
    num[i]++
  }
  return { start, bucket, values: sum.map((s, i) => (num[i] ? s / num[i] : null)) }
}

/** Непрерывные куски графика: пропуск длиннее GAP_MS — разрыв линии. */
function segments(series: Series): number[][] {
  const maxStep = Math.max(1, Math.floor(GAP_MS / series.bucket))
  const out: number[][] = []
  let cur: number[] = []
  series.values.forEach((v, i) => {
    if (v === null) return
    if (cur.length && i - cur[cur.length - 1] > maxStep) {
      out.push(cur)
      cur = []
    }
    cur.push(i)
  })
  if (cur.length) out.push(cur)
  return out
}

function lastIndex(series: Series): number {
  for (let i = series.values.length - 1; i >= 0; i--) if (series.values[i] !== null) return i
  return -1
}

function maxOf(series: Series): number | null {
  let max: number | null = null
  for (const v of series.values) if (v !== null && (max === null || v > max)) max = v
  return max
}

const clampPct = (v: number) => Math.max(0, Math.min(100, v))
const pct = (v: number) => `${Math.round(v)} %`
const tone = (v: number | null) => (v === null ? '' : v >= 90 ? 'err' : v >= 75 ? 'warn' : '')
const diskPct = (d: DiskUsage) => (d.used + d.avail > 0 ? (d.used / (d.used + d.avail)) * 100 : 0)
const rootDisk = (s: ServerStats) => s.disks.find((d) => d.mount === '/') ?? s.disks[0]

const hhmm = (t: number) => new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })

function bucketTime(t: number, bucket: number, now: number): string {
  const day = new Date(t).toDateString() === new Date(now).toDateString() ? '' : 'вчера, '
  return bucket <= POINT_MS ? `${day}${hhmm(t)}` : `${day}${hhmm(t)}–${hhmm(t + bucket)}`
}

/** Перерисовывать раз в period — чтобы графики сдвигались, даже когда сервер молчит. */
function useNow(period: number): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), period)
    return () => clearInterval(timer)
  }, [period])
  return now
}

// ---------- график ----------

const TimeChart = memo(function TimeChart({ series, title, live, now }: { series: Series; title: string; live: boolean; now: number }) {
  const [hover, setHover] = useState<number | null>(null)
  const count = series.values.length
  const parts = useMemo(() => segments(series), [series])
  const last = lastIndex(series)
  const x = (i: number) => i + 0.5
  const y = (v: number) => 100 - clampPct(v)

  const paths = parts.map((idx) => {
    let pts: [number, number][] = idx.map((i) => [x(i), y(series.values[i] as number)])
    // Одна точка — короткий штрих шириной в отрезок, иначе её не видно.
    if (pts.length === 1) pts = [[pts[0][0] - 0.5, pts[0][1]], [pts[0][0] + 0.5, pts[0][1]]]
    const line = pts.map(([px, py], k) => `${k ? 'L' : 'M'}${px.toFixed(2)},${py.toFixed(2)}`).join('')
    const area = `M${pts[0][0].toFixed(2)},100${pts.map(([px, py]) => `L${px.toFixed(2)},${py.toFixed(2)}`).join('')}L${pts[pts.length - 1][0].toFixed(2)},100Z`
    return { line, area, key: idx[0] }
  })

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    setHover(Math.max(0, Math.min(count - 1, Math.floor(((e.clientX - r.left) / r.width) * count))))
  }

  const left = (i: number) => `${(x(i) / count) * 100}%`
  const hv = hover === null ? null : series.values[hover]
  const max = maxOf(series)
  const label =
    last < 0
      ? `${title}: нет данных`
      : `${title} ${rangeTitle(series)}: последнее ${pct(series.values[last] as number)}${max !== null ? `, максимум ${pct(max)}` : ''}`

  return (
    <div className="tc" role="img" aria-label={label} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${count} 100`} preserveAspectRatio="none" aria-hidden="true">
        <line x1="0" x2={count} y1="50" y2="50" className="tc-grid" vectorEffect="non-scaling-stroke" />
        <line x1="0" x2={count} y1="100" y2="100" className="tc-base" vectorEffect="non-scaling-stroke" />
        {paths.map((p) => (
          <path key={`a${p.key}`} d={p.area} className="tc-area" />
        ))}
        {paths.map((p) => (
          <path key={`l${p.key}`} d={p.line} className="tc-line" vectorEffect="non-scaling-stroke" />
        ))}
      </svg>
      {live && last >= count - 2 && hover === null && (
        <i className="tc-dot" style={{ left: left(last), top: `${y(series.values[last] as number)}%` }} />
      )}
      {last < 0 && <span className="tc-none">нет данных</span>}
      {hover !== null && (
        <>
          <i className="tc-cross" style={{ left: left(hover) }} />
          {hv !== null && <i className="tc-dot" style={{ left: left(hover), top: `${y(hv)}%` }} />}
          <span className={`tc-tip${hover < count * 0.3 ? ' at-left' : hover > count * 0.7 ? ' at-right' : ''}`} style={{ left: left(hover) }}>
            <b>{hv === null ? 'нет данных' : pct(hv)}</b>
            <span>{bucketTime(series.start + hover * series.bucket, series.bucket, now)}</span>
          </span>
        </>
      )}
    </div>
  )
})

function rangeTitle(series: Series): string {
  const ms = series.values.length * series.bucket
  return Object.values(RANGES).find((r) => r.ms === ms)?.title ?? ''
}

// ---------- карточка сервера ----------

const STATUS_TEXT: Record<MonitorStatus, string> = {
  connecting: 'Подключаюсь…',
  online: 'На связи',
  offline: 'Недоступен',
  login: 'Нужен вход',
  unsupported: 'Сведения недоступны'
}

const dotTone = (status: MonitorStatus) =>
  status === 'online' ? 'ok' : status === 'connecting' ? 'busy' : status === 'offline' ? 'err' : status === 'login' ? 'warn' : ''

/** Вкладка, в которой этот сервер уже открыт (лучше — подключённая). */
function openTabOf(sessionId: string): string | null {
  const terms = getState().tabs.filter((t) => isTerminal(t) && !t.local && t.sessionId === sessionId)
  const best = terms.find((t) => isTerminal(t) && t.state === 'connected') ?? terms[0]
  return best?.id ?? null
}

function connect(sessionId: string): void {
  const tabId = openTabOf(sessionId)
  if (tabId) activateTab(tabId)
  else openSession(sessionId)
}

function editSession(id: string): void {
  const found = locate(getState().tree, id)
  if (found) openDialog({ type: 'session', editId: id, parentId: found.parent?.id ?? null })
}

function RetryIn({ at }: { at: number }) {
  const now = useNow(1000)
  const s = Math.max(0, Math.round((at - now) / 1000))
  if (s <= 1) return <span className="db-note-sub">повторяю…</span>
  return <span className="db-note-sub">повтор через {s < 60 ? `${s} с` : `${Math.round(s / 60)} мин`}</span>
}

function Notice({ server }: { server: MonitorServer }) {
  const id = server.sessionId
  if (server.status === 'connecting' && !server.stats) {
    return (
      <div className="db-note">
        <Icon name="refresh" className="spin" />
        <span className="db-note-text">Подключаюсь…</span>
      </div>
    )
  }
  if (server.status === 'offline') {
    return (
      <div className="db-note err">
        <Icon name="warn" />
        <span className="db-note-text" title={server.message ?? undefined}>
          {server.message ?? 'Сервер недоступен.'}
        </span>
        {server.retryAt !== null && <RetryIn at={server.retryAt} />}
        <button className="btn xs" onClick={() => retryServer(id)}>
          Повторить
        </button>
      </div>
    )
  }
  if (server.status === 'login') {
    return (
      <div className="db-note warn">
        <Icon name="key" />
        <span className="db-note-text" title={server.message ?? undefined}>
          {server.message}
        </span>
        <button className="btn xs primary" onClick={() => connect(id)}>
          Подключить
        </button>
      </div>
    )
  }
  if (server.status === 'unsupported') {
    return (
      <div className="db-note">
        <Icon name="info" />
        <span className="db-note-text" title={server.message ?? undefined}>
          {server.message}
        </span>
      </div>
    )
  }
  return null
}

function MetricTile({ title, value, sub, series, live, now, hint }: { title: string; value: number | null; sub: ReactNode; series: Series; live: boolean; now: number; hint?: string }) {
  const t = live ? tone(value) : ''
  return (
    <div className="db-metric">
      <div className="db-m-head">
        <span className="db-m-title">{title}</span>
        <span className={`db-m-val${t ? ` ${t}` : ''}`}>
          {t === 'err' && <Icon name="warn" size={12} />}
          {live && value !== null ? pct(value) : '—'}
        </span>
      </div>
      <TimeChart series={series} title={title} live={live} now={now} />
      <div className="db-m-sub" title={hint}>
        {sub}
      </div>
    </div>
  )
}

const NO_POINTS: MonitorPoint[] = []

function ServerCard({ session, server, history, range, index, total, now }: { session: SessionNode; server: MonitorServer | undefined; history: MonitorPoint[] | undefined; range: DashboardRange; index: number; total: number; now: number }) {
  const status: MonitorStatus = server?.status ?? 'connecting'
  const stats = server?.stats ?? null
  const live = status === 'online' && stats !== null
  const hasTab = useApp((s) => s.tabs.some((t) => isTerminal(t) && !t.local && t.sessionId === session.id))

  const points = history ?? NO_POINTS
  const cpu = useMemo(() => buildSeries(points, 'cpu', range, now), [points, range, now])
  const mem = useMemo(() => buildSeries(points, 'mem', range, now), [points, range, now])
  const disk = useMemo(() => buildSeries(points, 'disk', range, now), [points, range, now])

  const root = stats ? rootDisk(stats) : undefined
  const memUsed = stats?.mem ? stats.mem.total - stats.mem.available : 0
  const maxText = (s: Series) => {
    const m = maxOf(s)
    return m === null ? 'нет данных' : `макс ${pct(m)}`
  }

  const address = `${session.username}@${session.host}${session.port !== 22 ? `:${session.port}` : ''}`
  const statusTitle =
    status === 'online' ? `На связи · ${server?.via === 'tab' ? 'через открытую вкладку' : 'фоновое подключение'}` : STATUS_TEXT[status]

  const onMenu = (e: MouseEvent) => {
    e.preventDefault()
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const atButton = e.type === 'click'
    const items: MenuEntry[] = [
      { label: hasTab ? 'Перейти во вкладку' : 'Подключить', icon: 'term', onSelect: () => connect(session.id) },
      { label: 'Проверить снова', icon: 'refresh', disabled: status === 'online' || status === 'connecting', onSelect: () => retryServer(session.id) },
      { label: 'Изменить сессию…', icon: 'edit', onSelect: () => editSession(session.id) },
      'separator',
      { label: 'Переместить левее', icon: 'up', disabled: index === 0, onSelect: () => moveOnDashboard(session.id, -1) },
      { label: 'Переместить правее', icon: 'download', disabled: index === total - 1, onSelect: () => moveOnDashboard(session.id, 1) },
      'separator',
      { label: 'Убрать с обзора', icon: 'x', onSelect: () => removeFromDashboard(session.id) }
    ]
    showMenu(atButton ? r.right - 230 : e.clientX, atButton ? r.bottom + 4 : e.clientY, items)
  }

  const otherDisks = stats ? stats.disks.filter((d) => d !== root) : []
  const diskHint = stats?.disks.length
    ? stats.disks.map((d) => `${d.mount}: занято ${Math.round(diskPct(d))} %, свободно ${formatSize(d.avail)} из ${formatSize(d.total)}`).join('\n')
    : undefined

  return (
    <article className={`db-card st-${status}`} data-session={session.id} onContextMenu={onMenu}>
      <header className="db-card-head">
        <span className={`db-dot ${dotTone(status)}`} title={statusTitle} />
        <div className="db-card-title">
          <b title={session.name}>{session.name}</b>
          <span className="db-card-sub" title={stats?.info.os ?? undefined}>
            <span className="mono">{address}</span>
            {stats?.info.os && <> · {stats.info.os}</>}
            {stats?.uptime != null && <span title="Время работы без перезагрузки"> · {formatUptime(stats.uptime)}</span>}
          </span>
        </div>
        <button className="btn xs" title={hasTab ? 'Перейти во вкладку с этим сервером' : 'Открыть терминал на этом сервере'} onClick={() => connect(session.id)}>
          <Icon name="term" />
          {hasTab ? 'Вкладка' : 'Подключить'}
        </button>
        <button className="icon-btn" title="Действия" onClick={onMenu}>
          <Icon name="more" />
        </button>
      </header>

      {server && <Notice server={server} />}

      <div className={`db-metrics${live ? '' : ' stale'}`}>
        <MetricTile
          title="Процессор"
          value={stats?.cpu ?? null}
          series={cpu}
          live={live}
          now={now}
          sub={live && stats?.info.cores ? `${stats.info.cores} ${plural(stats.info.cores, 'ядро', 'ядра', 'ядер')} · ${maxText(cpu)}` : maxText(cpu)}
        />
        <MetricTile
          title="Память"
          value={live && stats?.mem ? (memUsed / stats.mem.total) * 100 : null}
          series={mem}
          live={live}
          now={now}
          sub={live && stats?.mem ? formatPair(memUsed, stats.mem.total) : maxText(mem)}
        />
        <MetricTile
          title={root && root.mount !== '/' ? `Диск ${root.mount}` : 'Диск'}
          value={live && root ? diskPct(root) : null}
          series={disk}
          live={live}
          now={now}
          hint={diskHint}
          sub={
            live && root ? (
              <>
                своб. {formatSize(root.avail)}
                {otherDisks.length > 0 && <span className="db-more"> · ещё {otherDisks.length}</span>}
              </>
            ) : (
              maxText(disk)
            )
          }
        />
      </div>

      <footer className="db-card-foot">
        <span title="Средняя нагрузка за 1, 5 и 15 минут — среднее число задач в очереди. Больше числа ядер — сервер не успевает.">
          <span className="db-k">Нагрузка</span>
          {live && stats?.load ? stats.load.map((l) => formatDecimal(l)).join(' · ') : '—'}
        </span>
        <span className="db-net" title="Сеть: принято и отправлено в секунду, по всем интерфейсам">
          <Icon name="download" size={12} />
          {live ? formatRate(sumRate(stats, 'rx')) : '—'}
          <Icon name="upload" size={12} />
          {live ? formatRate(sumRate(stats, 'tx')) : '—'}
        </span>
      </footer>
    </article>
  )
}

function sumRate(stats: ServerStats | null, dir: 'rx' | 'tx'): number | null {
  if (!stats) return null
  const rates = stats.net.map((n) => (dir === 'rx' ? n.rxRate : n.txRate)).filter((v): v is number => v !== null)
  return rates.length ? rates.reduce((a, b) => a + b, 0) : null
}

// ---------- обзор ----------

interface Alert {
  sessionId: string
  text: string
}

/** Что требует внимания: мало места, память или процессор под завязку. */
function alertsOf(name: string, server: MonitorServer | undefined, sessionId: string): Alert[] {
  const stats = server?.status === 'online' ? server.stats : null
  if (!stats) return []
  const out: Alert[] = []
  for (const d of stats.disks) if (diskPct(d) >= 90) out.push({ sessionId, text: `${name}: диск ${d.mount} занят на ${Math.round(diskPct(d))} %` })
  if (stats.mem && stats.mem.total > 0) {
    const m = ((stats.mem.total - stats.mem.available) / stats.mem.total) * 100
    if (m >= 90) out.push({ sessionId, text: `${name}: память занята на ${Math.round(m)} %` })
  }
  if (stats.cpu !== null && stats.cpu >= 90) out.push({ sessionId, text: `${name}: процессор загружен на ${Math.round(stats.cpu)} %` })
  return out
}

function revealCard(sessionId: string): void {
  const el = document.querySelector<HTMLElement>(`.db-card[data-session="${CSS.escape(sessionId)}"]`)
  if (!el) return
  el.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  el.classList.remove('flash')
  void el.offsetWidth
  el.classList.add('flash')
}

function allSessions(): SessionNode[] {
  const out: SessionNode[] = []
  walk(getState().tree, (node) => {
    if (node.type === 'session') out.push(node)
  })
  return out
}

/** Меню «Добавить сервер»: сначала те, с которыми вы работали чаще, затем остальные по списку. */
function addMenu(x: number, y: number): void {
  const s = getState()
  const { servers } = s.settings.dashboard
  const full = servers.length >= LIMITS.dashboardServers
  const sessions = allSessions()
  const first = dashboardSuggestions(s, sessions.length)
  const rank = (id: string) => (first.includes(id) ? first.indexOf(id) : first.length)
  const ordered = sessions.map((node, i) => ({ node, i })).sort((a, b) => rank(a.node.id) - rank(b.node.id) || a.i - b.i)
  const items: MenuEntry[] = ordered.map(({ node }) => ({
    label: node.name,
    hint: node.host,
    checked: servers.includes(node.id),
    disabled: full && !servers.includes(node.id),
    onSelect: () => toggleDashboard(node.id)
  }))
  showMenu(x, y, items.length ? items : [{ label: 'Сессий пока нет', disabled: true, onSelect: () => undefined }])
}

/** Пока на обзоре никого нет: что это, как работает, и подсказки — с какими серверами вы работали. */
function Welcome({ onAdd }: { onAdd: (e: MouseEvent) => void }) {
  const tree = useApp((s) => s.tree)
  const suggested = useApp((s) => dashboardSuggestions(s, 6).join(','))
  const sessions = suggested ? suggested.split(',').map((id) => findSession(tree, id)).filter((n): n is SessionNode => n !== null) : []
  return (
    <div className="db-welcome">
      <span className="db-empty-ic">
        <Icon name="grid" size={22} />
      </span>
      <h3>Следите за серверами с одного экрана</h3>
      <p>Добавьте серверы — и здесь появятся их процессор, память и диски с графиками за час, 6 часов или сутки.</p>
      <button className="btn primary" onClick={onAdd}>
        <Icon name="plus" />
        Добавить сервер
      </button>
      {sessions.length > 0 && (
        <div className="db-suggest">
          <span className="db-suggest-label">Вы недавно работали с:</span>
          {sessions.map((node) => (
            <button key={node.id} className="db-chip" title={`Добавить «${node.name}» на обзор`} onClick={() => addToDashboard(node.id)}>
              <Icon name="plus" size={12} />
              {node.name}
            </button>
          ))}
        </div>
      )}
      <p className="db-how">
        <Icon name="shield" size={14} />
        <span>
          Termion собирает сведения только о серверах, которые вы добавили: через открытую вкладку, а если её нет — подключаясь в фоне сохранёнными
          ключами и паролями, ничего не спрашивая. Команды только читают (/proc, df). К остальным серверам Termion сам не подключается.
        </span>
      </p>
      <p className="db-how faint">Чтобы просто подключиться, дважды щёлкните по сессии в списке слева.</p>
    </div>
  )
}

export function Dashboard() {
  const tree = useApp((s) => s.tree)
  const range = useApp((s) => s.settings.dashboard.range)
  const ids = useApp(dashboardServers)
  const monitor = useApp((s) => s.monitor)
  const history = useApp((s) => s.monitorHistory)
  const now = useNow(20_000)

  const cards = ids.map((id) => ({ id, session: findSession(tree, id) })).filter((c): c is { id: string; session: SessionNode } => c.session !== null)

  const counts = { online: 0, offline: 0, login: 0 }
  const alerts: Alert[] = []
  for (const c of cards) {
    const st = monitor[c.id]?.status
    if (st === 'online') counts.online++
    else if (st === 'offline') counts.offline++
    else if (st === 'login') counts.login++
    alerts.push(...alertsOf(c.session.name, monitor[c.id], c.id))
  }

  const openAdd = (e: MouseEvent, alignRight = false) => {
    const r = e.currentTarget.getBoundingClientRect()
    addMenu(alignRight ? r.right - 240 : r.left, r.bottom + 4)
  }

  return (
    <div className="db">
      <div className="db-inner">
        <header className="db-head">
          <div className="db-heading">
            <h2>Обзор серверов</h2>
            {cards.length > 0 && (
              <div className="db-summary">
                <span>
                  <i className="db-dot ok" />
                  на связи {counts.online} из {cards.length}
                </span>
                {counts.offline > 0 && (
                  <span>
                    <i className="db-dot err" />
                    недоступно {counts.offline}
                  </span>
                )}
                {counts.login > 0 && (
                  <span>
                    <i className="db-dot warn" />
                    нужен вход {counts.login}
                  </span>
                )}
              </div>
            )}
          </div>
          {cards.length > 0 && (
            <div className="db-tools">
              <span className="seg" role="group" aria-label="Период графиков">
                {(Object.keys(RANGES) as DashboardRange[]).map((r) => (
                  <button key={r} className={range === r ? 'on' : ''} title={`Графики ${RANGES[r].title}`} onClick={() => setDashboard({ range: r })}>
                    {RANGES[r].label}
                  </button>
                ))}
              </span>
              <span className="db-tools-gap" />
              <button className="btn sm" title="Выбрать серверы для обзора" onClick={(e) => openAdd(e, true)}>
                <Icon name="plus" />
                Добавить сервер
              </button>
            </div>
          )}
        </header>

        {alerts.length > 0 && (
          <div className="db-alerts">
            {alerts.map((a) => (
              <button key={a.text} className="db-alert" onClick={() => revealCard(a.sessionId)}>
                <Icon name="warn" size={13} />
                {a.text}
              </button>
            ))}
          </div>
        )}

        {cards.length > 0 ? (
          <div className="db-grid">
            {cards.map((c, i) => (
              <ServerCard key={c.id} session={c.session} server={monitor[c.id]} history={history[c.id]} range={range} index={i} total={cards.length} now={now} />
            ))}
          </div>
        ) : (
          <Welcome onAdd={(e) => openAdd(e)} />
        )}

        {cards.length > 0 && (
          <footer className="db-foot">
            <Icon name="shield" size={13} />
            Сведения собираются только о добавленных серверах: через открытую вкладку или фоновым подключением с сохранёнными ключами и паролями,
            без вопросов. Команды только читают. Пока обзор не на экране — раз в минуту.
          </footer>
        )}
      </div>
    </div>
  )
}
