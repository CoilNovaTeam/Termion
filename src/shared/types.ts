// Общие типы данных Termion: используются главным процессом, preload и интерфейсом.

export type ThemeId = 'graphite' | 'midnight' | 'moss' | 'dusk' | 'amber' | 'contrast' | 'classic' | 'light' | 'sand' | 'frost'
/** Тема окна: одна из тем или «Как в Windows» — светлая днём, тёмная ночью (вслед за системой). */
export type ThemeChoice = ThemeId | 'system'
export type LayoutId = 'stacked' | 'classic' | 'ide'
export type AuthMethod = 'password' | 'key' | 'agent'
export type CursorStyle = 'block' | 'bar' | 'underline'
export type TerminalFont = 'cascadia' | 'jetbrains' | 'consolas'

/** Сохранённая SSH-сессия. Пароли и фразы ключей здесь не хранятся — только в зашифрованном хранилище. */
export interface SessionNode {
  type: 'session'
  id: string
  name: string
  host: string
  port: number
  username: string
  auth: AuthMethod
  /** Путь к приватному ключу. Пустая строка — стандартные ключи из ~/.ssh. */
  keyPath: string
  /** Макрос, который выполняется сразу после входа (id), или пусто. */
  onConnect?: string
  /** Метка сервера. Не задана — как у папки; 'none' — без метки, даже если у папки она есть. */
  mark?: ServerMark | 'none'
  /** Туннели (проброс портов), которые можно включить одной кнопкой. */
  tunnels?: Tunnel[]
  /** Как добираться до сервера. Не задано — напрямую. */
  via?: SessionRoute
  /**
   * Запасной путь: если основной не сработал из-за сети (сервер не ответил, порт закрыт,
   * прокси или промежуточный сервер недоступны), Termion сразу пробует этот.
   */
  fallback?: SessionFallback
  /** Сохранённые веб-панели сервера (страницы, которые открываются через него). */
  web?: WebLink[]
}

/**
 * Маршрут до сервера, к которому не подключиться напрямую:
 * proxy — через прокси SOCKS5 или HTTP из списка прокси;
 * jump — через другой сервер из списка сессий: Termion входит на него, а оттуда идёт к нужному.
 */
export type SessionRoute = { type: 'proxy'; proxyId: string } | { type: 'jump'; sessionId: string }

/** Запасной путь: маршрут или «напрямую» (если основной путь — через прокси или сервер). */
export type SessionFallback = SessionRoute | { type: 'direct' }

export interface FolderNode {
  type: 'folder'
  id: string
  name: string
  expanded: boolean
  children: TreeNode[]
  /** Метка для всех серверов папки (и вложенных папок), если у них нет своей. */
  mark?: ServerMark
}

/** Метка сервера: боевой, тестовый, для разработки. */
export type ServerMark = 'prod' | 'test' | 'dev'

/**
 * Туннель:
 * local — порт на компьютере ведёт к адресу, видному с сервера (ssh -L);
 * remote — порт на сервере ведёт к адресу, видному с компьютера (ssh -R);
 * socks — прокси SOCKS5 на компьютере, все соединения идут через сервер (ssh -D).
 */
export type TunnelKind = 'local' | 'remote' | 'socks'

export interface Tunnel {
  id: string
  kind: TunnelKind
  /** Подпись: «База», «Админка». Может быть пустой. */
  name: string
  /** Какой порт слушать: на компьютере (local, socks) или на сервере (remote). Только на 127.0.0.1 / localhost. */
  listenPort: number
  /** Куда вести соединения (для socks не нужно). */
  host: string
  port: number
  /** Включать сразу после входа. */
  auto: boolean
}

export type TunnelState = 'off' | 'starting' | 'on' | 'error'

export interface TunnelStatus {
  id: string
  state: TunnelState
  /** Почему не запустился или упал. */
  error?: string
  /** Сколько соединений идёт через туннель сейчас. */
  open: number
}

// ---------- прокси ----------

export type ProxyKind = 'socks5' | 'http'

/** Прокси Termion, поставленный на сервер одной из сессий: его можно проверить и удалить с сервера. */
export interface ManagedProxy {
  /** Сессия сервера, на котором стоит прокси. */
  sessionId: string
  /** Служба systemd на сервере: termion-proxy-<порт>. */
  unit: string
  /** Правило брандмауэра, которое добавил Termion (уберётся при удалении). */
  firewall: 'ufw' | 'firewalld' | null
  createdAt: number
}

