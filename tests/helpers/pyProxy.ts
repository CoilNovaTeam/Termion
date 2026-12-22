// Настоящий прокси Termion (termion-proxy.py) на 127.0.0.1 для тестов: тот же файл,
// что ставится на серверы. Нужен Python 3; без него такие тесты пропускаются.
// Запуск прокси живёт в sshServer.ts (тестовый сервер тоже его запускает), здесь — удобные обёртки.

import { proxyUserEntry } from '../../src/main/proxy/provision'
import { findPython, freePort, startPyProxyWithConfig, type PyProxy } from './sshServer'

export { PROXY_SCRIPT, findPython, freePort, startPyProxyWithConfig, type PyProxy } from './sshServer'

export async function startPyProxy(users: Array<{ name: string; password: string }>, python = findPython()): Promise<PyProxy> {
  const port = await freePort()
  const config = JSON.stringify({ port, users: users.map((u) => proxyUserEntry(u.name, u.password)) })
  return startPyProxyWithConfig(config, python)
}
