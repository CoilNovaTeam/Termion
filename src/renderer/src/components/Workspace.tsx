import { useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent, type WheelEvent } from 'react'
import { MARK_LABELS, markMap } from '@shared/marks'
import { findSession } from '@shared/tree'
import type { ServerMark } from '@shared/types'
import { fileTone } from '../editor/languages'
import * as editors from '../editor/registry'
import { currentFolderId } from '../hooks/useShortcuts'
import {
  activateTab,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  copyText,
  disconnectTab,
  duplicateTab,
  openDialog,
  openLocal,
  openSession,
  reconnect,
  showMenu
} from '../store/actions'
import { getState, isServices, isTerminal, isWeb, setState, useApp, type EditorTab, type MenuEntry, type ServicesTab, type Tab, type TerminalTab, type WebTab } from '../store/app'
import { loadFile, reloadFile, saveEditor, toggleWordWrap } from '../store/editors'
import { dashboardShown, showDashboard } from '../store/dashboard'
import { download, dropToTerminal, revealInTree, terminalDir } from '../store/files'
import { openServerPanel } from '../store/monitor'
import { closeSplit, SPLIT_MAX, splitRect, splitShown, splitWith, toggleBroadcast, unsplit } from '../store/split'
import * as terminals from '../terminal/registry'
import { Dashboard } from './Dashboard'
import { ServicesView } from './ServicesView'
import { openServices, refreshServices } from '../store/services'
import { webCommand } from '../store/web'
import { WebView } from './WebView'
import { Icon, Logo } from './Icon'
import { MacrosBar } from './MacrosBar'
import { newTabMenu, shellIcon } from './shells'

const dotClass = (state: TerminalTab['state']) =>
  state === 'connected' ? 'ok' : state === 'connecting' || state === 'authenticating' || state === 'idle' ? 'busy' : state === 'failed' ? 'err' : ''