export interface ProxyDef {
  id: string
  name: string
  /** Прокси Termion понимает оба вида; Termion подключается к нему как к SOCKS5. */
  kind: ProxyKind
  host: string
  port: number
  /** Пусто — прокси без входа. Пароль хранится в secrets.json зашифрованным. */
  username: string
  managed: ManagedProxy | null
}

/** Черновик прокси для проверки из окна: пароль либо новый, либо сохранённый у прокси id. */
export interface ProxyDraft {
  id: string | null
  kind: ProxyKind
  host: string
  port: number
  username: string
  /** null — взять сохранённый пароль прокси id. */
  password: string | null
}

/** Прокси в окне: описание и есть ли у него сохранённый пароль (сам пароль окно получает только по просьбе). */
export interface ProxyItem extends ProxyDef {
  hasPassword: boolean
}

/** Добавить или изменить прокси из окна. У прокси на сервере порт и сведения о службе не меняются. */
export interface ProxySaveRequest extends ProxyDraft {
  name: string
}

export interface ProxyCheckResult {
  ok: boolean
  /** Что проверили: вход на прокси или путь до сервера сессии. */
  text: string
  /** Время до ответа прокси, мс. */
  ms: number | null
  code?: 'unreachable' | 'auth' | 'target' | 'protocol' | 'timeout' | 'cancelled'
}

export interface ProxyCreateRequest {
  jobId: string
  sessionId: string
  name: string
  port: number
  username: string
  password: string
  /** Пароль sudo, если вход не под root и sudo его спрашивает. */
  sudoPassword?: string
}

export type ProxyStepId = 'connect' | 'check' | 'install' | 'start' | 'verify'

export interface ProxyProgress {
  jobId: string
  step: ProxyStepId
  state: 'active' | 'done' | 'error' | 'warn'
  /** Подробности шага: «Ubuntu 22.04, Python 3.10». */
  text?: string
}

/** Чего не хватило при создании прокси на сервере — окно покажет, что сделать. */
export type ProxyCreateProblem = 'sudo-password' | 'sudo-wrong' | 'no-sudo' | 'no-python' | 'no-systemd' | 'port-busy' | 'failed'

/** Итог смены логина и пароля прокси Termion на сервере. */
export interface ProxyChangeResult {
  /** Прокси с новым логином — при успехе. */
  proxy: ProxyItem | null
  /** sudo-password / sudo-wrong — нужен (другой) пароль sudo; остальное — не вышло. */
  problem: ProxyCreateProblem | null
  message: string | null
}

export interface ProxyChangeRequest {
  id: string
  username: string
  password: string
  sudoPassword?: string
}

export interface ProxyCreateResult {
  proxy: ProxyItem | null
  problem: ProxyCreateProblem | null
  /** Понятное объяснение проблемы или предупреждение при успехе (порт закрыт снаружи). */
  message: string | null
  /** Последние строки вывода с сервера — для «Подробностей». */
  log: string
}

export interface SshTunnelEvent {
  connId: string
  status: TunnelStatus
}

export type TreeNode = SessionNode | FolderNode

export interface TerminalSettings {
  font: TerminalFont
  fontSize: number
  lineHeight: number
  cursorStyle: CursorStyle
  cursorBlink: boolean
  scrollback: number
  copyOnSelect: boolean
  rightClickPaste: boolean
  /** Терминал компьютера по умолчанию (id оболочки); пусто — первый найденный. */
  defaultShell: string
  /** Цвета терминала: как у темы окна или палитра любой другой темы. */
  scheme: ThemeId | 'theme'
  /** Подсвечивать в выводе error, failed, warning и похожие слова. */
  highlight: boolean
}

// ---------- терминалы компьютера ----------

export type ShellKind = 'pwsh' | 'powershell' | 'cmd' | 'gitbash' | 'msys2' | 'cygwin' | 'wsl' | 'sh'

export interface LocalShell {
  /** pwsh, powershell, cmd, gitbash, wsl:Ubuntu… */
  id: string
  name: string
  kind: ShellKind
  /** Путь к программе — для подсказки. */
  path: string
}

export interface LocalOpenRequest {
  connId: string
  shellId: string
  cols: number
  rows: number
}

