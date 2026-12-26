import type { MouseEvent } from 'react'
import { MARK_LABELS, nodeMark } from '@shared/marks'
import { findSession } from '@shared/tree'
import type { EolId, LocalShell, TextEncodingId } from '@shared/types'
import * as editors from '../editor/registry'
import { openDialog, showMenu } from '../store/actions'
import { isEditor, isLocal, isServices, isTerminal, isWeb, useApp, type EditorTab, type ServicesTab, type TerminalTab, type WebTab } from '../store/app'
import { dashboardShown } from '../store/dashboard'
import { setFormat } from '../store/editors'
import { filesRootLabel } from './FilesPanel'
import { Icon } from './Icon'
import { MarkDot } from './marks'
import { ServerMeters } from './ServerPanel'

const STATE_TEXT: Record<TerminalTab['state'], string> = {
  idle: 'Подготовка…',
  connecting: 'Подключение…',
  authenticating: 'Вход…',
  connected: 'Подключено',
  closed: 'Отключено',
  failed: 'Ошибка подключения'
}

const dot = (state: TerminalTab['state']) =>
  state === 'connected' ? 'ok' : state === 'failed' ? 'err' : state === 'closed' ? '' : 'busy'

const ENCODINGS: [TextEncodingId, string, string][] = [
  ['utf8', 'UTF-8', 'UTF-8'],
  ['utf8-bom', 'UTF-8 с BOM', 'UTF-8 BOM'],
  ['cp1251', 'Windows-1251 (кириллица)', 'Windows-1251']
]

const EOLS: [EolId, string][] = [
  ['lf', 'LF — Linux, macOS'],
  ['crlf', 'CRLF — Windows']
]

function EditorStatus({ tab }: { tab: EditorTab }) {
  const owner = useApp((s) => s.tabs.find((t) => t.id === tab.ownerId)?.title)
  const ready = tab.status === 'ready'

  const menuAt = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return { x: r.left, y: r.top - 4 }
  }
  const encodingMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const { x, y } = menuAt(e)
    showMenu(
      x,
      y,
      ENCODINGS.map(([id, label]) => ({ label, checked: tab.encoding === id, onSelect: () => setFormat(tab.id, { encoding: id }) }))
    )
  }
  const eolMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const { x, y } = menuAt(e)
    showMenu(
      x,
      y,
      EOLS.map(([id, label]) => ({ label, checked: tab.eol === id, onSelect: () => setFormat(tab.id, { eol: id }) }))
    )
  }

  return (
    <footer className="status">
      <span className="st st-path" title={tab.path}>
        <Icon name="file" />
        <span className="mono">{tab.path}</span>
      </span>
      {owner && <span className="st">на {owner}</span>}
      {ready &&
        (tab.saving ? (
          <span className="st">Сохранение…</span>
        ) : tab.dirty ? (
          <span className="st st-warn">● Не сохранено</span>
        ) : (
          <span className="st">
            <Icon name="check" />
            Сохранено
          </span>
        ))}
      {ready && (
        <div className="st-right">
          <button className="st st-btn" title="Перейти к строке (Ctrl+G)" onClick={() => editors.gotoLine(tab.id)}>
            Стр {tab.line}, стлб {tab.col}
          </button>
          <span className="st">{tab.language.label}</span>
          <button className="st st-btn" title="Кодировка, в которой файл будет сохранён" onClick={encodingMenu}>
            {ENCODINGS.find(([id]) => id === tab.encoding)?.[2]}
          </button>
          <button className="st st-btn" title="Окончания строк" onClick={eolMenu}>
            {tab.eol.toUpperCase()}
          </button>
          <span className="st">Строк: {tab.lines.toLocaleString('ru-RU')}</span>
        </div>
      )}
    </footer>
  )
}

const LOCAL_STATE_TEXT: Record<TerminalTab['state'], string> = {
  idle: 'Подготовка…',
  connecting: 'Запуск…',
  authenticating: 'Запуск…',
  connected: 'Работает',
  closed: 'Завершён',
  failed: 'Не запустился'
}

