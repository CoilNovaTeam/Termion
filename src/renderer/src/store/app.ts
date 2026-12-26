import { create } from 'zustand'
import type {
  AppInfo,
  AuthMethod,
  ConnInfo,
  ConnState,
  EolId,
  ImportPreview,
  LocalShell,
  Macro,
  MacroScope,
  MonitorPoint,
  MonitorServer,
  PromptRequest,
  ProxyItem,
  RecentFile,
  RemoteEntry,
  RemoteFileMeta,
  ServerStats,
  SessionRoute,
  Settings,
  TextEncodingId,
  TransferJob,
  TreeNode,
  TunnelStatus,
  UsageMap,
  WebAuthRequest
} from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/validate'
import type { IconName } from '../components/Icon'
import type { LanguageInfo } from '../editor/languages'

export type TabState = ConnState | 'idle'

export interface TerminalTab {
  kind: 'terminal'
  id: string
  sessionId: string
  title: string
  connId: string | null
  state: TabState
  info: ConnInfo | null
  /** Снимок параметров сессии на момент подключения (для строки состояния). */
  host: string
  port: number
  username: string
  auth: AuthMethod
  /** Маршрут на момент подключения: через прокси или через другой сервер. */
  via: SessionRoute | null
  cols: number
  rows: number
  /** Текущая папка оболочки (по заголовку окна или OSC 7), если сервер её сообщает. */
  cwd: string | null
  /** Терминал компьютера (PowerShell, CMD, Git Bash, WSL…); null — SSH-подключение. */
  local: LocalShell | null
}

export interface EditorTab {
  kind: 'editor'
  id: string
  /** Вкладка-терминал, через подключение которой открыт файл. */
  ownerId: string
  path: string
  title: string
  status: 'loading' | 'ready' | 'error'
  error: string | null
  /** Почему файл нельзя открыть в редакторе (тогда предлагается скачать). */
  problem: 'too-large' | 'binary' | null
  /** Есть несохранённые изменения: в тексте или в кодировке/окончаниях строк. */
  dirty: boolean
  /** Текст отличается от сохранённого. */
  docDirty: boolean
  saving: boolean
  /** Размер и время изменения файла на сервере при открытии или последнем сохранении. */
  meta: RemoteFileMeta | null
  encoding: TextEncodingId
  eol: EolId
  savedEncoding: TextEncodingId
  savedEol: EolId
  language: LanguageInfo
  line: number
  col: number
  lines: number
}

/** Службы systemd и контейнеры Docker сервера — через подключение вкладки-терминала. */
export interface ServicesTab {
  kind: 'services'
  id: string
  /** Вкладка-терминал, через подключение которой идут команды. */
  ownerId: string
  title: string
}

/** Веб-панель сервера: страница, все запросы которой идут через подключение вкладки-терминала. */
export interface WebTab {
  kind: 'web'
  id: string
  /** Вкладка-терминал, через подключение которой открыта страница. */
  ownerId: string
  sessionId: string
  /** Заголовок страницы (или название сохранённой панели, пока страница не загрузилась). */
  title: string
  /** С какого адреса открыли. */
  start: string
  /** Текущий адрес (как его видит сервер). */
  url: string
  /** Открыта из сохранённых в сессии. */
  linkId: string | null
  loading: boolean
}

export type Tab = TerminalTab | EditorTab | ServicesTab | WebTab

export type FileEdit = { mode: 'newfile' | 'newdir'; parent: string } | { mode: 'rename'; path: string }

/** Дерево файлов сервера для одной вкладки-терминала. */
export interface FilesView {
  home: string | null
  root: string | null
  listings: Record<string, RemoteEntry[]>
  expanded: Record<string, boolean>
  loading: Record<string, boolean>
  errors: Record<string, string>
  /** Выделенные пути (можно несколько: Ctrl+щелчок, Shift+щелчок). */
  selection: string[]
  /** Курсор: элемент, с которым работают клавиши (F2, Enter, стрелки). */
  cursor: string | null
  /** Откуда считается диапазон при Shift+щелчке. */
  anchor: string | null
  editing: FileEdit | null
  /** Ошибка всей панели (например, на сервере выключен SFTP). */
  error: string | null
}