export interface FilesSettings {
  /** Показывать файлы и папки, начинающиеся с точки. */
  showHidden: boolean
  /** Дерево файлов переходит в папку, где сейчас находится терминал. */
  followTerminal: boolean
  /** Спрашивать перед перемещением файлов перетаскиванием. */
  confirmMove: boolean
}

export interface EditorSettings {
  wordWrap: boolean
}

export interface MacroSettings {
  /** Полоса макросов под терминалом. */
  showBar: boolean
}

export interface SafetySettings {
  /** На боевых серверах спрашивать перед вставкой нескольких строк, макросом и вводом во все терминалы. */
  confirmProd: boolean
}

export interface NotifySettings {
  /** Долгая команда завершилась во вкладке, которая не на экране. */
  commands: boolean
  /** Сервер с обзора перестал отвечать или его диск заполнился на 90 %. */
  servers: boolean
}

export interface MonitorSettings {
  /** Нагрузка сервера (ЦП, память, диск) в строке состояния. */
  statusBar: boolean
}

export type DashboardRange = '1h' | '6h' | '24h'

export interface DashboardSettings {
  /** Вкладка «Обзор» на стартовом экране; выключена — простое приветствие и никаких фоновых подключений. */
  enabled: boolean
  /**
   * Серверы на обзоре (id сессий) в порядке показа. Их добавляет только сам пользователь:
   * к остальным Termion в фоне не подключается. По умолчанию — пусто.
   */
  servers: string[]
  /** За какое время показывать графики. */
  range: DashboardRange
}

export interface Settings {
  theme: ThemeChoice
  /** Какие темы брать в режиме «Как в Windows». */
  systemThemes: { light: ThemeId; dark: ThemeId }
  /** Свой цвет акцента (#rrggbb); null — как у темы. */
  accent: string | null
  /** Полупрозрачное окно (Windows 11). */
  glass: boolean
  layout: LayoutId
  sidebarWidth: number
  terminal: TerminalSettings
  files: FilesSettings
  editor: EditorSettings
  monitor: MonitorSettings
  macros: MacroSettings
  dashboard: DashboardSettings
  safety: SafetySettings
  notify: NotifySettings
}

// ---------- макросы ----------

/**
 * Где виден макрос (и где работает его горячая клавиша): везде или в выбранных местах —
 * в терминале компьютера, в папках (со всеми вложенными) и в отдельных сессиях.
 */
export type MacroScope = { type: 'all' } | { type: 'some'; local: boolean; folders: string[]; sessions: string[] }

export interface Macro {
  id: string
  name: string
  /** Команды — по одной на строку. Макрос печатает их в терминал, как будто их ввели вручную. */
  commands: string
  /** Нажать Enter после последней строки (между строками Enter нажимается всегда). */
  enter: boolean
  /** Пауза между строками, мс (0 — без пауз). */
  delay: number
  scope: MacroScope
  /** Горячая клавиша («Ctrl+Alt+1») или пусто. */
  hotkey: string
}

// ---------- файлы на сервере (SFTP) ----------

export type RemoteEntryType = 'dir' | 'file' | 'link' | 'other'

export interface RemoteEntry {
  name: string
  path: string
  type: RemoteEntryType
  /** Для символических ссылок: тип того, на что ссылка указывает. */
  target?: 'dir' | 'file' | 'other' | 'broken'
  /** Для символических ссылок: куда указывает. */
  linkTo?: string
  size: number
  /** Время изменения, секунды Unix. */
  mtime: number
  mode: number
}

export interface RemoteFileMeta {
  mtime: number
  size: number
  mode: number
}

export type TextEncodingId = 'utf8' | 'utf8-bom' | 'cp1251'
export type EolId = 'lf' | 'crlf'

export type ReadTextResult =
  | { ok: true; text: string; encoding: TextEncodingId; eol: EolId; meta: RemoteFileMeta }
  | { ok: false; reason: 'too-large' | 'binary'; size: number }

export interface SaveTextRequest {
  connId: string
  path: string
  text: string
  encoding: TextEncodingId
  eol: EolId
  /** Каким файл был при открытии — для проверки, не изменил ли его кто-то другой. */
  expected: RemoteFileMeta | null
  /** Сохранить, даже если файл на сервере изменился. */
  force: boolean
}

export type SaveTextResult =
  | { ok: true; meta: RemoteFileMeta; atomic: boolean }
  | { ok: false; conflict: 'changed' | 'deleted' }

