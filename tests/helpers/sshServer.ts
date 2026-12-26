// Локальный SSH-сервер для тестов (на базе ssh2.Server). Слушает 127.0.0.1 на свободном порту.
// Умеет: вход по паролю/ключу/keyboard-interactive, простую оболочку, SFTP поверх настоящей
// временной папки на диске (её корень — «/» сервера, домашняя папка — /home/tester)
// и проброс портов в обе стороны (direct-tcpip и tcpip-forward) — только на 127.0.0.1.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ssh2 from 'ssh2'
import type { Attributes, Connection, ParsedKey, ServerChannel, SFTPWrapper } from 'ssh2'

// ssh2 — CommonJS-пакет; так модуль работает и в vitest, и в node (scripts/e2e.mjs).
const { Server, utils } = ssh2
const { STATUS_CODE, flagsToString } = utils.sftp

export const TEST_USER = 'tester'
export const TEST_HOME = '/home/tester'

export interface TestServerOptions {
  /**
   * Имена, известные только этому серверу (как адреса внутренней сети): direct-tcpip к ним
   * идёт на указанный адрес. Так проверяется «с компьютера не дойти, а через сервер — можно».
   */
  hosts?: Record<string, string>
  /** Пароль, который принимает сервер (для password и keyboard-interactive). */
  password?: string
  /** Открытые ключи клиентов, которым разрешён вход. */
  clientKeys?: ParsedKey[]
  /** Какие способы входа сервер объявляет. По умолчанию: publickey, password. */
  methods?: Array<'password' | 'publickey' | 'keyboard-interactive'>
  /** Приватный ключ сервера (OpenSSH). По умолчанию генерируется ed25519. */
  hostKey?: string
  /** Папка на диске, которая станет файловой системой сервера (включает SFTP). */
  sftpRoot?: string
  /** Владелец (uid) файлов по пути; по умолчанию 0. Новые файлы всегда получают uid 0. */
  ownerOf?: (path: string) => number
  /** Сколько имён отдавать за один ответ READDIR (OpenSSH — около 100). Infinity — все сразу. */
  readdirBatch?: number
  /** Отказывать в выполнении команд (как сервер, где разрешён только SFTP). */
  denyExec?: boolean
  /** Запрещать смену владельца (как у обычного пользователя без прав root). */
  denyChown?: boolean
  /** Чем этот «Linux» отличается от стандартного (для нескольких разных серверов в одном тесте). */
  fakeLinux?: FakeLinux
  /**
   * «Сервер», на который можно поставить прокси Termion: понимает id -u, sudo и скрипты
   * установки и удаления, а сам прокси запускает настоящий (termion-proxy.py) на 127.0.0.1.
   */
  proxyHost?: FakeProxyHost
  /** Службы systemd, контейнеры Docker и журнал (для панели служб). Права — как в proxyHost. */
  services?: FakeServices
  /**
   * Что «слушает» сервер — для поиска веб-панелей: вывод `ss -tlnp` и/или /proc/net/tcp.
   * Сами порты — настоящие, на 127.0.0.1 компьютера (direct-tcpip идёт туда).
   */
  webListen?: { ss?: string; proc?: string }
}

export interface FakeUnit {
  name: string
  description: string
  active: 'active' | 'inactive' | 'failed'
  sub: string
  enabled: string
  /** Не запускается: start и restart заканчиваются ошибкой. */
  broken?: boolean
}

export interface FakeContainer {
  id: string
  name: string
  image: string
  state: 'running' | 'exited'
  status: string
  ports?: string
  logs?: string[]
}

export interface FakeServices {
  units: FakeUnit[]
  /** Контейнеры; undefined — Docker не установлен. */
  containers?: FakeContainer[]
  /** Docker доступен только с правами root (пользователь не в группе docker). */
  dockerRootOnly?: boolean
  /** Журнал служб: имя → строки. */
  journal?: Record<string, string[]>
  /** Журнал систем виден только root. */
  journalRootOnly?: boolean
  /** Что выполнялось: «systemctl restart nginx.service root». */
  log: string[]
}

export interface FakeProxyHost {
  /** uid пользователя: 0 — root (по умолчанию). */
  uid?: number
  /** Пароль sudo; undefined — sudo без пароля, null — sudo нет. */
  sudoPassword?: string | null
  /** Чего на сервере нет. */
  missing?: 'python' | 'systemd'
}

export interface FakeLinux {
  os?: string
  /** Насколько занят корневой диск, %. По умолчанию 48. */
  rootUsedPct?: number
}

export interface TestServer {
  port: number
  hostKey: ParsedKey
  hostKeyBase64: string
  /** Размеры терминала, которые присылал клиент (pty и window-change). */
  sizes: Array<{ cols: number; rows: number }>
  /** Строки, которые клиент ввёл в оболочку. */
  lines: string[]
  /** Сколько раз к серверу подключались (TCP), за всё время. */
  accepted: number
  /** Команды exec и текст, пришедший им на stdin (для proxyHost). */
  execs: Array<{ command: string; stdin: string }>
  /** Запущенные прокси Termion: служба → порт на 127.0.0.1. */
  proxies: Map<string, PyProxy>
  /** Путь на диске для пути сервера (только при sftpRoot). */
  real(path: string): string
  close(): Promise<void>
}

/**
 * Пара ключей ed25519. Генератор ssh2 примерно в одном случае из 256 теряет ведущий нулевой
 * байт ключа, и такой ключ потом не читает сам ssh2 (ключи из ssh-keygen этим не страдают) —
 * поэтому негодную пару просто создаём заново.
 */
