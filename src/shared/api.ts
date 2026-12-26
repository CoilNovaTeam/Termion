// Контракт API, который preload выставляет в окно как window.termion.

import type {
  AppInfo,
  LocalOpenRequest,
  LocalShell,
  Macro,
  MonitorSnapshot,
  MonitorUpdate,
  NotifyRequest,
  PromptRequest,
  PromptResponse,
  ProxyCheckResult,
  DiagReport,
  DiagRequest,
  ExportRequest,
  ExportResult,
  ImportPreview,
  ImportRequest,
  ImportResult,
  ProxyChangeRequest,
  ProxyChangeResult,
  ProxyCreateProblem,
  ProxyCreateRequest,
  ProxyCreateResult,
  ProxyDraft,
  ProxyItem,
  ProxyProgress,
  ProxySaveRequest,
  ReadTextResult,
  RemoteEntry,
  SaveTextRequest,
  SaveTextResult,
  SecretStatus,
  Settings,
  SshDataEvent,
  SshInfoEvent,
  SshNoticeEvent,
  ServerStats,
  ServiceActionRequest,
  ServiceActionResult,
  ServiceFollowEvent,
  ServiceFollowRequest,
  ServiceLogRequest,
  ServiceLogResult,
  ServicesSnapshot,
  SshStateEvent,
  SshTunnelEvent,
  StatsMode,
  TransferJob,
  TreeNode,
  TunnelStatus,
  UploadSource,
  UsageSnapshot,
  WebAttachResult,
  WebAuthRequest,
  WebDownloadEvent,
  WebKeyEvent,
  WebProblem,
  WebScanResult,
  WebWindowEvent,
  WebZoomEvent
} from './types'

export type Unsubscribe = () => void

/** Что откроется при закрытии программы: активные SSH-подключения и терминалы компьютера. */
export interface CloseInfo {
  connections: number
  locals: number
}

export interface ConnectRequest {
  /** Идентификатор задаёт окно, чтобы связать вкладку с подключением до первых событий. */
  connId: string
  sessionId: string
  cols: number
  rows: number
}