function LocalStatus({ tab }: { tab: TerminalTab & { local: LocalShell } }) {
  return (
    <footer className="status">
      <span className="st">
        <i className={`st-dot ${dot(tab.state)}`} />
        {LOCAL_STATE_TEXT[tab.state]}
      </span>
      <span className="st">
        <Icon name="term" />
        Терминал компьютера · {tab.local.name}
      </span>
      <span className="st st-path mono" title={tab.local.path}>
        {tab.local.path}
      </span>
      <div className="st-right">
        {tab.cols > 0 && (
          <span className="st mono">
            {tab.cols}×{tab.rows}
          </span>
        )}
      </div>
    </footer>
  )
}

/** Кнопка туннелей: сколько работает из настроенных; щелчок — окно туннелей. */
function TunnelsButton({ tab }: { tab: TerminalTab }) {
  const total = useApp((s) => findSession(s.tree, tab.sessionId)?.tunnels?.length ?? 0)
  const statuses = useApp((s) => (tab.connId ? s.tunnels[tab.connId] : undefined))
  const on = statuses ? Object.values(statuses).filter((t) => t.state === 'on').length : 0
  const failed = statuses ? Object.values(statuses).some((t) => t.state === 'error') : false
  // Туннелей ещё нет — только значок: он подсказывает, где их завести, и не занимает место.
  if (!total && !on)
    return (
      <button className="st st-btn st-quiet" title="Туннели: пробросить порт через этот сервер" aria-label="Туннели" onClick={() => openDialog({ type: 'tunnels', sessionId: tab.sessionId })}>
        <Icon name="tunnel" />
      </button>
    )
  return (
    <button
      className={`st st-btn${failed ? ' st-err' : on ? ' st-on' : ''}`}
      title={failed ? 'Туннель не запустился — откройте, чтобы увидеть причину' : 'Туннели этого сервера'}
      onClick={() => openDialog({ type: 'tunnels', sessionId: tab.sessionId })}
    >
      <Icon name="tunnel" />
      Туннели {on}/{total}
    </button>
  )
}

/** Маршрут подключения вкладки: через прокси или через другой сервер. */
function RouteChip({ tab }: { tab: TerminalTab }) {
  const label = useApp((s) => {
    const via = tab.via
    if (!via) return null
    if (via.type === 'proxy') return s.proxies.find((p) => p.id === via.proxyId)?.name ?? 'удалённый прокси'
    return findSession(s.tree, via.sessionId)?.name ?? 'удалённый сервер'
  })
  const fallback = tab.state === 'connected' && !!tab.info?.fallback
  if (fallback && !tab.via) {
    return (
      <span className="st st-fallback" title="Основной путь не сработал — подключились напрямую (запасной путь из настроек сессии)">
        <Icon name="refresh" />
        запасной путь: напрямую
      </span>
    )
  }
  if (!tab.via || !label) return null
  const proxy = tab.via.type === 'proxy'
  if (fallback) {
    return (
      <span className="st st-fallback" title="Основной путь не сработал — подключились запасным из настроек сессии">
        <Icon name={proxy ? 'globe' : 'server'} />
        запасной путь: через «{label}»
      </span>
    )
  }
  return proxy ? (
    <button className="st st-btn" title="Подключение идёт через прокси — открыть список прокси" onClick={() => openDialog({ type: 'proxies' })}>
      <Icon name="globe" />
      через «{label}»
    </button>
  ) : (
    <span className="st" title="Подключение идёт через промежуточный сервер (как ssh -J)">
      <Icon name="server" />
      через «{label}»
    </span>
  )
}

function TerminalStatus({ tab }: { tab: TerminalTab }) {
  const sessions = useApp((s) => s.tabs.filter((t) => isTerminal(t) && !t.local && t.state === 'connected').length)
  const filesRoot = useApp((s) => filesRootLabel(s.files[tab.id]))
  const meters = useApp((s) => s.settings.monitor.statusBar)
  const mark = useApp((s) => nodeMark(s.tree, tab.sessionId))
  const target = `${tab.username}@${tab.host.includes(':') ? `[${tab.host}]` : tab.host}:${tab.port}`
  return (
    <footer className="status">
      {mark && (
        <span className={`st st-mark mk-badge mk-${mark}`} title="Метка сервера — меняется в настройках сессии или папки">
          <MarkDot mark={mark} />
          {MARK_LABELS[mark]} сервер
        </span>
      )}
      <span className="st">
        <i className={`st-dot ${dot(tab.state)}`} />
        {STATE_TEXT[tab.state]}
      </span>
      <span className="st mono">{target}</span>
      <RouteChip tab={tab} />
      {tab.info && (
        <>
          <span className="st" title={`Вход: ${tab.info.authMethod}`}>
            <Icon name={tab.auth === 'password' ? 'lock' : tab.auth === 'agent' ? 'agent' : 'key'} />
            {tab.info.authMethod}
          </span>
          <span className="st" title={`Ключ сервера ${tab.info.hostKeyType} ${tab.info.fingerprint}`}>
            <Icon name="shield" />
            {tab.info.hostKeyType}
          </span>
        </>
      )}
      <div className="st-right">
        <TunnelsButton tab={tab} />
        {sessions > 1 && <span className="st">Подключений: {sessions}</span>}
        {tab.state === 'connected' && meters && tab.connId && <ServerMeters connId={tab.connId} />}
        {tab.state === 'connected' && filesRoot && (
          <span className="st st-path" title="Папка в дереве файлов">
            <Icon name="folder" />
            <span className="mono">{filesRoot}</span>
          </span>
        )}
        {tab.cols > 0 && (
          <span className="st mono">
            {tab.cols}×{tab.rows}
          </span>
        )}
      </div>
    </footer>
  )
}