function ed25519Pair(passphrase?: string): { private: string; public: string } {
  for (let attempt = 0; ; attempt++) {
    const pair = passphrase
      ? utils.generateKeyPairSync('ed25519', { passphrase, cipher: 'aes256-ctr', rounds: 4 })
      : utils.generateKeyPairSync('ed25519')
    let parsed: unknown
    try {
      parsed = utils.parseKey(pair.private, passphrase)
    } catch (err) {
      parsed = err
    }
    if (!(parsed instanceof Error) || attempt >= 20) return pair
  }
}

export function generateKey(passphrase?: string): { private: string; public: string; parsed: ParsedKey } {
  const pair = ed25519Pair(passphrase)
  const parsed = utils.parseKey(pair.public)
  if (parsed instanceof Error) throw parsed
  return { private: pair.private, public: pair.public, parsed: Array.isArray(parsed) ? parsed[0] : parsed }
}

const sameBuffer = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b)

// ---------- прокси Termion (termion-proxy.py) ----------
// Здесь, а не в pyProxy.ts: этот файл запускается и прямо в node (scripts/e2e.mjs), без сборщика.

export const PROXY_SCRIPT = fileURLToPath(new URL('../../src/main/proxy/termion-proxy.py', import.meta.url))
// Те же пометки, что в src/main/proxy/provision.ts (сверяются в tests/proxy.test.ts).
export const FAKE_INSTALL_MARK = '# termion-proxy install'
export const FAKE_REMOVE_MARK = '# termion-proxy remove'
export const FAKE_CHANGE_MARK = '# termion-proxy change'
export const FAKE_SUDO_CHECK = "sudo -k -S -p '' -v"
export const FAKE_SUDO_RUN = "sudo -k -S -p '' sh -s"

let foundPython: string | null | undefined