export type TransferState = 'preparing' | 'running' | 'done' | 'failed' | 'cancelled'

export interface TransferJob {
  id: string
  connId: string
  kind: 'upload' | 'download'
  title: string
  state: TransferState
  totalBytes: number
  doneBytes: number
  totalFiles: number
  doneFiles: number
  /** Сколько существующих файлов пропущено по выбору пользователя. */
  skipped: number
  error?: string
  /** Папка на сервере, куда шла загрузка (чтобы обновить её в дереве). */
  remoteDir?: string
  /** Куда сохранено на компьютере (для «Показать в папке»). */
  localPath?: string
  /** Передача для перетаскивания в Проводник: куда именно — знает только Проводник. */
  dragOut?: boolean
}

export type UploadSource = { kind: 'paths'; paths: string[] } | { kind: 'pick-files' } | { kind: 'pick-folder' }

export interface SecretStatus {
  hasPassword: boolean
  /** Можно ли вообще сохранять секреты (доступно ли шифрование Windows). */
  canStore: boolean
}

export interface AppInfo {
  version: string
  dataDir: string
  electron: string
  platform: string
  /** Можно ли сделать окно полупрозрачным (Windows 11 22H2 и новее). */
  glassSupported: boolean
  /** Сообщения, накопленные при запуске (например, восстановление повреждённого файла). */
  startupNotices: string[]
}

// ---------- SSH ----------

export type ConnState = 'connecting' | 'authenticating' | 'connected' | 'closed' | 'failed'

export type NoticeLevel = 'info' | 'success' | 'warn' | 'error'

export interface ConnInfo {
  hostKeyType: string
  fingerprint: string
  authMethod: string
  /** Каким путём на самом деле подключились: null — напрямую. */
  route: SessionRoute | null
  /** true — основной путь не сработал, подключились запасным. */
  fallback: boolean
}

export interface HostKeyNewPrompt {
  kind: 'hostkey-new'
  host: string
  port: number
  keyType: string
  fingerprint: string
}

export interface HostKeyChangedPrompt {
  kind: 'hostkey-changed'
  host: string
  port: number
  keyType: string
  fingerprint: string
  knownKeyType: string
  knownFingerprint: string
  /** Где хранился прежний ключ: в Termion или в ~/.ssh/known_hosts OpenSSH. */
  source: 'termion' | 'openssh'
}

export interface PasswordPrompt {
  kind: 'password'
  host: string
  port: number
  username: string
  /** Предыдущая попытка не удалась (неверный пароль). */
  retry: boolean
  canSave: boolean
}

export interface PassphrasePrompt {
  kind: 'passphrase'
  keyPath: string
  retry: boolean
  canSave: boolean
}

export interface KeyboardInteractivePrompt {
  kind: 'keyboard-interactive'
  host: string
  username: string
  title: string
  instructions: string
  fields: { label: string; echo: boolean }[]
}

export type PromptPayload =
  | HostKeyNewPrompt
  | HostKeyChangedPrompt
  | PasswordPrompt
  | PassphrasePrompt
  | KeyboardInteractivePrompt

export type PromptRequest = PromptPayload & { promptId: string; connId: string }

export type PromptResponse =
  | { kind: 'hostkey'; accept: boolean }
  | { kind: 'secret'; value: string | null; save: boolean }
  | { kind: 'answers'; values: string[] | null }

export interface SshDataEvent {
  connId: string
  data: Uint8Array
}

export interface SshStateEvent {
  connId: string
  state: ConnState
}

export interface SshNoticeEvent {
  connId: string
  level: NoticeLevel
  text: string
}

export interface SshInfoEvent {
  connId: string
  info: ConnInfo
}

// ---------- сведения о сервере ----------

/** light — для строки состояния, full — для подробной сводки (процессы, Docker, адреса). */
export type StatsMode = 'light' | 'full'

export interface ServerInfo {
  hostname: string | null
  /** «Ubuntu 24.04.1 LTS» из /etc/os-release. */
  os: string | null
  /** «Linux 6.8.0-45-generic». */
  kernel: string | null
  arch: string | null
  cpuModel: string | null
  cores: number | null
  /** Виртуализация (kvm, openvz, lxc…), если определяется. */
  virt: string | null
}

export interface DiskUsage {
  mount: string
  source: string
  /** Байты. */
  total: number
  used: number
  avail: number
}

