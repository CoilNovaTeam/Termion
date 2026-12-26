// Палитра команд (Ctrl+P): вкладки, сессии, недавние файлы, макросы и действия в одном
// списке с поиском. Здесь — сбор пунктов и подбор по запросу, окно — в CommandPalette.

import { MARK_LABELS, markMap } from '@shared/marks'
import { baseName, parentPath } from '@shared/remotePath'
import { THEME_IDS, THEMES } from '@shared/themes'
import { locate, walk } from '@shared/tree'
import type { ThemeChoice } from '@shared/types'
import type { IconName } from '../components/Icon'
import { activateTab, closeTab, duplicateTab, openDialog, openLocal, openSession, reconnect, terminalTab, toast, updateSettings } from './actions'
import { startImport } from './transfer'
import { openServices, refreshServices } from './services'
import { getState, isEditor, isServices, isTerminal, isWeb, setState, useApp, type AppState, type TerminalTab } from './app'
import { openWebLink, webCommand } from './web'
import { webLabel } from '@shared/web'
import { showDashboard } from './dashboard'
import { openFile, reloadFile } from './editors'
import { macroTarget, macrosFor, runMacro } from './macros'
import { openServerPanel } from './monitor'
import { closeSplit, splitShown, splitWith, toggleBroadcast } from './split'

export type PaletteGroup = 'Вкладки' | 'Недавние файлы' | 'Сессии' | 'Веб-панели' | 'Макросы' | 'Действия' | 'Тема'

export interface PaletteItem {
  id: string
  group: PaletteGroup
  icon: IconName
  label: string
  sub?: string
  hint?: string
  /** Дополнительный текст для поиска (адрес сервера, путь). */
  keywords?: string
  run(): void
}

export function openPalette(): void {
  const s = getState()
  if (s.dialog || s.prompts.length) return
  setState({ palette: true, menu: null })
}

export function closePalette(): void {
  setState({ palette: false })
}

/** Открыть недавний файл: в подключённой вкладке его сервера, иначе — подключиться и открыть. */
function openRecent(sessionId: string, path: string): void {
  const s = getState()
  const live = s.tabs.find((t): t is TerminalTab => isTerminal(t) && t.sessionId === sessionId && t.state === 'connected')
  if (live) {
    openFile(live.id, path)
    return
  }
  const tabId = openSession(sessionId)
  if (!tabId) return
  toast(`Подключаемся, затем откроется ${baseName(path)}`, 'info', 2500)
  const stop = useApp.subscribe((st) => {
    const tab = st.tabs.find((t) => t.id === tabId)
    if (!isTerminal(tab) || tab.state === 'failed' || tab.state === 'closed') return stop()
    if (tab.state === 'connected') {
      stop()
      openFile(tabId, path)
    }
  })
}