export type DialogState =
  | { type: 'session'; editId: string | null; parentId: string | null }
  | { type: 'folder'; editId: string | null; parentId: string | null }
  | {
      type: 'confirm'
      title: string
      message: string
      confirmLabel: string
      danger?: boolean
      /** Значок в заголовке (по умолчанию — корзина для опасных действий, иначе «i»). */
      icon?: IconName
      /** Что именно будет отправлено (вставка, макрос) — показывается моноширинным блоком. */
      preview?: string
      onConfirm: () => void | Promise<void>
      /** Отказались (Отмена, Esc, закрыли окно). */
      onCancel?: () => void
    }
  | { type: 'settings' }
  /** Справка по горячим клавишам (F1). */
  | { type: 'hotkeys' }
  /** Несохранённые файлы перед закрытием вкладок. */
  | { type: 'unsaved'; dirtyIds: string[]; closeIds: string[] }
  /** Файл изменили или удалили на сервере после открытия. */
  | { type: 'conflict'; tabId: string; conflict: 'changed' | 'deleted' }
  /** Закрытие программы с активными подключениями, терминалами или несохранёнными файлами. */
  | { type: 'close-app'; connections: number; locals: number; dirtyIds: string[] }
  /** Новый или изменяемый макрос. scope — подсказка для нового (например, из меню сессии). */
  | { type: 'macro'; editId: string | null; scope?: MacroScope }
  /** Перемещение файлов перетаскиванием внутри дерева. */
  | { type: 'move'; tabId: string; paths: string[]; dir: string }
  /** Туннели сессии: список, включение, добавление. */
  | { type: 'tunnels'; sessionId: string }
  /** Прокси: список, проверка, адреса, удаление. */
  | { type: 'proxies' }
  /** Создать прокси Termion на сервере сессии. back — куда вернуться после (например, к списку прокси). */
  | { type: 'proxy-create'; sessionId: string | null; back?: 'proxies' }
  /** Добавить свой прокси или изменить сохранённый. */
  | { type: 'proxy-edit'; editId: string | null; back?: 'proxies' }
  /** Диагностика подключения к серверу сессии. */
  | { type: 'diagnose'; sessionId: string }
  /** Выгрузка данных в файл для другого компьютера. */
  | { type: 'export' }
  /** Загрузка из открытого файла переноса. */
  | { type: 'import'; preview: ImportPreview }
  /** Веб-панели сервера: адрес, найденные на сервере страницы и сохранённые. */
  | { type: 'web'; sessionId: string }
  /** Сохранить веб-панель в сессии или изменить сохранённую. */
  | { type: 'web-link'; sessionId: string; editId: string | null; name: string; url: string; back?: 'web' }

export interface MenuItem {
  label: string
  icon?: IconName
  /** Класс цвета значка (например, ft-blue). */
  iconClass?: string
  hint?: string
  danger?: boolean
  disabled?: boolean
  checked?: boolean
  onSelect: () => void
}

export type MenuEntry = MenuItem | 'separator'

export interface MenuState {
  x: number
  y: number
  items: MenuEntry[]
}

export interface Toast {
  id: number
  text: string
  kind: 'info' | 'success' | 'error'
  /** Кнопка в уведомлении («Перейти»). */
  action?: { label: string; run: () => void }
}

/** Несколько терминалов рядом. broadcast — ввод с клавиатуры идёт во все сразу. */
export interface SplitState {
  ids: string[]
  broadcast: boolean
}