/** Службы: чей сервер и есть ли подключение. */
function ServicesStatus({ tab }: { tab: ServicesTab }) {
  const owner = useApp((s) => s.tabs.find((t): t is TerminalTab => t.id === tab.ownerId && t.kind === 'terminal'))
  const mark = useApp((s) => (owner ? nodeMark(s.tree, owner.sessionId) : null))
  return (
    <footer className="status">
      {mark && (
        <span className={`st st-mark mk-badge mk-${mark}`}>
          <MarkDot mark={mark} />
          {MARK_LABELS[mark]} сервер
        </span>
      )}
      <span className="st">
        <Icon name="stack" />
        Службы и Docker
      </span>
      {owner && (
        <>
          <span className="st">
            <i className={`st-dot ${dot(owner.state)}`} />
            {STATE_TEXT[owner.state]}
          </span>
          <span className="st mono">
            {owner.username}@{owner.host}:{owner.port}
          </span>
        </>
      )}
      <span className="st faint">Щелчок по строке — журнал · действия с правами администратора · список обновляется сам</span>
    </footer>
  )
}

/** Веб-панель: через какой сервер открыта страница и есть ли подключение. */
function WebStatus({ tab }: { tab: WebTab }) {
  const owner = useApp((s) => s.tabs.find((t): t is TerminalTab => t.id === tab.ownerId && t.kind === 'terminal'))
  const mark = useApp((s) => (owner ? nodeMark(s.tree, owner.sessionId) : null))
  return (
    <footer className="status">
      {mark && (
        <span className={`st st-mark mk-badge mk-${mark}`}>
          <MarkDot mark={mark} />
          {MARK_LABELS[mark]} сервер
        </span>
      )}
      <span className="st">
        <Icon name="browser" />
        Веб-панель
      </span>
      {owner && (
        <>
          <span className="st">
            <i className={`st-dot ${dot(owner.state)}`} />
            {STATE_TEXT[owner.state]}
          </span>
          <span className="st mono" title="Все запросы страницы идут через это подключение">
            через {owner.username}@{owner.host}:{owner.port}
          </span>
        </>
      )}
      <span className="st faint">127.0.0.1 и localhost здесь — это сам сервер · Ctrl+Shift+F — найти на странице · Ctrl+колесо — масштаб</span>
    </footer>
  )
}

export function StatusBar() {
  const tab = useApp((s) => s.tabs.find((t) => t.id === s.activeTabId))
  const dashboard = useApp(dashboardShown)
  if (isEditor(tab)) return <EditorStatus tab={tab} />
  if (isServices(tab)) return <ServicesStatus tab={tab} />
  if (isWeb(tab)) return <WebStatus tab={tab} />
  if (isLocal(tab)) return <LocalStatus tab={tab} />
  if (isTerminal(tab)) return <TerminalStatus tab={tab} />
  if (dashboard) {
    return (
      <footer className="status">
        <span className="st">
          <Icon name="grid" />
          Обзор серверов
        </span>
        <span className="st faint">Обновляется каждые 5 секунд · двойной щелчок по сессии в списке — подключиться</span>
      </footer>
    )
  }
  return (
    <footer className="status">
      <span className="st">
        <Icon name="info" />
        Нет открытых вкладок — дважды щёлкните по сессии в списке
      </span>
    </footer>
  )
}
