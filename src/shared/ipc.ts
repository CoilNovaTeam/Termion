// Имена каналов IPC между главным процессом и окном.

export const IPC = {
  appInfo: 'app:info',
  openDataDir: 'app:open-data-dir',
  openExternal: 'app:open-external',
  appCloseAck: 'app:close-ack',
  appCloseReady: 'app:close-ready',
  evBeforeClose: 'app:ev:before-close',
  appNotify: 'app:notify',
  evNotifyClick: 'app:ev:notify-click',

  sessionsLoad: 'sessions:load',
  sessionsSave: 'sessions:save',
  macrosLoad: 'macros:load',
  macrosSave: 'macros:save',

  secretsStatus: 'secrets:status',
  secretsSetPassword: 'secrets:set-password',

  settingsLoad: 'settings:load',
  settingsSave: 'settings:save',

  dialogPickKey: 'dialog:pick-key',

  clipboardRead: 'clipboard:read',
  clipboardWrite: 'clipboard:write',

  sshConnect: 'ssh:connect',
  sshWrite: 'ssh:write',
  sshResize: 'ssh:resize',
  sshAck: 'ssh:ack',
  sshDisconnect: 'ssh:disconnect',
  sshReset: 'ssh:reset',
  sshStats: 'ssh:stats',
  localShells: 'local:shells',
  localOpen: 'local:open',
  sshPromptResponse: 'ssh:prompt-response',
  sshTunnelStart: 'ssh:tunnel-start',
  sshTunnelStop: 'ssh:tunnel-stop',
  sshTunnels: 'ssh:tunnels',

  proxiesList: 'proxies:list',
  proxySave: 'proxies:save',
  proxyRemove: 'proxies:remove',
  proxyReveal: 'proxies:reveal',
  proxyCheck: 'proxies:check',
  proxyCreate: 'proxies:create',
  proxyUninstall: 'proxies:uninstall',
  proxyCancel: 'proxies:cancel',
  evProxyProgress: 'proxies:ev:progress',

  monitorWatch: 'monitor:watch',
  monitorSnapshot: 'monitor:snapshot',
  monitorRetry: 'monitor:retry',
  usageLoad: 'usage:load',
  usageAddFile: 'usage:add-file',
  usageMoveFiles: 'usage:move-files',
  evMonitor: 'monitor:ev:update',

  sftpCall: 'sftp:call',
  sftpCancelTransfer: 'sftp:cancel-transfer',
  dragOutRegister: 'files:drag-out-register',
  showInFolder: 'app:show-in-folder',
  evTransfer: 'sftp:ev:transfer',

  // события главный процесс → окно
  evSshData: 'ssh:ev:data',
  evSshState: 'ssh:ev:state',
  evSshNotice: 'ssh:ev:notice',
  evSshInfo: 'ssh:ev:info',
  evSshPrompt: 'ssh:ev:prompt',
  evSshPromptCancel: 'ssh:ev:prompt-cancel',
  evSshTunnel: 'ssh:ev:tunnel'
} as const