export interface AppState {
  ready: boolean
  info: AppInfo | null
  settings: Settings
  tree: TreeNode[]
  selectedId: string | null
  filter: string
  /** Какая панель открыта слева в раскладке «Кнопки сверху». */
  side: 'sessions' | 'files'
  tabs: Tab[]
  /** null — на экране обзор серверов (стартовый экран). */
  activeTabId: string | null
  files: Record<string, FilesView>
  transfers: TransferJob[]
  /** Сведения о серверах — по подключениям (connId). */
  stats: Record<string, ServerStats>
  statsErrors: Record<string, string>
  /** Последние значения загрузки процессора — для графика в сводке. */
  cpuHistory: Record<string, number[]>
  /** Открыта ли сводка о сервере активной вкладки. */
  serverPanel: boolean
  /** Обзор серверов: состояние и графики по id сессии. */
  monitor: Record<string, MonitorServer>
  monitorHistory: Record<string, MonitorPoint[]>
  /** Когда подключались к сессиям — для «частых» и «недавних». */
  usage: UsageMap
  /** Недавно открытые файлы на серверах (для Ctrl+P). */
  recentFiles: RecentFile[]
  /** Терминалы рядом (2–4); null — по одному. */
  split: SplitState | null
  /** Во вкладке открыт поиск по выводу терминала (id вкладки). */
  termSearch: string | null
  /** Открыта палитра команд (Ctrl+P). */
  palette: boolean
  /** Туннели подключений: connId → id туннеля → состояние. */
  tunnels: Record<string, Record<string, TunnelStatus>>
  /** Во вкладке, которая не на экране, завершилась долгая команда. */
  badges: Record<string, true>
  /** Терминалы компьютера, найденные при запуске. */
  shells: LocalShell[]
  macros: Macro[]
  /** Прокси (без паролей: они в главном процессе). */
  proxies: ProxyItem[]
  /** Какой макрос сейчас печатается в какой вкладке (tabId → id макроса). */
  macroRuns: Record<string, string>
  prompts: PromptRequest[]
  /** Страницы веб-панелей спрашивают логин и пароль. */
  webAuth: WebAuthRequest[]
  dialog: DialogState | null
  menu: MenuState | null
  toasts: Toast[]
  /** Увеличивается, когда нужно поставить фокус в поиск сессий. */
  searchFocusToken: number
}

export const useApp = create<AppState>(() => ({
  ready: false,
  info: null,
  settings: structuredClone(DEFAULT_SETTINGS),
  tree: [],
  selectedId: null,
  filter: '',
  side: 'sessions',
  tabs: [],
  activeTabId: null,
  files: {},
  transfers: [],
  stats: {},
  statsErrors: {},
  cpuHistory: {},
  serverPanel: false,
  monitor: {},
  monitorHistory: {},
  usage: {},
  recentFiles: [],
  split: null,
  termSearch: null,
  palette: false,
  tunnels: {},
  badges: {},
  shells: [],
  macros: [],
  proxies: [],
  macroRuns: {},
  prompts: [],
  webAuth: [],
  dialog: null,
  menu: null,
  toasts: [],
  searchFocusToken: 0
}))

export const getState = useApp.getState
export const setState = useApp.setState

export const isTerminal = (tab: Tab | undefined | null): tab is TerminalTab => tab?.kind === 'terminal'
export const isEditor = (tab: Tab | undefined | null): tab is EditorTab => tab?.kind === 'editor'
export const isServices = (tab: Tab | undefined | null): tab is ServicesTab => tab?.kind === 'services'
export const isWeb = (tab: Tab | undefined | null): tab is WebTab => tab?.kind === 'web'
/** Вкладка, которая живёт подключением терминала (файл, службы, веб-панель): закрывается вместе с ним. */
export const ownerOf = (tab: Tab | undefined | null): string | null => (tab && tab.kind !== 'terminal' ? tab.ownerId : null)

/** Вкладка-терминал, чьи файлы показывать: активная SSH-вкладка или владелец активного редактора. */
export function filesTabId(state: Pick<AppState, 'tabs' | 'activeTabId'>): string | null {
  const active = state.tabs.find((t) => t.id === state.activeTabId)
  if (!active) return null
  if (active.kind === 'terminal') return active.local ? null : active.id
  return active.ownerId
}

export const isLocal = (tab: Tab | undefined | null): tab is TerminalTab & { local: LocalShell } => tab?.kind === 'terminal' && !!tab.local