export function paletteItems(s: AppState): PaletteItem[] {
  const items: PaletteItem[] = []
  const marks = markMap(s.tree)
  const active = s.tabs.find((t) => t.id === s.activeTabId)
  const target = macroTarget(s)

  // Вкладки
  for (const t of s.tabs) {
    if (isTerminal(t)) {
      const mark = t.local ? undefined : marks.get(t.sessionId)
      items.push({
        id: `tab:${t.id}`,
        group: 'Вкладки',
        icon: t.local ? 'term' : 'server',
        label: t.title,
        sub: t.local ? 'терминал компьютера' : `${t.username}@${t.host}${mark ? ` · ${MARK_LABELS[mark].toLowerCase()}` : ''}`,
        hint: t.id === s.activeTabId ? 'сейчас' : undefined,
        keywords: t.local ? t.local.name : t.host,
        run: () => activateTab(t.id)
      })
    } else if (isWeb(t)) {
      const owner = terminalTab(t.ownerId)
      items.push({
        id: `tab:${t.id}`,
        group: 'Вкладки',
        icon: 'browser',
        label: t.title,
        sub: `${webLabel(t.url)}${owner ? ` · ${owner.title}` : ''}`,
        hint: t.id === s.activeTabId ? 'сейчас' : undefined,
        keywords: t.url,
        run: () => activateTab(t.id)
      })
    } else if (isServices(t)) {
      items.push({
        id: `tab:${t.id}`,
        group: 'Вкладки',
        icon: 'stack',
        label: t.title,
        sub: 'службы и Docker',
        hint: t.id === s.activeTabId ? 'сейчас' : undefined,
        run: () => activateTab(t.id)
      })
    } else {
      const owner = terminalTab(t.ownerId)
      items.push({
        id: `tab:${t.id}`,
        group: 'Вкладки',
        icon: 'file',
        label: t.title,
        sub: `${parentPath(t.path)}${owner ? ` · ${owner.title}` : ''}`,
        hint: t.dirty ? 'не сохранён' : t.id === s.activeTabId ? 'сейчас' : undefined,
        keywords: t.path,
        run: () => activateTab(t.id)
      })
    }
  }

  // Недавние файлы
  for (const f of s.recentFiles) {
    const found = locate(s.tree, f.sessionId)
    if (!found || found.node.type !== 'session') continue
    const session = found.node
    items.push({
      id: `file:${f.sessionId}:${f.path}`,
      group: 'Недавние файлы',
      icon: 'file',
      label: baseName(f.path),
      sub: `${parentPath(f.path)} · ${session.name}`,
      keywords: `${f.path} ${session.name}`,
      run: () => openRecent(f.sessionId, f.path)
    })
  }

  // Сессии (уже открытые — переход к вкладке)
  walk(s.tree, (node) => {
    if (node.type !== 'session') return
    const where = locate(s.tree, node.id)?.ancestors.map((a) => a.name).join(' / ')
    const mark = marks.get(node.id)
    const open = s.tabs.find((t): t is TerminalTab => isTerminal(t) && t.sessionId === node.id)
    items.push({
      id: `session:${node.id}`,
      group: 'Сессии',
      icon: 'server',
      label: node.name,
      sub: [`${node.username}@${node.host}`, where, mark ? MARK_LABELS[mark].toLowerCase() : ''].filter(Boolean).join(' · '),
      hint: open ? 'открыта' : 'подключиться',
      keywords: `${node.host} ${node.username} ${where ?? ''}`,
      run: () => (open ? activateTab(open.id) : void openSession(node.id))
    })
  })

  // Сохранённые веб-панели серверов
  walk(s.tree, (node) => {
    if (node.type !== 'session' || !node.web) return
    for (const link of node.web) {
      items.push({
        id: `web:${node.id}:${link.id}`,
        group: 'Веб-панели',
        icon: 'browser',
        label: link.name,
        sub: `${node.name} · ${webLabel(link.url)}`,
        keywords: `${node.name} ${node.host} ${link.url}`,
        run: () => openWebLink(node.id, link)
      })
    }
  })

  // Макросы, видимые в активной вкладке
  for (const m of macrosFor(target, s)) {
    items.push({
      id: `macro:${m.id}`,
      group: 'Макросы',
      icon: 'bolt',
      label: m.name,
      sub: m.commands.split('\n')[0],
      hint: m.hotkey || undefined,
      keywords: m.commands,
      run: () => void runMacro(m.id)
    })
  }

  // Действия
  const act = (id: string, icon: IconName, label: string, run: () => void, hint?: string, sub?: string) =>
    items.push({ id: `act:${id}`, group: 'Действия', icon, label, run, hint, sub })
  act('new-session', 'plus', 'Новая сессия', () => openDialog({ type: 'session', editId: null, parentId: null }), 'Ctrl+Shift+N')
  act('new-folder', 'folderPlus', 'Новая папка', () => openDialog({ type: 'folder', editId: null, parentId: null }))
  if (s.shells.length) act('local', 'term', 'Терминал компьютера', () => openLocal(), 'Ctrl+Shift+T')
  act('new-macro', 'bolt', 'Новый макрос', () => openDialog({ type: 'macro', editId: null }))
  act('proxies', 'globe', 'Прокси', () => openDialog({ type: 'proxies' }), undefined, 'для серверов, к которым не подключиться напрямую')
  if (s.tree.length) act('proxy-create', 'globe', 'Создать прокси на сервере…', () => openDialog({ type: 'proxy-create', sessionId: null }))
  if (s.settings.dashboard.enabled && s.tree.length) act('dashboard', 'grid', 'Обзор серверов', showDashboard)
  act('settings', 'gear', 'Настройки', () => openDialog({ type: 'settings' }), 'Ctrl+,')
  act('export', 'upload', 'Выгрузить данные в файл…', () => openDialog({ type: 'export' }), undefined, 'сессии, макросы, прокси, настройки — для другого компьютера')
  act('import', 'download', 'Загрузить данные из файла…', () => void startImport(), undefined, 'из файла .termion')
  act('hotkeys', 'keyboard', 'Горячие клавиши', () => openDialog({ type: 'hotkeys' }), 'F1')
  if (active) {
    if (isWeb(active)) {
      act('reconnect', 'refresh', 'Обновить страницу', () => webCommand(active.id, 'reload'), 'F5')
      act('web-find', 'search', 'Найти на странице', () => webCommand(active.id, 'find'), 'Ctrl+Shift+F')
      act('web-address', 'edit', 'Перейти по адресу…', () => webCommand(active.id, 'address'), 'Ctrl+L')
      act('duplicate', 'duplicate', 'Дублировать вкладку', () => duplicateTab(active.id), 'Ctrl+Shift+D')
      act('web-more', 'browser', 'Другие страницы сервера…', () => openDialog({ type: 'web', sessionId: active.sessionId }))
    } else if (isServices(active)) act('reconnect', 'refresh', 'Обновить список служб', () => refreshServices(active.id), 'Ctrl+Shift+R')
    else act('reconnect', 'refresh', isEditor(active) ? 'Перечитать файл с сервера' : 'Переподключиться', () => (isEditor(active) ? reloadFile(active.id) : reconnect(active.id)), 'Ctrl+Shift+R')
    act('close', 'x', 'Закрыть вкладку', () => closeTab(active.id), 'Ctrl+Shift+W')
  }
  if (isTerminal(active)) {
    act('find', 'search', 'Найти в выводе терминала', () => setState({ termSearch: active.id }), 'Ctrl+Shift+F')
    act('duplicate', 'duplicate', 'Дублировать вкладку', () => duplicateTab(active.id), 'Ctrl+Shift+D')
    if (!active.local) {
      if (active.state === 'connected') act('services', 'stack', 'Службы и Docker', () => openServices(active.id), undefined, 'запуск, остановка, журнал')
      act('web', 'browser', 'Веб-панель сервера…', () => openDialog({ type: 'web', sessionId: active.sessionId }), undefined, 'страница, которая открыта только на сервере')
      act('tunnels', 'tunnel', 'Туннели…', () => openDialog({ type: 'tunnels', sessionId: active.sessionId }))
      act('diagnose', 'pulse', 'Диагностика подключения…', () => openDialog({ type: 'diagnose', sessionId: active.sessionId }), undefined, 'почему не подключается и каким путём получится')
      if (active.state === 'connected') act('server', 'server', 'Сведения о сервере', openServerPanel)
    }
    const shown = splitShown(s) ?? [active.id]
    for (const t of s.tabs) {
      if (!isTerminal(t) || shown.includes(t.id) || shown.length >= 4) continue
      act(`split:${t.id}`, 'columns', `Показать рядом: ${t.title}`, () => splitWith(t.id), undefined, 'терминалы рядом')
    }
    if (splitShown(s)) {
      act('broadcast', 'broadcast', s.split?.broadcast ? 'Выключить ввод во все терминалы' : 'Ввод во все терминалы рядом', toggleBroadcast)
      act('unsplit', 'columns', 'Разъединить терминалы', closeSplit)
    }
  }

  // Темы
  const themes: { id: ThemeChoice; label: string }[] = [{ id: 'system', label: 'Как в Windows' }, ...THEME_IDS.map((id) => ({ id, label: THEMES[id].label }))]
  for (const t of themes) {
    items.push({
      id: `theme:${t.id}`,
      group: 'Тема',
      icon: 'palette',
      label: `Тема: ${t.label}`,
      hint: s.settings.theme === t.id ? 'сейчас' : undefined,
      run: () => updateSettings((x) => ({ ...x, theme: t.id }))
    })
  }
  return items
}