/** Команда Python 3 или null. */
export function findPython(): string | null {
  if (foundPython !== undefined) return foundPython
  foundPython = null
  for (const cmd of ['python3', 'python']) {
    const r = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    if (r.status === 0 && r.stdout.trim() === '3') {
      foundPython = cmd
      break
    }
  }
  return foundPython
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

export interface PyProxy {
  port: number
  process: ChildProcess
  /** Что прокси писал в stderr. */
  log(): string
  stop(): Promise<void>
}

/** Запустить прокси с готовым текстом настроек (как он лежит на сервере). host всегда 127.0.0.1. */
export async function startPyProxyWithConfig(config: string, python = findPython()): Promise<PyProxy> {
  if (!python) throw new Error('Нет Python 3')
  const parsed = JSON.parse(config) as Record<string, unknown>
  // Только на 127.0.0.1: тестам не нужен открытый в сеть порт (и брандмауэр Windows не спросит).
  parsed.host = '127.0.0.1'
  const dir = fs.mkdtempSync(join(tmpdir(), 'termion-pyproxy-'))
  const file = join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify(parsed))
  const child = spawn(python, [PROXY_SCRIPT, file], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  let stderr = ''
  child.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
  const cleanup = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // не страшно
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Прокси не запустился: ${stderr}`)), 15_000)
      child.stderr?.on('data', () => {
        if (!/listening on port/.test(stderr)) return
        clearTimeout(timer)
        resolve()
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`Прокси завершился (${code}): ${stderr}`))
      })
    })
  } catch (err) {
    child.kill()
    cleanup()
    throw err
  }
  return {
    port: Number(parsed.port),
    process: child,
    log: () => stderr,
    stop: () =>
      new Promise<void>((resolve) => {
        const done = () => {
          cleanup()
          resolve()
        }
        if (child.exitCode !== null || child.signalCode !== null) return done()
        child.once('exit', done)
        child.kill()
      })
  }
}

/** Ответ «сервера» на скрипт установки прокси Termion: те же строки @@, что пишет настоящий. */
async function fakeProxyInstall(script: string, host: FakeProxyHost, root: boolean, proxies: Map<string, PyProxy>): Promise<string> {
  const out = ['@@STEP check']
  const finish = (fail?: string) => (fail ? [...out, `@@FAIL ${fail}`] : out).join('\n') + '\n'
  if (!root) return finish('not-root')
  out.push('@@INFO os=Ubuntu 24.04.1 LTS')
  if (host.missing === 'python') return finish('no-python')
  out.push('@@INFO python=3.12.3')
  if (host.missing === 'systemd') return finish('no-systemd')
  const unit = /^UNIT=(\S+)$/m.exec(script)?.[1]
  const conf = /<<'(TERMION_CONF\w*)'\n([\s\S]*?)\n\1\n/.exec(script)?.[2]
  if (!unit || !conf) return finish('failed')
  if (proxies.has(unit)) return finish('port-busy')
  out.push('@@STEP install', '@@STEP start')
  try {
    proxies.set(unit, await startPyProxyWithConfig(conf))
  } catch (err) {
    out.push(...String((err as Error).message).split('\n').map((l) => `@@LOG ${l}`))
    return finish('start')
  }
  out.push('@@INFO firewall=none', '@@DONE')
  return finish()
}

async function fakeProxyRemove(script: string, root: boolean, proxies: Map<string, PyProxy>): Promise<string> {
  if (!root) return '@@FAIL not-root\n'
  const unit = /^UNIT=(\S+)$/m.exec(script)?.[1]
  const proxy = unit ? proxies.get(unit) : undefined
  if (unit) proxies.delete(unit)
  await proxy?.stop()
  return '@@STEP remove\n@@DONE\n'
}

/** Смена логина и пароля: прокси перезапускается с новыми настройками (как systemctl restart). */
async function fakeProxyChange(script: string, root: boolean, proxies: Map<string, PyProxy>): Promise<string> {
  if (!root) return '@@FAIL not-root\n'
  const unit = /^UNIT=(\S+)$/m.exec(script)?.[1]
  const conf = /<<'(TERMION_CONF\w*)'\n([\s\S]*?)\n\1\n/.exec(script)?.[2]
  const old = unit ? proxies.get(unit) : undefined
  if (!unit || !conf || !old) return '@@FAIL missing\n'
  await old.stop()
  // Порт только что освободился — на Windows он иногда занят ещё мгновение.
  for (let i = 0; ; i++) {
    try {
      proxies.set(unit, await startPyProxyWithConfig(conf))
      break
    } catch (err) {
      if (i >= 10) return `@@STEP change\n@@LOG ${String((err as Error).message).split('\n')[0]}\n@@FAIL start\n`
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  return '@@STEP change\n@@STEP restart\n@@DONE\n'
}

/** Команды, которыми Termion узнаёт права на «сервере» с proxyHost. null — не такая команда. */
function fakePrivilegeCommand(command: string, stdin: string, host: FakeProxyHost): { code: number; out: string } | null {
  const uid = host.uid ?? 0
  if (command === 'id -u') return { code: 0, out: `${uid}\n` }
  if (command === "sh -c 'command -v sudo'") return host.sudoPassword === null ? { code: 1, out: '' } : { code: 0, out: '/usr/bin/sudo\n' }
  if (command === 'sudo -n true') {
    if (host.sudoPassword === null) return { code: 127, out: 'sh: 1: sudo: not found\n' }
    return host.sudoPassword === undefined ? { code: 0, out: '' } : { code: 1, out: 'sudo: a password is required\n' }
  }
  if (command === FAKE_SUDO_CHECK) {
    const line = stdin.split('\n')[0]
    return host.sudoPassword && line === host.sudoPassword ? { code: 0, out: '' } : { code: 1, out: 'Sorry, try again.\nsudo: 1 incorrect password attempt\n' }
  }
  return null
}

// ---------- службы и Docker (src/main/ssh/services.ts) ----------

const SVC = '@@TSVC:'
const SVC_SCRIPT = /^LC_ALL=C; export LC_ALL\n/

function serviceLines(f: FakeServices): { units: string[]; files: string[] } {
  return {
    units: [
      ...f.units.filter((u) => u.active !== 'inactive' || u.enabled !== 'disabled').map((u) => `${u.name} loaded ${u.active} ${u.sub} ${u.description}`),
      // Как в настоящем systemd: ссылка на несуществующую службу.
      'ghost.service not-found inactive dead ghost.service'
    ],
    files: f.units.map((u) => `${u.name} ${u.enabled} enabled`)
  }
}

function dockerLines(f: FakeServices, root: boolean): { lines: string[]; rc: number } {
  if (f.dockerRootOnly && !root) {
    return {
      lines: ['permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.24/containers/json?all=1": dial unix /var/run/docker.sock: connect: permission denied'],
      rc: 1
    }
  }
  return {
    lines: (f.containers ?? []).map((c) =>
      JSON.stringify({ ID: c.id, Names: c.name, Image: c.image, State: c.state, Status: c.status, Ports: c.ports ?? '', Command: '"docker-entrypoint.sh"' })
    ),
    rc: 0
  }
}

/** Ответ на скрипт панели служб; null — это не её скрипт. follow — журнал «следить». */
export function fakeServicesRun(script: string, root: boolean, f: FakeServices): { out: string; code: number; follow?: string[] } | null {
  // Скрипты панели служб: с метками @@TSVC или журнал (journalctl, docker logs). Сбор сведений о сервере — не наш.
  if (!script.includes(SVC) && !(SVC_SCRIPT.test(script) && /^(?:exec )?(?:journalctl -u |docker logs )/m.test(script))) return null
  const out: string[] = ['Welcome! (вывод .bashrc)']
  const lines = script.split('\n')
  const action = /^systemctl (start|stop|restart|enable|disable) -- '([^']+)' 2>&1$/m.exec(script)
  const dockerAction = /^docker (start|stop|restart) '([a-f0-9]+)' 2>&1$/m.exec(script)
  const journal = /^(?:exec )?journalctl -u '([^']+)' -n (\d+) --no-pager -o short-iso( -f)? 2>&1$/m.exec(script)
  const dockerLogs = /^(?:exec )?docker logs --tail (\d+) --timestamps( -f)? '([a-f0-9]+)' 2>&1$/m.exec(script)

  const marked = /^echo '@@TSVC:out'$/m.test(script)
  if (marked) out.push(`${SVC}out`)
  if (action) {
    const [, verb, name] = action
    f.log.push(`systemctl ${verb} ${name}${root ? ' root' : ''}`)
    const unit = f.units.find((u) => u.name === name)
    if (!root) out.push(`Failed to ${verb} ${name}: Interactive authentication required.`, `${SVC}rc 1`)
    else if (!unit) out.push(`Failed to ${verb} ${name}: Unit ${name} not found.`, `${SVC}rc 5`)
    else if ((verb === 'start' || verb === 'restart') && unit.broken) {
      unit.active = 'failed'
      unit.sub = 'failed'
      out.push(`Job for ${name} failed because the control process exited with error code.`, `See "systemctl status ${name}" and "journalctl -xeu ${name}" for details.`, `${SVC}rc 1`)
    } else {
      if (verb === 'start' || verb === 'restart') Object.assign(unit, { active: 'active', sub: 'running' })
      if (verb === 'stop') Object.assign(unit, { active: 'inactive', sub: 'dead' })
      if (verb === 'enable') unit.enabled = 'enabled'
      if (verb === 'disable') unit.enabled = 'disabled'
      out.push(`${SVC}rc 0`)
    }
    return { out: out.join('\n') + '\n', code: 0 }
  }
  if (dockerAction) {
    const [, verb, id] = dockerAction
    f.log.push(`docker ${verb} ${id.slice(0, 12)}${root ? ' root' : ''}`)
    const c = f.containers?.find((x) => x.id === id)
    if (f.dockerRootOnly && !root) out.push('permission denied while trying to connect to the Docker daemon socket', `${SVC}rc 1`)
    else if (!c) out.push(`Error response from daemon: No such container: ${id}`, `${SVC}rc 1`)
    else {
      if (verb === 'stop') Object.assign(c, { state: 'exited', status: 'Exited (0) 1 second ago' })
      else Object.assign(c, { state: 'running', status: 'Up 1 second' })
      out.push(id, `${SVC}rc 0`)
    }
    return { out: out.join('\n') + '\n', code: 0 }
  }
  if (journal) {
    const [, name, n, follow] = journal
    if (f.journalRootOnly && !root) {
      out.push(
        'Hint: You are currently not seeing messages from other users and the system.',
        "      Users in groups 'adm', 'systemd-journal' can see all messages.",
        '      Pass -q to turn off this notice.',
        '-- No entries --'
      )
      return { out: out.join('\n') + '\n', code: 1 }
    }
    const all = f.journal?.[name] ?? ['-- No entries --']
    const tail = all.slice(-Number(n))
    return follow ? { out: out.join('\n') + '\n', code: 0, follow: tail } : { out: [...out, ...tail].join('\n') + '\n', code: 0 }
  }
  if (dockerLogs) {
    const [, n, follow, id] = dockerLogs
    const c = f.containers?.find((x) => x.id === id)
    if (!c) return { out: [...out, `Error response from daemon: No such container: ${id}`].join('\n') + '\n', code: 1 }
    const tail = (c.logs ?? []).slice(-Number(n))
    return follow ? { out: out.join('\n') + '\n', code: 0, follow: tail } : { out: [...out, ...tail].join('\n') + '\n', code: 0 }
  }
  // Список (целиком или только Docker).
  let i = 0
  while (i < lines.length) {
    const m = /^\s*echo '@@TSVC:(\w[\w-]*)'$/.exec(lines[i])
    i++
    if (!m) continue
    const name = m[1]
    if (name === 'units') out.push(`${SVC}units`, ...serviceLines(f).units)
    else if (name === 'files') out.push(`${SVC}files`, ...serviceLines(f).files)
    else if (name === 'docker') {
      if (!f.containers) continue
      const d = dockerLines(f, root)
      out.push(`${SVC}docker`, ...d.lines, `${SVC}docker-rc ${d.rc}`)
    } else if (name === 'end') out.push(`${SVC}end`)
  }
  return { out: out.join('\n') + '\n', code: 0 }
}

// ---------- «Linux» для сбора сведений о сервере ----------
// Ответ «Linux-сервера» на скрипт сбора сведений (src/main/ssh/serverStats.ts).
// Счётчики растут со временем: загрузка ЦП ≈ 25 %, сеть ≈ 50 КБ/с вниз и 2 КБ/с вверх,
// процесс node ≈ 10 % ядра. Все данные выдуманные (адреса — из документационных диапазонов).

const MARK = '@@TERMION:'
const started = Date.now()

function rootLine(pct: number | undefined): string {
  if (pct === undefined) return '/dev/vda1         40470732 18234567  20145678      48% /'
  const total = 40470732
  const used = Math.round((total * pct) / 100)
  return `/dev/vda1         ${total} ${used}  ${total - used}      ${Math.round(pct)}% /`
}

function content(name: string, extraSeconds: number, fake: FakeLinux = {}): string[] {
  const t = (Date.now() - started) / 1000 + extraSeconds
  const up = 1000 + t
  switch (name) {
    case 'host':
      return ['web-1']
    case 'os':
      return [`PRETTY_NAME="${fake.os ?? 'Ubuntu 24.04.1 LTS'}"`, 'NAME="Ubuntu"', 'VERSION_ID="24.04"']
    case 'uname':
      return ['Linux 6.8.0-45-generic x86_64']
    case 'cpumodel':
      return ['Model name:                      Intel(R) Xeon(R) Gold 6140 CPU @ 2.30GHz']
    case 'nproc':
      return ['2']
    case 'virt':
      return ['kvm']
    case 'clk':
      return ['100', '4096']
    case 'load':
      return ['0.42 0.30 0.25 2/187 12345']
    case 'mem':
      return [
        'MemTotal:        4012345 kB',
        'MemFree:          512000 kB',
        'MemAvailable:    2800000 kB',
        'Buffers:          100000 kB',
        'Cached:          1500000 kB',
        'SwapTotal:       2097148 kB',
        'SwapFree:        1900000 kB'
      ]
    case 'df':
      return [
        'Filesystem     1024-blocks     Used Available Capacity Mounted on',
        'tmpfs               401236     1100    400136       1% /run',
        rootLine(fake.rootUsedPct),
        'tmpfs              2006172        0   2006172       0% /dev/shm',
        '/dev/vda15          106858     6186    100672       6% /boot/efi',
        '/dev/loop0           65536    65536         0     100% /snap/core20/2318',
        'overlay           40470732 18234567  20145678      48% /var/lib/docker/overlay2/abc/merged',
        '/dev/vdb1         103080224 41231089  56590000      43% /mnt/data backup'
      ]
    case 'uptime':
    case 'uptime2':
      return [`${up.toFixed(2)} ${(up * 1.7).toFixed(2)}`]
    case 'stat':
    case 'stat2': {
      const total = Math.round(up * 200) // 2 ядра × 100 тиков в секунду
      const idle = Math.round(total * 0.75)
      const user = total - idle
      return [`cpu  ${user} 0 0 ${idle} 0 0 0 0 0 0`]
    }
    case 'net':
    case 'net2':
      return [
        'Inter-|   Receive                                                |  Transmit',
        ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
        `    lo: ${Math.round(up * 100)} 10 0 0 0 0 0 0 ${Math.round(up * 100)} 10 0 0 0 0 0 0`,
        `  eth0: ${Math.round(up * 50000)} 900 0 0 0 0 0 0 ${Math.round(up * 2000)} 800 0 0 0 0 0 0`,
        `docker0: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0`
      ]
    case 'procs':
    case 'procs2': {
      const proc = (pid: number, name: string, ppid: number, ticks: number, rssPages: number) => {
        const rest = Array.from({ length: 22 }, () => '0')
        rest[0] = 'S'
        rest[1] = String(ppid)
        rest[11] = String(Math.round(ticks))
        rest[12] = '0'
        rest[21] = String(rssPages)
        return `${pid} (${name}) ${rest.join(' ')}`
      }
      return [
        proc(1, 'systemd', 0, up * 0.1, 3000),
        proc(812, 'node', 1, up * 10, 52000), // 10 % ядра, ~200 МБ
        proc(913, 'nginx: worker', 1, up * 2, 4000), // имя с пробелом и двоеточием
        proc(999, 'sh', 1, up * 50, 100), // сам скрипт сбора — в список не попадает
        proc(1000, 'cat', 999, up * 50, 100)
      ]
    }
    case 'self':
      return ['999']
    case 'who':
      return ['1']
    case 'ip':
      return [
        '1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever',
        '2: eth0    inet 203.0.113.10/24 brd 203.0.113.255 scope global eth0\\       valid_lft forever preferred_lft forever',
        '2: eth0    inet6 2001:db8::10/64 scope global \\       valid_lft forever preferred_lft forever',
        '2: eth0    inet6 fe80::1/64 scope link \\       valid_lft forever preferred_lft forever',
        '3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever'
      ]
    case 'docker':
      return ['web\tUp 3 days\tnginx:1.27', 'db\tUp 3 days (healthy)\tpostgres:16', 'rc=0']
    default:
      return []
  }
}

/** Вывод, который вернул бы настоящий Linux на этот скрипт. Перед ним — «мусор» из .bashrc. */
export function fakeLinuxOutput(script: string, fake?: FakeLinux): string {
  const out = ['Welcome! (вывод .bashrc, который нужно пропустить)']
  let afterSleep = false
  for (const line of script.split('\n')) {
    if (line.startsWith('sleep ')) afterSleep = true
    const m = /^echo '@@TERMION:([\w]+)'$/.exec(line.trim())
    if (!m) continue
    out.push(`${MARK}${m[1]}`, ...content(m[1], afterSleep ? 0.5 : 0, fake))
  }
  return out.join('\n') + '\n'
}

/** Простейшая оболочка: приглашение, эхо, cd и несколько команд для тестов. */
function runShell(
  stream: ServerChannel,
  server: TestServer,
  getSize: () => { cols: number; rows: number },
  hasFs: boolean
): void {
  let cwd = TEST_HOME
  const pretty = () => (cwd === TEST_HOME ? '~' : cwd.startsWith(TEST_HOME + '/') ? '~' + cwd.slice(TEST_HOME.length) : cwd)
  // Как Ubuntu: заголовок окна «user@host: папка» — по нему Termion узнаёт текущую папку.
  const prompt = () => stream.write(`\x1b]0;${TEST_USER}@test: ${pretty()}\x07${TEST_USER}@test:${pretty()}$ `)
  stream.write('Welcome to the Termion test server\r\n')
  prompt()
  let line = ''
  stream.on('data', (data: Buffer) => {
    for (const ch of data.toString('utf8')) {
      if (ch === '\r' || ch === '\n') {
        stream.write('\r\n')
        const cmd = line.trim()
        line = ''
        server.lines.push(cmd)
        if (cmd === 'exit') {
          stream.write('logout\r\n')
          stream.exit(0)
          stream.end()
          return
        }
        if (cmd.startsWith('flood ')) {
          const total = Number(cmd.slice(6))
          const chunk = Buffer.alloc(64 * 1024, 0x61)
          let sent = 0
          const pump = () => {
            while (sent < total) {
              const part = chunk.subarray(0, Math.min(chunk.length, total - sent))
              sent += part.length
              if (!stream.write(part)) {
                stream.once('drain', pump)
                return
              }
            }
            stream.write('\r\nFLOOD-DONE\r\n')
            prompt()
          }
          pump()
          return
        }
        if (/^wait \d+$/.test(cmd)) {
          // Долгая команда: приглашение вернётся через указанное число миллисекунд.
          setTimeout(() => {
            if (stream.writable) {
              stream.write('done\r\n')
              prompt()
            }
          }, Math.min(Number(cmd.slice(5)), 60_000))
          return
        }
        if (cmd === 'altscreen on' || cmd === 'altscreen off') {
          // Как полноэкранная программа (mc, nano): терминал переходит на второй экран и обратно.
          stream.write(cmd.endsWith('on') ? '\x1b[?1049h' : '\x1b[?1049l')
          prompt()
          return
        }
        if (cmd === 'size') {
          const s = getSize()
          stream.write(`${s.cols}x${s.rows}\r\n`)
        } else if (cmd === 'cd' || cmd.startsWith('cd ')) {
          let arg = cmd.slice(2).trim().replace(/^--\s+/, '').replace(/^'(.*)'$/, '$1')
          if (!arg || arg === '~') arg = TEST_HOME
          const target = posix.resolve(cwd, arg.replace(/^~(?=\/|$)/, TEST_HOME))
          let ok = !hasFs
          try {
            ok = ok || fs.statSync(server.real(target)).isDirectory()
          } catch {
            ok = false
          }
          if (ok) cwd = target
          else stream.write(`bash: cd: ${arg}: No such file or directory\r\n`)
        } else if (cmd === 'pwd') {
          stream.write(`${cwd}\r\n`)
        } else if (cmd) {
          stream.write(`echo: ${cmd}\r\n`)
        }
        prompt()
      } else if (ch === '\u007f') {
        line = line.slice(0, -1)
      } else {
        line += ch
        stream.write(ch)
      }
    }
  })
}

/** SFTP-подсистема поверх папки на диске. posix-rename обрабатывается, но сервер ssh2 его не объявляет. */
function serveSftp(sftp: SFTPWrapper, server: TestServer, opts: TestServerOptions): void {
  const handles = new Map<string, { kind: 'file'; fd: number; path: string } | { kind: 'dir'; path: string; done: boolean; offset: number }>()
  let seq = 0
  const newHandle = (value: Parameters<typeof handles.set>[1]) => {
    const h = Buffer.alloc(4)
    h.writeUInt32BE(++seq)
    handles.set(h.toString('hex'), value)
    return h
  }
  const owners = new Map<string, number>() // uid, выставленный через setstat
  const attrs = (path: string, st: fs.Stats): Attributes => ({
    mode: st.mode,
    uid: owners.get(path) ?? opts.ownerOf?.(path) ?? 0,
    gid: owners.get(path) ?? opts.ownerOf?.(path) ?? 0,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000)
  })
  const fail = (reqid: number, err: unknown) => {
    const code = (err as { code?: string }).code
    if (code === 'ENOENT') return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
    if (code === 'EACCES' || code === 'EPERM') return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED)
    return sftp.status(reqid, STATUS_CODE.FAILURE)
  }
  const guard = (reqid: number, fn: () => void) => {
    try {
      fn()
    } catch (err) {
      fail(reqid, err)
    }
  }
  const applyAttrs = (path: string, a: Attributes | undefined): boolean => {
    if (a && typeof a.uid === 'number') {
      if (opts.denyChown) return false
      owners.set(path, a.uid)
    }
    return true
  }

  sftp.on('OPEN', (reqid, filename, flags) =>
    guard(reqid, () => {
      const mode = flagsToString(flags)
      if (!mode) return sftp.status(reqid, STATUS_CODE.FAILURE)
      const fd = fs.openSync(server.real(filename), mode)
      owners.delete(posix.normalize(filename))
      sftp.handle(reqid, newHandle({ kind: 'file', fd, path: posix.normalize(filename) }))
    })
  )
  sftp.on('READ', (reqid, handle, offset, length) =>
    guard(reqid, () => {
      const h = handles.get(handle.toString('hex'))
      if (h?.kind !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE)
      const buf = Buffer.alloc(length)
      const n = fs.readSync(h.fd, buf, 0, length, offset)
      if (!n) return sftp.status(reqid, STATUS_CODE.EOF)
      sftp.data(reqid, buf.subarray(0, n))
    })
  )
  sftp.on('WRITE', (reqid, handle, offset, data) =>
    guard(reqid, () => {
      const h = handles.get(handle.toString('hex'))
      if (h?.kind !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE)
      fs.writeSync(h.fd, data, 0, data.length, offset)
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('FSTAT', (reqid, handle) =>
    guard(reqid, () => {
      const h = handles.get(handle.toString('hex'))
      if (h?.kind !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE)
      sftp.attrs(reqid, attrs(h.path, fs.fstatSync(h.fd)))
    })
  )
  sftp.on('FSETSTAT', (reqid, handle, a) =>
    guard(reqid, () => {
      const h = handles.get(handle.toString('hex'))
      if (h?.kind !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE)
      sftp.status(reqid, applyAttrs(h.path, a) ? STATUS_CODE.OK : STATUS_CODE.PERMISSION_DENIED)
    })
  )
  sftp.on('CLOSE', (reqid, handle) =>
    guard(reqid, () => {
      const key = handle.toString('hex')
      const h = handles.get(key)
      if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE)
      if (h.kind === 'file') fs.closeSync(h.fd)
      handles.delete(key)
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('OPENDIR', (reqid, path) =>
    guard(reqid, () => {
      if (!fs.statSync(server.real(path)).isDirectory()) return sftp.status(reqid, STATUS_CODE.FAILURE)
      sftp.handle(reqid, newHandle({ kind: 'dir', path: posix.normalize(path), done: false, offset: 0 }))
    })
  )
  sftp.on('READDIR', (reqid, handle) =>
    guard(reqid, () => {
      const h = handles.get(handle.toString('hex'))
      if (h?.kind !== 'dir') return sftp.status(reqid, STATUS_CODE.FAILURE)
      if (h.done) return sftp.status(reqid, STATUS_CODE.EOF)
      const all = fs.readdirSync(server.real(h.path))
      const batch = opts.readdirBatch ?? 100
      const part = all.slice(h.offset, h.offset + batch)
      h.offset += part.length
      if (h.offset >= all.length) h.done = true
      if (!part.length) return sftp.status(reqid, STATUS_CODE.EOF)
      const names = part.map((filename) => {
        const p = posix.join(h.path, filename)
        return { filename, longname: filename, attrs: attrs(p, fs.lstatSync(server.real(p))) }
      })
      sftp.name(reqid, names)
    })
  )
  const statHandler = (follow: boolean) => (reqid: number, path: string) =>
    guard(reqid, () => {
      const real = server.real(path)
      sftp.attrs(reqid, attrs(posix.normalize(path), follow ? fs.statSync(real) : fs.lstatSync(real)))
    })
  sftp.on('STAT', statHandler(true))
  sftp.on('LSTAT', statHandler(false))
  sftp.on('SETSTAT', (reqid, path, a) =>
    guard(reqid, () => {
      fs.statSync(server.real(path))
      sftp.status(reqid, applyAttrs(posix.normalize(path), a) ? STATUS_CODE.OK : STATUS_CODE.PERMISSION_DENIED)
    })
  )
  sftp.on('REMOVE', (reqid, path) =>
    guard(reqid, () => {
      fs.unlinkSync(server.real(path))
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('RMDIR', (reqid, path) =>
    guard(reqid, () => {
      fs.rmdirSync(server.real(path))
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('MKDIR', (reqid, path) =>
    guard(reqid, () => {
      fs.mkdirSync(server.real(path))
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('REALPATH', (reqid, path) =>
    guard(reqid, () => {
      const abs = posix.resolve(TEST_HOME, path || '.')
      sftp.name(reqid, [{ filename: abs, longname: abs, attrs: {} as Attributes }])
    })
  )
  sftp.on('READLINK', (reqid) => sftp.status(reqid, STATUS_CODE.FAILURE))
  sftp.on('RENAME', (reqid, from, to) =>
    guard(reqid, () => {
      // Как OpenSSH (SFTP v3): если цель существует — ошибка.
      if (fs.existsSync(server.real(to))) return sftp.status(reqid, STATUS_CODE.FAILURE)
      fs.renameSync(server.real(from), server.real(to))
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('EXTENDED', (reqid, name, data) =>
    guard(reqid, () => {
      if (name === 'posix-rename@openssh.com' && data) {
        const fromLen = data.readUInt32BE(0)
        const from = data.subarray(4, 4 + fromLen).toString('utf8')
        const toLen = data.readUInt32BE(4 + fromLen)
        const to = data.subarray(8 + fromLen, 8 + fromLen + toLen).toString('utf8')
        fs.renameSync(server.real(from), server.real(to))
        const owner = owners.get(posix.normalize(from))
        owners.delete(posix.normalize(from))
        if (owner !== undefined) owners.set(posix.normalize(to), owner)
        else owners.set(posix.normalize(to), 0)
        return sftp.status(reqid, STATUS_CODE.OK)
      }
      if (name === 'fsync@openssh.com') return sftp.status(reqid, STATUS_CODE.OK)
      sftp.status(reqid, STATUS_CODE.OP_UNSUPPORTED)
    })
  )
}

// ---------- проброс портов ----------

/** Соединить два потока в обе стороны и закрыть оба, когда закрылся один. */
function link(a: net.Socket | ServerChannel, b: net.Socket | ServerChannel): void {
  const close = () => {
    a.destroy()
    b.destroy()
  }
  a.on('error', close)
  b.on('error', close)
  a.on('close', close)
  b.on('close', close)
  a.pipe(b).pipe(a)
}

/**
 * Как sshd: direct-tcpip — соединиться с адресом от имени клиента (ssh -L, -D);
 * tcpip-forward — слушать порт на «сервере» и отдавать соединения клиенту (ssh -R).
 * Порты сервера слушаются только на 127.0.0.1.
 */
function serveForwarding(client: Connection, hosts: Record<string, string> = {}): void {
  const listeners = new Map<string, net.Server>()
  client.on('tcpip', (accept, reject, info) => {
    const sock = net.connect(info.destPort, hosts[info.destIP] ?? info.destIP)
    let opened = false
    sock.once('connect', () => {
      opened = true
      link(sock, accept())
    })
    sock.on('error', () => {
      if (!opened) reject()
    })
  })
  client.on('request', (accept, reject, name, info) => {
    const key = `${info.bindAddr}:${info.bindPort}`
    if (name === 'cancel-tcpip-forward') {
      const server = listeners.get(key)
      listeners.delete(key)
      server?.close()
      return server ? accept?.() : reject?.()
    }
    if (name !== 'tcpip-forward' || listeners.has(key)) return reject?.()
    const server = net.createServer((sock) => {
      sock.on('error', () => undefined)
      const port = (server.address() as net.AddressInfo).port
      client.forwardOut(info.bindAddr, info.bindPort || port, sock.remoteAddress ?? '127.0.0.1', sock.remotePort ?? 0, (err, ch) => {
        if (err) return sock.destroy()
        link(sock, ch)
      })
    })
    server.once('error', () => reject?.())
    server.listen(info.bindPort, '127.0.0.1', () => {
      listeners.set(key, server)
      accept?.((server.address() as net.AddressInfo).port)
    })
  })
  client.on('close', () => {
    for (const server of listeners.values()) server.close()
    listeners.clear()
  })
}

export async function startTestServer(opts: TestServerOptions = {}): Promise<TestServer> {
  const hostPrivate = opts.hostKey ?? ed25519Pair().private
  const parsedHost = utils.parseKey(hostPrivate)
  if (parsedHost instanceof Error) throw parsedHost
  const hostKey = Array.isArray(parsedHost) ? parsedHost[0] : parsedHost
  const methods = opts.methods ?? ['publickey', 'password']
  const connections = new Set<Connection>()
  const root = opts.sftpRoot

  if (root) fs.mkdirSync(join(root, 'home', TEST_USER), { recursive: true })

  const state: TestServer = {
    port: 0,
    hostKey,
    hostKeyBase64: hostKey.getPublicSSH().toString('base64'),
    sizes: [],
    lines: [],
    accepted: 0,
    execs: [],
    proxies: new Map(),
    real: (path) => {
      if (!root) throw new Error('SFTP не включён')
      return join(root, ...posix.normalize('/' + path).split('/').filter(Boolean))
    },
    close: async () => undefined
  }

  const server = new Server({ hostKeys: [hostPrivate] }, (client) => {
    connections.add(client)
    state.accepted++
    client.on('close', () => connections.delete(client))
    client.on('error', () => undefined)
    client.on('authentication', (ctx) => {
      if (ctx.username !== TEST_USER) return ctx.reject(methods)
      if (ctx.method === 'password' && methods.includes('password') && opts.password !== undefined && ctx.password === opts.password) {
        return ctx.accept()
      }
      if (ctx.method === 'keyboard-interactive' && methods.includes('keyboard-interactive')) {
        return ctx.prompt([{ prompt: 'Password: ', echo: false }], 'Вход', 'Введите пароль', (answers) => {
          if (answers[0] === opts.password) ctx.accept()
          else ctx.reject(methods)
        })
      }
      if (ctx.method === 'publickey' && methods.includes('publickey')) {
        const allowed = (opts.clientKeys ?? []).find(
          (k) => k.type === ctx.key.algo && sameBuffer(k.getPublicSSH(), ctx.key.data)
        )
        if (allowed) {
          if (!ctx.signature) return ctx.accept()
          if (ctx.blob && allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) return ctx.accept()
        }
      }
      return ctx.reject(methods)
    })
    client.on('ready', () => {
      serveForwarding(client, opts.hosts)
      client.on('session', (accept) => {
        let size = { cols: 80, rows: 24 }
        const session = accept()
        session.on('pty', (acceptPty, _reject, info) => {
          size = { cols: info.cols, rows: info.rows }
          state.sizes.push(size)
          acceptPty?.()
        })
        session.on('window-change', (acceptWc, _reject, info) => {
          size = { cols: info.cols, rows: info.rows }
          state.sizes.push(size)
          acceptWc?.()
        })
        session.on('shell', (acceptShell) => runShell(acceptShell(), state, () => size, !!root))
        // Сбор сведений о сервере: `sh -s`, скрипт приходит через stdin. С proxyHost — ещё
        // команды получения прав и скрипты установки и удаления прокси Termion.
        session.on('exec', (acceptExec, rejectExec, info) => {
          const command = info.command
          const host = opts.proxyHost
          const runner =
            command === 'sh -s' ? 'sh' : host && command === 'sudo -n sh -s' ? 'sudo' : host && command === FAKE_SUDO_RUN ? 'sudo-pw' : null
          const privilegeCommand = host && !runner ? command : null
          if (opts.denyExec || (!runner && !privilegeCommand)) return rejectExec?.()
          const stream = acceptExec()
          const chunks: Buffer[] = []
          stream.on('data', (d: Buffer) => chunks.push(d))
          stream.on('end', () => {
            const stdin = Buffer.concat(chunks).toString('utf8')
            if (host) state.execs.push({ command, stdin })
            const reply = (output: string, code = 0) => {
              try {
                stream.write(output)
                stream.exit(code)
                stream.end()
              } catch {
                // клиент уже отключился
              }
            }
            if (host && privilegeCommand) {
              const res = fakePrivilegeCommand(privilegeCommand, stdin, host)
              return res ? reply(res.out, res.code) : reply(`sh: 1: ${privilegeCommand.split(' ')[0]}: not found\n`, 127)
            }
            let script = stdin
            let root = runner !== 'sh' || (host?.uid ?? 0) === 0
            if (host && runner === 'sudo' && host.sudoPassword !== undefined) return reply('sudo: a password is required\n', 1)
            if (host && runner === 'sudo-pw') {
              const nl = stdin.indexOf('\n')
              if (!host.sudoPassword || stdin.slice(0, nl) !== host.sudoPassword) return reply('Sorry, try again.\nsudo: 1 incorrect password attempt\n', 1)
              script = stdin.slice(nl + 1)
              root = true
            }
            if (host && script.startsWith(FAKE_INSTALL_MARK)) {
              void fakeProxyInstall(script, host, root, state.proxies).then((out) => reply(out))
              return
            }
            if (host && script.startsWith(FAKE_CHANGE_MARK)) {
              void fakeProxyChange(script, root, state.proxies).then((out) => reply(out))
              return
            }
            if (host && script.startsWith(FAKE_REMOVE_MARK)) {
              void fakeProxyRemove(script, root, state.proxies).then((out) => reply(out))
              return
            }
            if (opts.webListen && script.includes('@@TWEB:ss')) {
              const w = opts.webListen
              return reply(`@@TWEB:ss\n${w.ss ?? ''}\n@@TWEB:proc\n${w.proc ?? ''}\n@@TWEB:end\n`)
            }
            if (opts.services) {
              const svc = fakeServicesRun(script, root, opts.services)
              if (svc?.follow) {
                // «Следить»: сначала последние строки, потом новая строка каждые 150 мс — пока клиент не закроет канал.
                let n = 0
                let open = true
                stream.write(svc.out + svc.follow.join('\n') + '\n')
                const timer = setInterval(() => {
                  if (!open) return
                  try {
                    stream.write(`2026-01-01T00:00:${String(n % 60).padStart(2, '0')}+0000 test follow line ${++n}\n`)
                  } catch {
                    open = false
                  }
                }, 150)
                const stop = () => {
                  open = false
                  clearInterval(timer)
                }
                stream.on('close', stop)
                stream.on('error', stop)
                return
              }
              if (svc) return reply(svc.out, svc.code)
            }
            const output = fakeLinuxOutput(script, opts.fakeLinux)
            // Как настоящий sh: «sleep 0.5» в скрипте — ответ через полсекунды. Иначе вторые показания
            // (они на 0,5 с «впереди») оказались бы в будущем, и следующий замер шёл бы назад во времени.
            if (/^sleep /m.test(script)) setTimeout(() => reply(output), 500)
            else reply(output)
          })
        })
        session.on('sftp', (acceptSftp, rejectSftp) => {
          if (!root) return rejectSftp?.()
          serveSftp(acceptSftp(), state, opts)
        })
      })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  state.port = (server.address() as { port: number }).port
  state.close = async () => {
    await Promise.all([...state.proxies.values()].map((p) => p.stop()))
    state.proxies.clear()
    await new Promise<void>((resolve) => {
      for (const c of connections) c.end()
      server.close(() => resolve())
    })
  }
  return state
}
