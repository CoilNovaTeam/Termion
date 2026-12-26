// Мост между окном и главным процессом. Окно не имеет доступа к Node.js —
// только к этому узкому набору функций (window.termion).

import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { CloseInfo, TermionApi } from '@shared/api'
import { IPC } from '@shared/ipc'

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, payload: T) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const sftp = (op: string, args: Record<string, unknown>) => ipcRenderer.invoke(IPC.sftpCall, op, args)

const api: TermionApi = {
  app: {
    info: () => ipcRenderer.invoke(IPC.appInfo),
    openDataDir: () => ipcRenderer.invoke(IPC.openDataDir),
    openExternal: (url) => ipcRenderer.invoke(IPC.openExternal, url),
    showInFolder: (path) => ipcRenderer.invoke(IPC.showInFolder, path),
    onBeforeClose: (cb) =>
      subscribe<CloseInfo>(IPC.evBeforeClose, (info) => {
        ipcRenderer.send(IPC.appCloseAck)
        cb(info).then(
          (proceed) => ipcRenderer.send(IPC.appCloseReady, proceed),
          () => ipcRenderer.send(IPC.appCloseReady, true)
        )
      }),
    notify: (n) => ipcRenderer.send(IPC.appNotify, n),
    onNotifyClick: (cb) => subscribe<string>(IPC.evNotifyClick, cb)
  },
  sessions: {
    load: () => ipcRenderer.invoke(IPC.sessionsLoad),
    save: (tree) => ipcRenderer.invoke(IPC.sessionsSave, tree)
  },
  proxies: {
    list: () => ipcRenderer.invoke(IPC.proxiesList),
    save: (req) => ipcRenderer.invoke(IPC.proxySave, req),
    remove: (id) => ipcRenderer.invoke(IPC.proxyRemove, id),
    reveal: (id) => ipcRenderer.invoke(IPC.proxyReveal, id),
    check: (draft, sessionId) => ipcRenderer.invoke(IPC.proxyCheck, draft, sessionId ?? null),
    create: (req) => ipcRenderer.invoke(IPC.proxyCreate, req),
    uninstall: (id, sudoPassword) => ipcRenderer.invoke(IPC.proxyUninstall, id, sudoPassword ?? null),
    changeLogin: (req) => ipcRenderer.invoke(IPC.proxyChangeLogin, req),
    cancel: (jobId) => ipcRenderer.send(IPC.proxyCancel, jobId),
    onProgress: (cb) => subscribe(IPC.evProxyProgress, cb)
  },
  services: {
    list: (connId, sudoPassword) => ipcRenderer.invoke(IPC.servicesList, connId, sudoPassword ?? null),
    action: (req) => ipcRenderer.invoke(IPC.servicesAction, req),
    logs: (req) => ipcRenderer.invoke(IPC.servicesLogs, req),
    follow: (req) => ipcRenderer.invoke(IPC.servicesFollow, req),
    stopFollow: (connId, jobId) => ipcRenderer.send(IPC.servicesStopFollow, connId, jobId),
    onLog: (cb) => subscribe(IPC.evServicesLog, cb)
  },
  web: {
    attach: (tabId, connId) => ipcRenderer.invoke(IPC.webAttach, tabId, connId),
    detach: (tabId) => ipcRenderer.send(IPC.webDetach, tabId),
    scan: (sessionId, jobId) => ipcRenderer.invoke(IPC.webScan, sessionId, jobId),
    cancelScan: (jobId) => ipcRenderer.send(IPC.webCancelScan, jobId),
    problem: (tabId, url) => ipcRenderer.invoke(IPC.webProblem, tabId, url),
    external: (tabId, url) => ipcRenderer.invoke(IPC.webExternal, tabId, url),
    forget: (sessionId) => ipcRenderer.invoke(IPC.webForget, sessionId),
    authReply: (id, credentials) => ipcRenderer.send(IPC.webAuthReply, id, credentials),
    onAuth: (cb) => subscribe(IPC.evWebAuth, cb),
    onAuthCancel: (cb) => subscribe(IPC.evWebAuthCancel, cb),
    onKey: (cb) => subscribe(IPC.evWebKey, cb),
    onWindow: (cb) => subscribe(IPC.evWebWindow, cb),
    onDownload: (cb) => subscribe(IPC.evWebDownload, cb),
    onZoom: (cb) => subscribe(IPC.evWebZoom, cb)
  },
  transfer: {
    export: (req) => ipcRenderer.invoke(IPC.transferExport, req),
    open: () => ipcRenderer.invoke(IPC.transferOpen),
    unlock: (token, password) => ipcRenderer.invoke(IPC.transferUnlock, token, password),
    apply: (req) => ipcRenderer.invoke(IPC.transferApply, req),
    discard: (token) => ipcRenderer.send(IPC.transferDiscard, token)
  },
  diag: {
    run: (req) => ipcRenderer.invoke(IPC.diagRun, req),
    cancel: (jobId) => ipcRenderer.send(IPC.diagCancel, jobId),
    onProgress: (cb) => subscribe(IPC.evDiagProgress, cb)
  },
  monitor: {
    watch: (ids, visible) => ipcRenderer.send(IPC.monitorWatch, ids, visible),
    snapshot: (ids) => ipcRenderer.invoke(IPC.monitorSnapshot, ids),
    retry: (id) => ipcRenderer.send(IPC.monitorRetry, id),
    onUpdate: (cb) => subscribe(IPC.evMonitor, cb)
  },
  usage: {
    load: () => ipcRenderer.invoke(IPC.usageLoad),
    addFile: (sessionId, path) => ipcRenderer.send(IPC.usageAddFile, sessionId, path),
    moveFiles: (sessionId, from, to) => ipcRenderer.send(IPC.usageMoveFiles, sessionId, from, to)
  },
  macros: {
    load: () => ipcRenderer.invoke(IPC.macrosLoad),
    save: (macros) => ipcRenderer.invoke(IPC.macrosSave, macros)
  },
  secrets: {
    status: (sessionId) => ipcRenderer.invoke(IPC.secretsStatus, sessionId),
    setPassword: (sessionId, password) => ipcRenderer.invoke(IPC.secretsSetPassword, sessionId, password)
  },
  settings: {
    load: () => ipcRenderer.invoke(IPC.settingsLoad),
    save: (settings) => ipcRenderer.invoke(IPC.settingsSave, settings)
  },
  dialogs: {
    pickKeyFile: () => ipcRenderer.invoke(IPC.dialogPickKey)
  },
  clipboard: {
    readText: () => ipcRenderer.invoke(IPC.clipboardRead),
    writeText: (text) => ipcRenderer.send(IPC.clipboardWrite, text)
  },
  local: {
    shells: (refresh) => ipcRenderer.invoke(IPC.localShells, refresh === true),
    open: (req) => ipcRenderer.invoke(IPC.localOpen, req)
  },
  ssh: {
    connect: (req) => ipcRenderer.invoke(IPC.sshConnect, req),
    write: (connId, data, binary) => ipcRenderer.send(IPC.sshWrite, connId, data, binary === true),
    resize: (connId, cols, rows) => ipcRenderer.send(IPC.sshResize, connId, cols, rows),
    ack: (connId, bytes) => ipcRenderer.send(IPC.sshAck, connId, bytes),
    disconnect: (connId) => ipcRenderer.send(IPC.sshDisconnect, connId),
    reset: () => ipcRenderer.invoke(IPC.sshReset),
    stats: (connId, mode) => ipcRenderer.invoke(IPC.sshStats, connId, mode),
    respond: (promptId, response) => ipcRenderer.send(IPC.sshPromptResponse, promptId, response),
    tunnelStart: (connId, tunnelId) => ipcRenderer.invoke(IPC.sshTunnelStart, connId, tunnelId),
    tunnelStop: (connId, tunnelId) => ipcRenderer.send(IPC.sshTunnelStop, connId, tunnelId),
    tunnels: (connId) => ipcRenderer.invoke(IPC.sshTunnels, connId),
    onTunnel: (cb) => subscribe(IPC.evSshTunnel, cb),
    onData: (cb) => subscribe(IPC.evSshData, cb),
    onState: (cb) => subscribe(IPC.evSshState, cb),
    onNotice: (cb) => subscribe(IPC.evSshNotice, cb),
    onInfo: (cb) => subscribe(IPC.evSshInfo, cb),
    onPrompt: (cb) => subscribe(IPC.evSshPrompt, cb),
    onPromptCancel: (cb) => subscribe<string>(IPC.evSshPromptCancel, cb)
  },
  sftp: {
    home: (connId) => sftp('home', { connId }),
    list: (connId, path) => sftp('list', { connId, path }),
    stat: (connId, path) => sftp('stat', { connId, path }),
    readText: (connId, path) => sftp('readText', { connId, path }),
    writeText: (req) => sftp('writeText', { ...req }),
    mkdir: (connId, path) => sftp('mkdir', { connId, path }),
    createFile: (connId, path) => sftp('createFile', { connId, path }),
    rename: (connId, from, to) => sftp('rename', { connId, from, to }),
    remove: (connId, path) => sftp('remove', { connId, path }),
    download: (connId, paths) => sftp('download', { connId, paths }),
    upload: (connId, remoteDir, source) => sftp('upload', { connId, remoteDir, source }),
    cancelTransfer: (jobId) => ipcRenderer.send(IPC.sftpCancelTransfer, jobId),
    onTransfer: (cb) => subscribe(IPC.evTransfer, cb)
  },
  files: {
    pathForFile: (file) => webUtils.getPathForFile(file),
    registerDragOut: (token, connId, paths, title) => ipcRenderer.send(IPC.dragOutRegister, token, connId, paths, title)
  }
}

contextBridge.exposeInMainWorld('termion', api)