export interface NetIface {
  name: string
  addrs: string[]
  /** Байт в секунду; null — пока неизвестно (нужен второй замер). */
  rxRate: number | null
  txRate: number | null
  rxTotal: number
  txTotal: number
}

export interface ProcessInfo {
  pid: number
  name: string
  /** % одного ядра (как в top); null — пока неизвестно. */
  cpu: number | null
  /** Память (RSS), байты. */
  mem: number
}

export interface ContainerInfo {
  name: string
  status: string
  image: string
}

export interface ServerStats {
  /** Когда сделан замер (время компьютера, мс). */
  at: number
  mode: StatsMode
  info: ServerInfo
  /** Секунды с загрузки. */
  uptime: number | null
  load: [number, number, number] | null
  /** Загрузка процессора, %. */
  cpu: number | null
  mem: { total: number; available: number } | null
  swap: { total: number; free: number } | null
  disks: DiskUsage[]
  net: NetIface[]
  /** Только в подробной сводке. */
  users: number | null
  processes: number | null
  top: ProcessInfo[] | null
  /** null — Docker не установлен или нет прав. */
  docker: ContainerInfo[] | null
}

// ---------- обзор серверов ----------

/** Точка графика на обзоре: средние значения за одну минуту. */
export interface MonitorPoint {
  /** Начало минуты, мс. */
  t: number
  /** Сколько замеров усреднено. */
  n: number
  /** Загрузка процессора, %. */
  cpu: number | null
  /** Занятая память, %. */
  mem: number | null
  /** Занято на корневом диске, %. */
  disk: number | null
  /** Сеть по всем интерфейсам, байт в секунду. */
  rx: number | null
  tx: number | null
  /** Средняя нагрузка за минуту (load average). */
  load: number | null
}

/**
 * online — данные идут; connecting — подключаемся; offline — сервер недоступен, будет повтор;
 * login — нужен вход вручную (ключ сервера не подтверждён, пароль не сохранён…), сами не повторяем;
 * unsupported — сервер не даёт выполнять команды (только SFTP или не Linux).
 */
export type MonitorStatus = 'connecting' | 'online' | 'offline' | 'login' | 'unsupported'

/** Что нужно для входа, если фоновое подключение само войти не смогло. */
export type MonitorNeed = 'hostkey-new' | 'hostkey-changed' | 'password' | 'password-wrong' | 'passphrase' | 'keyboard-interactive'

export interface MonitorServer {
  sessionId: string
  status: MonitorStatus
  /** Что случилось или что сделать (для offline, login, unsupported). */
  message: string | null
  need: MonitorNeed | null
  /** Когда следующая попытка подключиться (для offline). */
  retryAt: number | null
  /** Через что идут сведения: открытая вкладка с этим сервером или фоновое подключение. */
  via: 'tab' | 'background' | null
  /** Последний замер. */
  stats: ServerStats | null
}

export interface MonitorUpdate {
  server: MonitorServer
  /** Новая или обновлённая точка графика (текущая минута). */
  point: MonitorPoint | null
}

export interface MonitorSnapshot {
  servers: MonitorServer[]
  history: Record<string, MonitorPoint[]>
}

/** Когда подключались к сессиям (мс), по id сессии — для «частых» и «недавних» на обзоре. */
export type UsageMap = Record<string, number[]>

/** Недавно открытый файл на сервере — для быстрого перехода (Ctrl+P). */
export interface RecentFile {
  sessionId: string
  path: string
  at: number
}

export interface UsageSnapshot {
  visits: UsageMap
  files: RecentFile[]
}

/** Уведомление Windows. По щелчку окно выходит вперёд и получает id обратно. */
export interface NotifyRequest {
  id: string
  title: string
  body: string
}

// ---------- диагностика подключения ----------

export type DiagState = 'wait' | 'active' | 'ok' | 'warn' | 'fail' | 'skip'

export interface DiagStep {
  id: 'dns' | 'proxy' | 'hop' | 'tcp' | 'ssh' | 'stable'
  label: string
  state: DiagState
  text?: string
}

/** Один путь до сервера: как настроено, запасной или через другой сервер. */
export interface DiagPath {
  id: string
  title: string
  role: 'primary' | 'fallback' | 'extra'
  /** Путь как маршрут сессии; { type: 'direct' } — напрямую. */
  route: SessionFallback
  state: 'wait' | 'running' | 'ok' | 'flaky' | 'fail'
  steps: DiagStep[]
  /** Вывод по пути одной фразой. */
  summary: string | null
}