function TabsBar({ home }: { home: boolean }) {
  const tabs = useApp((s) => s.tabs)
  const activeTabId = useApp((s) => s.activeTabId)
  const barRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (activeTabId) barRef.current?.querySelector(`[data-tab="${activeTabId}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTabId])

  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY
  }

  const tree = useApp((s) => s.tree)
  const marks = useMemo(() => markMap(tree), [tree])
  const badges = useApp((s) => s.badges)
  const split = useApp((s) => s.split)
  const ownerTitle = (tab: EditorTab | ServicesTab | WebTab) => tabs.find((t) => t.id === tab.ownerId)?.title ?? ''
  const markOf = (tab: Tab): ServerMark | undefined => (isTerminal(tab) && !tab.local ? marks.get(tab.sessionId) : undefined)

  /** «Показать рядом» и «Убрать из «рядом»» для вкладки-терминала. */
  const splitItems = (tab: TerminalTab): MenuEntry[] => {
    const s = getState()
    const active = s.tabs.find((t) => t.id === s.activeTabId)
    const shown = splitShown(s) ?? []
    const items: MenuEntry[] = []
    if (split?.ids.includes(tab.id)) items.push({ label: 'Убрать из терминалов рядом', icon: 'columns', onSelect: () => unsplit(tab.id) })
    else if (isTerminal(active) && active.id !== tab.id)
      items.push({
        label: `Показать рядом с «${active.title}»`,
        icon: 'columns',
        disabled: shown.length >= SPLIT_MAX,
        onSelect: () => splitWith(tab.id)
      })
    return items
  }
  // Подпись «на каком сервере» нужна, только когда открыто несколько терминалов.
  const severalServers = tabs.filter(isTerminal).length > 1

  const closeItems = (tab: Tab): MenuEntry[] => [
    { label: 'Закрыть', icon: 'x', hint: 'Ctrl+Shift+W', onSelect: () => closeTab(tab.id) },
    { label: 'Закрыть остальные', disabled: tabs.length < 2, onSelect: () => closeOtherTabs(tab.id) },
    { label: 'Закрыть все', onSelect: () => closeAllTabs() }
  ]

  const onMenu = (e: MouseEvent, tab: Tab) => {
    e.preventDefault()
    if (isTerminal(tab) && tab.local) {
      const live = tab.state === 'connected' || tab.state === 'connecting'
      showMenu(e.clientX, e.clientY, [
        { label: 'Перезапустить', icon: 'refresh', hint: 'Ctrl+Shift+R', onSelect: () => reconnect(tab.id) },
        { label: 'Завершить', icon: 'unplug', disabled: !live, onSelect: () => disconnectTab(tab.id) },
        { label: 'Дублировать вкладку', icon: 'duplicate', hint: 'Ctrl+Shift+D', onSelect: () => duplicateTab(tab.id) },
        ...splitItems(tab),
        'separator',
        ...closeItems(tab)
      ])
      return
    }
    if (isTerminal(tab)) {
      const live = tab.state === 'connected' || tab.state === 'connecting' || tab.state === 'authenticating'
      showMenu(e.clientX, e.clientY, [
        { label: 'Переподключиться', icon: 'refresh', hint: 'Ctrl+Shift+R', onSelect: () => reconnect(tab.id) },
        { label: 'Отключиться', icon: 'unplug', disabled: !live, onSelect: () => disconnectTab(tab.id) },
        { label: 'Дублировать вкладку', icon: 'duplicate', hint: 'Ctrl+Shift+D', onSelect: () => duplicateTab(tab.id) },
        {
          label: 'Сведения о сервере',
          icon: 'server',
          disabled: tab.state !== 'connected',
          onSelect: () => {
            activateTab(tab.id)
            openServerPanel()
          }
        },
        { label: 'Службы и Docker', icon: 'stack', disabled: tab.state !== 'connected', onSelect: () => openServices(tab.id) },
        { label: 'Веб-панель…', icon: 'browser', onSelect: () => openDialog({ type: 'web', sessionId: tab.sessionId }) },
        { label: 'Туннели…', icon: 'tunnel', onSelect: () => openDialog({ type: 'tunnels', sessionId: tab.sessionId }) },
        { label: 'Диагностика подключения…', icon: 'pulse', onSelect: () => openDialog({ type: 'diagnose', sessionId: tab.sessionId }) },
        ...splitItems(tab),
        'separator',
        ...closeItems(tab)
      ])
      return
    }
    if (isWeb(tab)) {
      showMenu(e.clientX, e.clientY, [
        { label: 'Обновить', icon: 'refresh', hint: 'F5', onSelect: () => webCommand(tab.id, 'reload') },
        { label: 'Дублировать вкладку', icon: 'duplicate', hint: 'Ctrl+Shift+D', onSelect: () => duplicateTab(tab.id) },
        { label: 'Копировать адрес', icon: 'copy', onSelect: () => copyText(tab.url, 'Адрес скопирован') },
        { label: 'Другие страницы сервера…', icon: 'browser', onSelect: () => openDialog({ type: 'web', sessionId: tab.sessionId }) },
        { label: 'Перейти к терминалу', icon: 'term', onSelect: () => activateTab(tab.ownerId) },
        'separator',
        ...closeItems(tab)
      ])
      return
    }
    if (isServices(tab)) {
      showMenu(e.clientX, e.clientY, [
        { label: 'Обновить', icon: 'refresh', hint: 'Ctrl+Shift+R', onSelect: () => refreshServices(tab.id) },
        { label: 'Перейти к терминалу', icon: 'term', onSelect: () => activateTab(tab.ownerId) },
        'separator',
        ...closeItems(tab)
      ])
      return
    }
    showMenu(e.clientX, e.clientY, [
      { label: 'Сохранить', icon: 'save', hint: 'Ctrl+S', disabled: !tab.dirty || tab.status !== 'ready', onSelect: () => void saveEditor(tab.id) },
      { label: 'Перечитать с сервера', icon: 'refresh', hint: 'Ctrl+Shift+R', disabled: tab.status === 'loading', onSelect: () => reloadFile(tab.id) },
      { label: 'Показать в дереве файлов', icon: 'target', onSelect: () => revealInTree(tab.id) },
      { label: 'Копировать путь', icon: 'copy', onSelect: () => copyText(tab.path, 'Путь скопирован') },
      'separator',
      ...closeItems(tab)
    ])
  }

  const closeButton = (tab: Tab, dirty: boolean) => (
    <button
      className={`tab-x${dirty ? ' dirty' : ''}`}
      title={dirty ? 'Есть несохранённые изменения. Закрыть (Ctrl+Shift+W)' : 'Закрыть (Ctrl+Shift+W)'}
      onClick={(e) => {
        e.stopPropagation()
        closeTab(tab.id)
      }}
    >
      {dirty && <span className="dot" />}
      <Icon name="x" size={12} />
    </button>
  )

  return (
    <div className="tabs" role="tablist" ref={barRef} onWheel={onWheel}>
      {home && (
        <div
          className={`tab is-home${activeTabId === null ? ' active' : ''}`}
          role="tab"
          aria-selected={activeTabId === null}
          title="Обзор серверов: нагрузка и заполнение (Ctrl+Tab — по кругу с вкладками)"
          onClick={showDashboard}
        >
          <span className="tab-ic">
            <Icon name="grid" />
          </span>
          <span className="tab-name">Обзор</span>
        </div>
      )}
      {tabs.map((tab) => {
        const active = tab.id === activeTabId
        const common = {
          'data-tab': tab.id,
          role: 'tab',
          'aria-selected': active,
          onMouseDown: (e: MouseEvent) => {
            if (e.button === 1) e.preventDefault()
          },
          onAuxClick: (e: MouseEvent) => {
            if (e.button === 1) closeTab(tab.id)
          },
          onClick: () => activateTab(tab.id),
          onContextMenu: (e: MouseEvent) => onMenu(e, tab)
        }
        if (isTerminal(tab)) {
          const look = tab.local ? shellIcon(tab.local.kind) : null
          const mark = markOf(tab)
          const tip = tab.local
            ? `${tab.local.name} — терминал компьютера\n${tab.local.path}`
            : `${mark ? `${MARK_LABELS[mark]} сервер · ` : ''}${tab.username}@${tab.host}:${tab.port}`
          const inSplit = !!split?.ids.includes(tab.id)
          return (
            <div
              key={tab.id}
              {...common}
              data-mark={mark}
              className={`tab is-term${tab.local ? ' is-local' : ''}${active ? ' active' : ''}${inSplit ? ' in-split' : ''}`}
              title={tip}
            >
              <span className={`tab-ic${look ? ` ${look.tone}` : ''}`}>
                <Icon name={look?.icon ?? 'term'} />
                <i className={dotClass(tab.state)} />
              </span>
              <span className="tab-name">{tab.title}</span>
              {inSplit && (
                <span className="tab-split" title="Показан рядом с другими терминалами">
                  <Icon name="columns" size={12} />
                </span>
              )}
              {badges[tab.id] && <span className="tab-badge" title="Здесь завершилась долгая команда" />}
              {closeButton(tab, false)}
            </div>
          )
        }
        const owner = ownerTitle(tab)
        if (isWeb(tab)) {
          return (
            <div key={tab.id} {...common} className={`tab is-web${active ? ' active' : ''}`} title={`${tab.title}\n${tab.url}\nчерез сервер «${owner}»`}>
              <span className="tab-ic ft-blue">
                <Icon name="browser" />
                {tab.loading && <i className="busy" />}
              </span>
              <span className="tab-name">{tab.title}</span>
              {severalServers && <span className="tab-sub">{owner}</span>}
              {closeButton(tab, false)}
            </div>
          )
        }
        if (isServices(tab)) {
          return (
            <div key={tab.id} {...common} className={`tab is-svc${active ? ' active' : ''}`} title={`Службы и Docker сервера «${owner}»`}>
              <span className="tab-ic ft-blue">
                <Icon name="stack" />
              </span>
              <span className="tab-name">{tab.title}</span>
              {closeButton(tab, false)}
            </div>
          )
        }
        return (
          <div key={tab.id} {...common} className={`tab is-file${active ? ' active' : ''}`} title={`${tab.path}\nна ${owner}`}>
            <span className={`tab-ic ft-${fileTone(tab.title)}`}>
              <Icon name="file" />
            </span>
            <span className="tab-name">{tab.title}</span>
            {severalServers && <span className="tab-sub">{owner}</span>}
            {closeButton(tab, tab.dirty)}
          </div>
        )
      })}
      <button
        className="tab-add"
        title="Новая вкладка: терминал компьютера или SSH-подключение"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          showMenu(r.left, r.bottom + 4, newTabMenu())
        }}
      >
        <Icon name="plus" />
      </button>
    </div>
  )
}

/** Поиск по выводу терминала (Ctrl+Shift+F): Enter — дальше, Shift+Enter — назад, Esc — закрыть. */
function TermSearch({ tabId }: { tabId: string }) {
  const [text, setText] = useState('')
  const [caseSensitive, setCase] = useState(false)
  const [regex, setRegex] = useState(false)
  const [result, setResult] = useState<{ index: number; count: number } | null>(null)
  const [bad, setBad] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const query = { text, caseSensitive, regex }

  useEffect(() => terminals.onSearchResults(tabId, (index, count) => setResult({ index, count })), [tabId])
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])
  useEffect(() => {
    if (!text) {
      terminals.clearSearch(tabId)
      setResult(null)
      setBad(false)
      return
    }
    if (regex) {
      try {
        new RegExp(text)
      } catch {
        setBad(true)
        setResult(null)
        return
      }
    }
    setBad(false)
    if (!terminals.find(tabId, { text, caseSensitive, regex }, false, true)) setResult({ index: -1, count: 0 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, caseSensitive, regex, tabId])

  const close = () => {
    terminals.clearSearch(tabId)
    setState({ termSearch: null })
    terminals.focus(tabId)
  }
  const step = (back: boolean) => {
    if (text && !bad) terminals.find(tabId, query, back)
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (e.key === 'Enter' || e.key === 'F3') {
      e.preventDefault()
      step(e.shiftKey)
    }
  }
  const count = bad ? 'ошибка в выражении' : !result || !text ? '' : result.count === 0 ? 'нет' : result.index < 0 ? `${result.count}+` : `${result.index + 1} из ${result.count}`

  return (
    <div className="tsearch" onMouseDown={(e) => e.stopPropagation()}>
      <Icon name="search" />
      <input ref={inputRef} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder="Найти в выводе" spellCheck={false} aria-label="Найти в выводе терминала" />
      <span className={`ts-count${bad || result?.count === 0 ? ' none' : ''}`}>{count}</span>
      <button className={`ts-opt${caseSensitive ? ' on' : ''}`} title="Учитывать регистр" aria-pressed={caseSensitive} onClick={() => setCase(!caseSensitive)}>
        Aa
      </button>
      <button className={`ts-opt mono${regex ? ' on' : ''}`} title="Регулярное выражение" aria-pressed={regex} onClick={() => setRegex(!regex)}>
        .*
      </button>
      <button className="ts-btn" title="Предыдущее (Shift+Enter)" onClick={() => step(true)}>
        <Icon name="up" size={14} />
      </button>
      <button className="ts-btn down" title="Следующее (Enter)" onClick={() => step(false)}>
        <Icon name="up" size={14} />
      </button>
      <button className="ts-btn" title="Закрыть (Esc)" onClick={close}>
        <Icon name="x" size={14} />
      </button>
    </div>
  )
}

interface TerminalViewProps {
  tab: TerminalTab
  /** Видна на экране (одна или в раскладке рядом). */
  visible: boolean
  /** Активная вкладка (в раскладке — та, где сейчас ввод). */
  focused: boolean
  mark: ServerMark | undefined
  /** Место в раскладке «рядом»; нет — на весь экран. */
  rect?: CSSProperties
  broadcast: boolean
}

function TerminalView({ tab, visible, focused, mark, rect, broadcast }: TerminalViewProps) {
  const ref = useRef<HTMLDivElement>(null)
  const search = useApp((s) => s.termSearch === tab.id)
  const [dropping, setDropping] = useState(false)
  const tabId = tab.id
  const inSplit = !!rect

  useEffect(() => {
    if (ref.current) terminals.attach(tabId, ref.current)
  }, [tabId])
  useEffect(() => {
    if (focused && visible) terminals.activate(tabId)
  }, [focused, visible, tabId])

  const canDrop = !tab.local && tab.state === 'connected'
  const isFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files')
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!isFiles(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = canDrop ? 'copy' : 'none'
    if (!dropping) setDropping(true)
  }
  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
  }
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!isFiles(e)) return
    e.preventDefault()
    setDropping(false)
    if (canDrop) void dropToTerminal(tabId, e.dataTransfer.files)
  }

  const dir = dropping && canDrop ? terminalDir(tabId) : null
  return (
    <div
      className={`term-view${visible ? ' active' : ''}${inSplit ? ' in-split' : ''}${inSplit && focused ? ' focused' : ''}${broadcast ? ' broadcast' : ''}`}
      data-mark={mark}
      style={rect}
      onMouseDown={() => {
        if (inSplit && !focused) activateTab(tabId)
      }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {inSplit && (
        <div className="split-head">
          <i className={`st-dot ${dotClass(tab.state)}`} />
          <span className="sh-name">{tab.title}</span>
          {mark && <span className={`mk-badge mk-${mark}`}>{MARK_LABELS[mark]}</span>}
          {broadcast && (
            <span className="sh-cast" title="Ввод идёт во все терминалы рядом">
              <Icon name="broadcast" size={13} />
            </span>
          )}
          <button className="sh-x" title="Убрать из терминалов рядом" onClick={() => unsplit(tabId)}>
            <Icon name="x" size={12} />
          </button>
        </div>
      )}
      <div className="term-slot" ref={ref} />
      {!tab.local && tab.state === 'failed' && (
        <div className="term-fail" role="status">
          <Icon name="warn" size={14} />
          <span>Не удалось подключиться</span>
          <button className="btn xs" onClick={() => reconnect(tabId)} title="Enter в терминале — то же самое">
            <Icon name="refresh" />
            Ещё раз
          </button>
          <button className="btn xs primary" onClick={() => openDialog({ type: 'diagnose', sessionId: tab.sessionId })}>
            <Icon name="pulse" />
            Диагностика
          </button>
        </div>
      )}
      {search && <TermSearch tabId={tabId} />}
      {mark && <div className="term-frame" />}
      {dropping && (
        <div className={`term-drop${canDrop ? '' : ' off'}`}>
          <Icon name={canDrop ? 'upload' : 'warn'} size={22} />
          <b>{canDrop ? 'Отпустите, чтобы загрузить на сервер' : tab.local ? 'Файлы загружаются только на сервер' : 'Нет подключения к серверу'}</b>
          {canDrop && <span className="mono">{dir ?? 'в домашнюю папку'}</span>}
        </div>
      )}
    </div>
  )
}

/** Полоса над терминалами рядом: сколько их, ввод во все, разъединить. */
function SplitBar({ count, broadcast }: { count: number; broadcast: boolean }) {
  return (
    <div className={`split-bar${broadcast ? ' casting' : ''}`}>
      <Icon name="columns" />
      <span>Терминалы рядом · {count}</span>
      <button className={`btn xs${broadcast ? ' cast-on' : ''}`} aria-pressed={broadcast} onClick={toggleBroadcast} title="Всё, что вы набираете, уходит во все терминалы рядом">
        <Icon name="broadcast" />
        {broadcast ? 'Ввод во все: включён' : 'Ввод во все'}
      </button>
      <button className="btn xs" onClick={closeSplit} title="Каждый терминал снова на весь экран">
        Разъединить
      </button>
    </div>
  )
}

function EditorView({ tab, active }: { tab: EditorTab; active: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const owner = useApp((s) => s.tabs.find((t) => t.id === tab.ownerId)?.title)
  const wrap = useApp((s) => s.settings.editor.wordWrap)

  useEffect(() => {
    if (ref.current) editors.attach(tab.id, ref.current)
  }, [tab.id])

  const firstLoad = tab.status === 'loading' && !tab.meta
  return (
    <div className={`editor-view${active ? ' active' : ''}`}>
      <div className="ed-bar">
        <div className="ed-path">
          <span className={`ft-${fileTone(tab.title)}`}>
            <Icon name="file" />
          </span>
          <span className="mono" title={tab.path}>
            {tab.path}
          </span>
          {owner && <span className="ed-on">на {owner}</span>}
        </div>
        <div className="ed-actions" hidden={tab.status === 'error'}>
          <span className="ed-lang">{tab.language.label}</span>
          <button className={`icon-btn${wrap ? ' on' : ''}`} title="Перенос длинных строк (Alt+Z)" onClick={toggleWordWrap}>
            <Icon name="wrap" />
          </button>
          <button className="btn sm" title="Перечитать файл с сервера (Ctrl+Shift+R)" disabled={tab.status === 'loading'} onClick={() => reloadFile(tab.id)}>
            <Icon name="refresh" className={tab.status === 'loading' && !firstLoad ? 'spin' : undefined} />
            Перечитать
          </button>
          <button className="btn sm primary" disabled={!tab.dirty || tab.saving || tab.status !== 'ready'} onClick={() => void saveEditor(tab.id)}>
            <Icon name="save" />
            {tab.saving ? 'Сохранение…' : 'Сохранить'}
            <kbd>Ctrl S</kbd>
          </button>
        </div>
      </div>
      <div className="ed-body" ref={ref} />
      {firstLoad && (
        <div className="ed-overlay">
          <Icon name="refresh" className="spin" />
          <span>Загрузка файла…</span>
        </div>
      )}
      {tab.status === 'error' && (
        <div className="ed-overlay error">
          <span className="ed-ov-ic">
            <Icon name={tab.problem ? 'file' : 'warn'} size={22} />
          </span>
          <p>{tab.error}</p>
          <div className="ep-actions">
            {tab.problem ? (
              <button className="btn sm primary" onClick={() => void download(tab.ownerId, [tab.path])}>
                <Icon name="download" />
                Скачать на компьютер
              </button>
            ) : (
              <button className="btn sm primary" onClick={() => void loadFile(tab.id)}>
                <Icon name="refresh" />
                Повторить
              </button>
            )}
            <button className="btn sm" onClick={() => closeTab(tab.id)}>
              Закрыть вкладку
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function EmptyState() {
  const hasSessions = useApp((s) => s.tree.length > 0)
  const selected = useApp((s) => (s.selectedId ? findSession(s.tree, s.selectedId) : null))
  const hasShells = useApp((s) => s.shells.length > 0)
  return (
    <div className="empty">
      <Logo size={46} />
      <h2>Termion</h2>
      <p>{hasSessions ? 'Дважды щёлкните по сессии слева, чтобы подключиться.' : 'Создайте первую сессию — и подключайтесь в один клик.'}</p>
      <div className="empty-actions">
        <button className="btn primary" onClick={() => openDialog({ type: 'session', editId: null, parentId: currentFolderId() })}>
          <Icon name="plus" />
          Новая сессия
        </button>
        {hasShells && (
          <button className="btn" onClick={() => openLocal()}>
            <Icon name="term" />
            Терминал компьютера
          </button>
        )}
        {selected && (
          <button className="btn" onClick={() => openSession(selected.id)}>
            <Icon name="plug" />
            Подключить «{selected.name}»
          </button>
        )}
      </div>
      <div className="empty-keys">
        <span>
          <kbd>Ctrl K</kbd> поиск
        </span>
        <span>
          <kbd>Ctrl Shift N</kbd> новая сессия
        </span>
        <span>
          <kbd>Ctrl Shift T</kbd> терминал компьютера
        </span>
        <span>
          <kbd>Ctrl Tab</kbd> следующая вкладка
        </span>
        <span>
          <kbd>Ctrl S</kbd> сохранить файл
        </span>
        <span>
          <kbd>Ctrl ,</kbd> настройки
        </span>
      </div>
    </div>
  )
}

export function Workspace() {
  const tabs = useApp((s) => s.tabs)
  const activeTabId = useApp((s) => s.activeTabId)
  // Вкладка «Обзор» есть, когда обзор включён и есть хотя бы одна сессия.
  const home = useApp((s) => s.settings.dashboard.enabled && s.tree.length > 0)
  const dashboard = useApp(dashboardShown)
  const tree = useApp((s) => s.tree)
  const marks = useMemo(() => markMap(tree), [tree])
  const shown = useApp((s) => splitShown(s))
  const broadcast = useApp((s) => !!s.split?.broadcast)
  return (
    <main className="workspace">
      {(tabs.length > 0 || home) && <TabsBar home={home} />}
      {shown && <SplitBar count={shown.length} broadcast={broadcast} />}
      <div className={`pane${shown ? ' split' : ''}`}>
        {tabs.map((tab) => {
          if (isServices(tab)) return <ServicesView key={tab.id} tab={tab} active={tab.id === activeTabId} />
          if (isWeb(tab)) return <WebView key={tab.id} tab={tab} active={tab.id === activeTabId} />
          if (!isTerminal(tab)) return <EditorView key={tab.id} tab={tab} active={tab.id === activeTabId} />
          const at = shown ? shown.indexOf(tab.id) : -1
          return (
            <TerminalView
              key={tab.id}
              tab={tab}
              visible={at >= 0 || tab.id === activeTabId}
              focused={tab.id === activeTabId}
              mark={tab.local ? undefined : marks.get(tab.sessionId)}
              rect={shown && at >= 0 ? splitRect(at, shown.length) : undefined}
              broadcast={!!shown && at >= 0 && broadcast}
            />
          )
        })}
        {activeTabId === null && (dashboard ? <Dashboard /> : <EmptyState />)}
      </div>
      <MacrosBar />
    </main>
  )
}