// ---------- подбор по запросу ----------

/** Насколько строка подходит к запросу: 0 — не подходит. Начало слова ценится выше середины. */
export function matchScore(text: string, query: string): number {
  const t = text.toLowerCase()
  const q = query.toLowerCase()
  if (!q) return 1
  const at = t.indexOf(q)
  if (at === 0) return 100 - Math.min(30, t.length - q.length) / 10
  if (at > 0) return (/[\s/\\._@:-]/.test(t[at - 1]) ? 80 : 60) - at / 100
  // Буквы запроса по порядку (например, «wb1» → «web-01»).
  let i = 0
  let gaps = 0
  for (let k = 0; k < t.length && i < q.length; k++) {
    if (t[k] === q[i]) i++
    else if (i > 0) gaps++
  }
  return i === q.length ? Math.max(1, 30 - gaps) : 0
}

const ORDER: PaletteGroup[] = ['Вкладки', 'Недавние файлы', 'Сессии', 'Веб-панели', 'Макросы', 'Действия', 'Тема']

/** Пункты под запрос: без запроса — понемногу из каждой группы; «>» в начале — только действия. */
export function filterPalette(items: PaletteItem[], raw: string): PaletteItem[] {
  let query = raw.trim()
  let pool = items
  if (query.startsWith('>')) {
    query = query.slice(1).trim()
    pool = items.filter((i) => i.group === 'Действия' || i.group === 'Тема')
  }
  if (!query) {
    const limits: Record<PaletteGroup, number> = { Вкладки: 12, 'Недавние файлы': 5, Сессии: 8, 'Веб-панели': 5, Макросы: 6, Действия: 8, Тема: 0 }
    if (raw.trim().startsWith('>')) {
      limits.Действия = 40
      limits.Тема = 20
    }
    return ORDER.flatMap((g) => pool.filter((i) => i.group === g).slice(0, limits[g]))
  }
  const words = query.split(/\s+/)
  const scored = pool
    .map((item) => {
      let score = 0
      for (const w of words) {
        const best = Math.max(matchScore(item.label, w), matchScore(item.keywords ?? '', w) * 0.7, matchScore(item.sub ?? '', w) * 0.5)
        if (!best) return { item, score: 0 }
        score += best
      }
      return { item, score }
    })
    .filter((x) => x.score > 0)
  scored.sort((a, b) => b.score - a.score || ORDER.indexOf(a.item.group) - ORDER.indexOf(b.item.group))
  return scored.slice(0, 60).map((x) => x.item)
}