export interface DiagAdvice {
  tone: 'ok' | 'warn' | 'err'
  text: string
  /** Путь, который сработал, — предложить его основным или запасным. */
  suggest: { route: SessionFallback; title: string } | null
}

export interface DiagReport {
  jobId: string
  sessionId: string
  /** Куда подключаемся: host:port. */
  target: string
  done: boolean
  paths: DiagPath[]
  advice: DiagAdvice | null
}

export interface DiagRequest {
  jobId: string
  sessionId: string
  /** Дополнительно проверить через эти серверы (вход — как обычно, с вопросами). */
  via?: string[]
}

// ---------- службы и Docker на сервере ----------

/** Состояние службы systemd (ActiveState). */
export type ServiceActive = 'active' | 'inactive' | 'failed' | 'activating' | 'deactivating' | 'reloading' | 'other'

export interface ServiceUnit {
  /** Имя юнита: nginx.service. */
  name: string
  description: string
  /** loaded, masked, error… (не найденные юниты в список не попадают). */
  load: string
  active: ServiceActive
  /** running, exited, dead, failed… */
  sub: string
  /** Автозапуск: enabled, disabled, static, masked, indirect…; null — неизвестно. */
  enabled: string | null
}

export type ContainerState = 'running' | 'exited' | 'paused' | 'restarting' | 'created' | 'dead' | 'removing' | 'other'

export interface DockerContainer {
  id: string
  name: string
  image: string
  state: ContainerState
  /** Как пишет docker: «Up 3 hours (healthy)», «Exited (1) 2 days ago». */
  status: string
  ports: string
  health: 'healthy' | 'unhealthy' | 'starting' | null
}

/** Что видно о Docker: не установлен (null), список или почему его не видно. */
export type DockerView =
  | { containers: DockerContainer[]; problem: null; sudo: boolean }
  | { containers: []; problem: 'denied' | 'daemon' | 'other'; text: string; sudo: false }

export interface ServicesSnapshot {
  at: number
  /** null — на сервере нет systemd. */
  systemd: ServiceUnit[] | null
  /** null — Docker не установлен. */
  docker: DockerView | null
  /** Права root для действий: уже есть (root, sudo без пароля, пароль введён в этом подключении). */
  privileged: boolean
}

export type ServiceKind = 'systemd' | 'docker'
export type ServiceAction = 'start' | 'stop' | 'restart' | 'enable' | 'disable'

export interface ServiceActionRequest {
  connId: string
  kind: ServiceKind
  /** Имя юнита или id контейнера. */
  name: string
  action: ServiceAction
  sudoPassword?: string
}

export type ServicePrivilegeProblem = 'sudo-password' | 'sudo-wrong' | 'no-sudo'

export interface ServiceActionResult {
  ok: boolean
  problem: ServicePrivilegeProblem | 'failed' | null
  message: string | null
}

export interface ServiceLogRequest {
  connId: string
  kind: ServiceKind
  name: string
  /** Сколько последних строк. */
  lines: number
  sudoPassword?: string
}

export interface ServiceLogResult {
  text: string
  /** Журнал не виден без прав (нужен пароль sudo). */
  problem: ServicePrivilegeProblem | 'failed' | null
  message: string | null
}

/** Следить за журналом: новые строки приходят событиями с этим jobId. */
export interface ServiceFollowRequest extends ServiceLogRequest {
  jobId: string
}

export interface ServiceFollowEvent {
  jobId: string
  text: string
  /** Слежение закончилось (команда завершилась или подключение закрыто). */
  done?: boolean
}

// ---------- перенос данных в файл и из файла ----------

/** Что лежит в файле переноса (видно и до ввода пароля). */
export interface TransferContents {
  sessions: number
  folders: number
  macros: number
  proxies: number
  settings: boolean
  /** Доверенных ключей серверов. */
  knownHosts: number
  /** Паролей сессий и прокси и фраз-паролей ключей. */
  secrets: number
}

export interface ExportRequest {
  /** Какие сессии выгрузить (вместе с их папками). Пусто — без сессий. */
  sessionIds: string[]
  macros: boolean
  proxies: boolean
  settings: boolean
  /** Доверенные ключи выгружаемых серверов. */
  knownHosts: boolean
  /** Сохранённые пароли и фразы-пароли — только в зашифрованный файл. */
  secrets: boolean
  /** Пароль файла: обязателен, если выгружаются пароли; null — файл без шифрования. */
  password: string | null
}