export interface TermionApi {
  app: {
    info(): Promise<AppInfo>
    openDataDir(): Promise<void>
    openExternal(url: string): Promise<void>
    /** Показать файл в Проводнике. */
    showInFolder(path: string): Promise<void>
    /**
     * Перед закрытием окна главный процесс спрашивает интерфейс. Обработчик может показать
     * своё окно (несохранённые файлы, активные подключения) и вернуть false, чтобы отменить закрытие.
     */
    onBeforeClose(cb: (info: CloseInfo) => Promise<boolean>): Unsubscribe
    /** Уведомление Windows (когда окно не на переднем плане). */
    notify(n: NotifyRequest): void
    /** По уведомлению щёлкнули: окно уже вышло вперёд, приходит id уведомления. */
    onNotifyClick(cb: (id: string) => void): Unsubscribe
  }
  sessions: {
    load(): Promise<TreeNode[]>
    save(tree: TreeNode[]): Promise<void>
  }
  macros: {
    load(): Promise<Macro[]>
    save(macros: Macro[]): Promise<void>
  }
  secrets: {
    status(sessionId: string): Promise<SecretStatus>
    /** null — удалить сохранённый пароль. */
    setPassword(sessionId: string, password: string | null): Promise<void>
  }
  settings: {
    load(): Promise<Settings>
    save(settings: Settings): Promise<void>
  }
  dialogs: {
    pickKeyFile(): Promise<string | null>
  }
  clipboard: {
    readText(): Promise<string>
    writeText(text: string): void
  }
  local: {
    /** Установленные оболочки: PowerShell, CMD, Git Bash, WSL… (refresh — искать заново). */
    shells(refresh?: boolean): Promise<LocalShell[]>
    /** Открыть терминал компьютера. Дальше он работает как подключение: ssh.write, resize, ack, disconnect. */
    open(req: LocalOpenRequest): Promise<void>
  }
  ssh: {
    connect(req: ConnectRequest): Promise<void>
    write(connId: string, data: string, binary?: boolean): void
    resize(connId: string, cols: number, rows: number): void
    ack(connId: string, bytes: number): void
    disconnect(connId: string): void
    /** Сбросить все подключения окна (после перезагрузки интерфейса). */
    reset(): Promise<void>
    /** Сведения о сервере: нагрузка, память, диски, сеть (только чтение). */
    stats(connId: string, mode: StatsMode): Promise<ServerStats>
    respond(promptId: string, response: PromptResponse): void
    /** Включить туннель сессии (описание берётся из sessions.json по id). */
    tunnelStart(connId: string, tunnelId: string): Promise<void>
    tunnelStop(connId: string, tunnelId: string): void
    /** Состояние туннелей подключения (выключенные не перечисляются). */
    tunnels(connId: string): Promise<TunnelStatus[]>
    onTunnel(cb: (e: SshTunnelEvent) => void): Unsubscribe
    onData(cb: (e: SshDataEvent) => void): Unsubscribe
    onState(cb: (e: SshStateEvent) => void): Unsubscribe
    onNotice(cb: (e: SshNoticeEvent) => void): Unsubscribe
    onInfo(cb: (e: SshInfoEvent) => void): Unsubscribe
    onPrompt(cb: (e: PromptRequest) => void): Unsubscribe
    onPromptCancel(cb: (promptId: string) => void): Unsubscribe
  }
  /** Прокси: свои и созданные Termion на серверах. Пароли хранятся в главном процессе. */
  proxies: {
    list(): Promise<ProxyItem[]>
    /** Добавить (id: null) или изменить. password: null — оставить сохранённый. */
    save(req: ProxySaveRequest): Promise<ProxyItem>
    /** Убрать из списка (с сервера прокси не удаляется). */
    remove(id: string): Promise<void>
    /** Сохранённый пароль прокси — только по явной просьбе пользователя. */
    reveal(id: string): Promise<string | null>
    /** Проверить с этого компьютера: вход на прокси, а с sessionId — путь до сервера сессии. */
    check(draft: ProxyDraft, sessionId?: string | null): Promise<ProxyCheckResult>
    /** Поставить прокси Termion на сервер сессии. Ход работы — в onProgress. */
    create(req: ProxyCreateRequest): Promise<ProxyCreateResult>
    /** Удалить прокси Termion с сервера и из списка. */
    uninstall(id: string, sudoPassword?: string): Promise<{ problem: ProxyCreateProblem | null; message: string | null }>
    /** Сменить логин и пароль прокси Termion на сервере (служба перезапускается). */
    changeLogin(req: ProxyChangeRequest): Promise<ProxyChangeResult>
    /** Отменить создание, пока идёт вход на сервер. */
    cancel(jobId: string): void
    onProgress(cb: (p: ProxyProgress) => void): Unsubscribe
  }
  /** Службы systemd и контейнеры Docker сервера вкладки. */
  services: {
    /** Список; пароль sudo — если Docker виден только с правами администратора. */
    list(connId: string, sudoPassword?: string): Promise<ServicesSnapshot>
    action(req: ServiceActionRequest): Promise<ServiceActionResult>
    logs(req: ServiceLogRequest): Promise<ServiceLogResult>
    /** Следить за журналом: строки — в onLog с тем же jobId. */
    follow(req: ServiceFollowRequest): Promise<void>
    stopFollow(connId: string, jobId: string): void
    onLog(cb: (e: ServiceFollowEvent) => void): Unsubscribe
  }
  /** Перенос на другой компьютер: выгрузка в файл .termion и загрузка из него. */
  transfer: {
    /** Спросить, куда сохранить, и выгрузить. null — пользователь передумал. */
    export(req: ExportRequest): Promise<ExportResult | null>
    /** Спросить, какой файл открыть. null — пользователь передумал. */
    open(): Promise<ImportPreview | null>
    /** Расшифровать открытый файл паролем. */
    unlock(token: string, password: string): Promise<ImportPreview>
    apply(req: ImportRequest): Promise<ImportResult>
    /** Закрыть открытый файл, ничего не загружая. */
    discard(token: string): void
  }
  /**
   * Веб-панели серверов: страница открывается во вкладке, все её запросы идут через
   * подключение вкладки-терминала (как будто браузер запущен на самом сервере).
   */
  web: {
    /** Вкладка веб-панели открылась: подготовить путь через сервер её сессии. */
    attach(tabId: string, connId: string): Promise<WebAttachResult>
    /** Вкладка закрылась: последняя вкладка сервера закрывает и путь через него. */
    detach(tabId: string): void
    /** Найти на сервере веб-страницы (что слушает порты и отвечает по HTTP). */
    scan(sessionId: string, jobId: string): Promise<WebScanResult>
    cancelScan(jobId: string): void
    /** Почему не открылся адрес (по последней попытке соединиться через сервер). */
    problem(tabId: string, url: string): Promise<WebProblem | null>
    /** Открыть страницу в браузере компьютера (через порт на 127.0.0.1); ответ — открытый адрес. */
    external(tabId: string, url: string): Promise<string>
    /** Забыть входы, cookies и сохранённые данные страниц этого сервера. */
    forget(sessionId: string): Promise<void>
    /** Ответ на запрос логина и пароля страницы; null — отказ. */
    authReply(id: string, credentials: { username: string; password: string } | null): void
    onAuth(cb: (req: WebAuthRequest) => void): Unsubscribe
    onAuthCancel(cb: (id: string) => void): Unsubscribe
    onKey(cb: (e: WebKeyEvent) => void): Unsubscribe
    onWindow(cb: (e: WebWindowEvent) => void): Unsubscribe
    onDownload(cb: (e: WebDownloadEvent) => void): Unsubscribe
    onZoom(cb: (e: WebZoomEvent) => void): Unsubscribe
  }
  /** Диагностика подключения к серверу сессии (без входа на сам сервер). */
  diag: {
    /** Проверить пути до сервера; ход — в onProgress, итог — в ответе. */
    run(req: DiagRequest): Promise<DiagReport>
    cancel(jobId: string): void
    onProgress(cb: (r: DiagReport) => void): Unsubscribe
  }
  /** Обзор серверов на стартовом экране. */
  monitor: {
    /** Какие серверы на обзоре и виден ли он (тогда опрос чаще). Пустой список — ничего не опрашивать. */
    watch(sessionIds: string[], visible: boolean): void
    /** Состояние и история графиков (за сутки) для этих серверов. */
    snapshot(sessionIds: string[]): Promise<MonitorSnapshot>
    /** Подключиться снова сейчас (в том числе после «нужен вход»). */
    retry(sessionId: string): void
    onUpdate(cb: (u: MonitorUpdate) => void): Unsubscribe
  }
  usage: {
    /** Когда подключались к сессиям (для «частых» и «недавних») и какие файлы открывали. */
    load(): Promise<UsageSnapshot>
    /** Открыли файл на сервере — запомнить для быстрого перехода. */
    addFile(sessionId: string, path: string): void
    /** Файл или папку переименовали/переместили (to) или удалили (null) — поправить недавние файлы. */
    moveFiles(sessionId: string, from: string, to: string | null): void
  }
  sftp: {
    home(connId: string): Promise<string>
    list(connId: string, path: string): Promise<RemoteEntry[]>
    stat(connId: string, path: string): Promise<RemoteEntry>
    readText(connId: string, path: string): Promise<ReadTextResult>
    writeText(req: SaveTextRequest): Promise<SaveTextResult>
    mkdir(connId: string, path: string): Promise<void>
    createFile(connId: string, path: string): Promise<void>
    rename(connId: string, from: string, to: string): Promise<void>
    remove(connId: string, path: string): Promise<void>
    /** Скачать на компьютер. Возвращает id передачи или null, если пользователь отменил выбор папки. */
    download(connId: string, paths: string[]): Promise<string | null>
    /** Загрузить на сервер в папку remoteDir. */
    upload(connId: string, remoteDir: string, source: UploadSource): Promise<string | null>
    cancelTransfer(jobId: string): void
    onTransfer(cb: (job: TransferJob) => void): Unsubscribe
  }
  files: {
    /** Путь к файлу, перетащенному из Проводника. */
    pathForFile(file: File): string
    /**
     * Перетаскивание из дерева в Проводник: окно ставит в перетаскивание ссылку
     * termion-dl://get/<token>/<имя>, а главный процесс отдаёт по ней файл с сервера
     * (или zip, если перетаскивают папку либо несколько объектов), когда Проводник попросит.
     */
    registerDragOut(token: string, connId: string, paths: string[], title: string): void
  }
}