export interface ExportResult {
  path: string
  contents: TransferContents
}

export interface ImportSessionPreview {
  name: string
  /** Папки в файле: «Работа / Боевые». */
  folder: string
  host: string
  port: number
  username: string
  /** Такая сессия (адрес, порт, пользователь) уже есть. */
  duplicate: boolean
  /** Вход по файлу ключа — сам ключ в файле не переносится. */
  keyFile: boolean
}

export interface ImportPreview {
  token: string
  fileName: string
  /** Когда и какой версией выгружено. */
  createdAt: string
  app: string
  encrypted: boolean
  /** Файл зашифрован, и пароль ещё не введён: видно только, что в нём. */
  locked: boolean
  contents: TransferContents
  sessions: ImportSessionPreview[]
  macros: string[]
  proxies: string[]
}

export interface ImportRequest {
  token: string
  sessions: boolean
  macros: boolean
  proxies: boolean
  settings: boolean
  knownHosts: boolean
  secrets: boolean
  /** Не добавлять сессии, которые уже есть (ссылки на них идут к существующим). */
  skipDuplicates: boolean
  /** Положить сессии в новую папку с этим названием; null — в корень. */
  folder: string | null
}

export interface ImportResult {
  sessions: number
  skipped: number
  macros: number
  proxies: number
  settings: boolean
  knownHosts: number
  secrets: number
  /** Новая папка с сессиями (чтобы раскрыть её в списке). */
  folderId: string | null
  /** Что пропущено и почему (несовпадающий ключ сервера, лимиты и т. п.). */
  notes: string[]
}

// ---------- веб-панели серверов ----------

/**
 * Сохранённая веб-панель: страница, которую видно с самого сервера (панель управления,
 * мониторинг, админка базы). Открывается во вкладке Termion, все запросы идут через сервер.
 */
export interface WebLink {
  id: string
  name: string
  /** Адрес так, как его видит сервер: http://127.0.0.1:3000/ */
  url: string
}

/** Что нашлось на сервере: порт, который отвечает как веб-страница. */
export interface WebFound {
  /** Адрес для открытия: http://127.0.0.1:3000/ */
  url: string
  host: string
  port: number
  scheme: 'http' | 'https'
  /** Заголовок страницы, если он есть. */
  title: string | null
  /** Программа, которая слушает порт (видна не всегда: нужны права root). */
  process: string | null
  /** Что сервер сообщил о себе (заголовок Server). */
  server: string | null
  /** Код ответа: 200, 302, 401… */
  status: number
  /** Порт слушается только на самом сервере, из интернета его не видно. */
  local: boolean
}

export interface WebScanResult {
  found: WebFound[]
  /** Сколько ещё портов слушается, но это не веб-страницы (базы данных, почта, SSH и т. п.). */
  other: number
  /** Почему список неполный или пустой (например, на сервере нет ни ss, ни /proc). */
  note: string | null
}

/** Вкладка веб-панели подключена к серверу: в каком хранилище открывать страницу. */
export interface WebAttachResult {
  partition: string
}

/** Почему страница не открылась — по последней попытке соединиться через сервер. */
export interface WebProblem {
  kind: 'refused' | 'unreachable' | 'denied' | 'offline'
  text: string
}

/** Сервер спрашивает логин и пароль (HTTP Basic/Digest). */
export interface WebAuthRequest {
  id: string
  /** Какая страница спрашивает (id содержимого вкладки). */
  contentsId: number
  host: string
  port: number
  realm: string
}

/** Сочетание клавиш, нажатое на странице, которое должна обработать программа. */
export interface WebKeyEvent {
  contentsId: number
  code: string
  key: string
  ctrl: boolean
  shift: boolean
  alt: boolean
  meta: boolean
}

/** Страница попросила открыть ссылку в новом окне — открываем новой вкладкой. */
export interface WebWindowEvent {
  contentsId: number
  url: string
}

/** Масштаб страницы изменился (Ctrl+колесо мыши). */
export interface WebZoomEvent {
  contentsId: number
  level: number
}

/** Скачивание со страницы закончилось. */
export interface WebDownloadEvent {
  contentsId: number
  name: string
  path: string
  state: 'completed' | 'cancelled' | 'interrupted'
}
