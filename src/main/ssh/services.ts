// Службы systemd и контейнеры Docker на сервере: список, запуск, остановка, перезапуск,
// автозапуск, журнал и слежение за журналом.
//
// Всё идёт отдельными каналами подключения вкладки («sh -s», скрипт — через stdin).
// Список и журнал — только чтение. Действия требуют прав root: вход под root, sudo без
// пароля или пароль sudo. Введённый пароль sudo хранится только в памяти до отключения
// от сервера и на диск не записывается.

import type { Client } from 'ssh2'
import type {
  ContainerState,
  DockerContainer,
  DockerView,
  ServiceAction,
  ServiceActionResult,
  ServiceActive,
  ServiceFollowEvent,
  ServiceKind,
  ServiceLogResult,
  ServicePrivilegeProblem,
  ServicesSnapshot,
  ServiceUnit
} from '@shared/types'
import { obtainPrivilege, run, shellQuote, stream, type Privilege, type RunningCommand } from './remoteExec'

const MARK = '@@TSVC:'
const LIST_TIMEOUT = 25_000
/** systemctl ждёт, пока служба запустится или остановится (по умолчанию до 90 с). */
const ACTION_TIMEOUT = 120_000
const LOG_TIMEOUT = 25_000
const MAX_LOG_LINES = 2000
const MAX_LOG_CHARS = 1_500_000
const FOLLOW_FLUSH_MS = 80
const MAX_FOLLOWS = 4

/** Имя службы systemd; шаблоны (foo@.service) не запускаются напрямую. */
export const UNIT_RE = /^[A-Za-z0-9:_.\\-]+(@[A-Za-z0-9:_.\\-]*)?\.service$/
export const CONTAINER_RE = /^[a-f0-9]{12,64}$/

const SYSTEMD_ACTIONS: readonly ServiceAction[] = ['start', 'stop', 'restart', 'enable', 'disable']
const DOCKER_ACTIONS: readonly ServiceAction[] = ['start', 'stop', 'restart']

/** Убрать цвета и прочие управляющие последовательности терминала. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\r(?=\n)/g, '')
}

// ---------- список ----------

export function buildListScript(): string {
  return [
    'LC_ALL=C; export LC_ALL',
    'SYSTEMD_COLORS=0; export SYSTEMD_COLORS',
    // Зависший docker или systemd не должен держать список вечно.
    'T=""; command -v timeout >/dev/null 2>&1 && T="timeout 12"',
    'if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then',
    `  echo '${MARK}units'`,
    '  $T systemctl list-units --type=service --all --no-legend --no-pager --plain 2>/dev/null',
    `  echo '${MARK}files'`,
    '  $T systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null',
    'fi',
    'if command -v docker >/dev/null 2>&1; then',
    `  echo '${MARK}docker'`,
    `  $T docker ps -a --no-trunc --format '{{json .}}' 2>&1`,
    `  echo "${MARK}docker-rc $?"`,
    'fi',
    `echo '${MARK}end'`
  ].join('\n')
}

/** Список Docker отдельно — для повтора с правами root. */
const DOCKER_SCRIPT = [
  'LC_ALL=C; export LC_ALL',
  `echo '${MARK}docker'`,
  `docker ps -a --no-trunc --format '{{json .}}' 2>&1`,
  `echo "${MARK}docker-rc $?"`,
  `echo '${MARK}end'`
].join('\n')

/** Вывод по разделам; всё до первой метки (приветствия из .bashrc и т. п.) пропускается. */
export function parseSections(output: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  let current: string[] | null = null
  for (const raw of output.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line.startsWith(MARK)) {
      const [name, ...rest] = line.slice(MARK.length).split(' ')
      current = []
      out.set(name, current)
      if (rest.length) current.push(rest.join(' '))
    } else if (current) current.push(line)
  }
  return out
}

const ACTIVE: Record<string, ServiceActive> = {
  active: 'active',
  inactive: 'inactive',
  failed: 'failed',
  activating: 'activating',
  deactivating: 'deactivating',
  reloading: 'reloading'
}

export function parseUnits(units: string[] | undefined, files: string[] | undefined): ServiceUnit[] | null {
  if (!units) return null
  const fileState = new Map<string, string>()
  for (const line of files ?? []) {
    const [name, state] = line.trim().split(/\s+/)
    if (name?.endsWith('.service') && state) fileState.set(name, state)
  }
  const template = (name: string) => name.replace(/@[^.]*\.service$/, '@.service')
  const out = new Map<string, ServiceUnit>()
  for (const raw of units) {
    const m = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(raw.replace(/^[\s●*]+/, ''))
    if (!m || !UNIT_RE.test(m[1])) continue
    const [, name, load, active, sub, description] = m
    // Ссылки на несуществующие службы — шум, если они не запущены и не упали.
    if (load === 'not-found' && active !== 'active' && active !== 'failed') continue
    out.set(name, {
      name,
      description: description.trim(),
      load,
      active: ACTIVE[active] ?? 'other',
      sub,
      enabled: fileState.get(name) ?? (name.includes('@') ? (fileState.get(template(name)) ?? null) : null)
    })
  }
  // Установленные, но не загруженные (выключенные и не запускавшиеся) — их тоже можно запустить.
  for (const [name, state] of fileState) {
    if (out.has(name) || name.endsWith('@.service') || !UNIT_RE.test(name)) continue
    out.set(name, { name, description: '', load: state === 'masked' ? 'masked' : 'loaded', active: 'inactive', sub: 'dead', enabled: state })
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function containerState(state: unknown, status: string): ContainerState {
  const s = typeof state === 'string' ? state.toLowerCase() : ''
  if (s === 'running' || s === 'exited' || s === 'paused' || s === 'restarting' || s === 'created' || s === 'dead' || s === 'removing') return s
  if (/^up\b/i.test(status)) return /\(paused\)/i.test(status) ? 'paused' : 'running'
  if (/^exited\b/i.test(status)) return 'exited'
  if (/^restarting\b/i.test(status)) return 'restarting'
  if (/^created\b/i.test(status)) return 'created'
  if (/^dead\b/i.test(status)) return 'dead'
  if (/^removal\b/i.test(status)) return 'removing'
  return 'other'
}

function portsText(ports: unknown): string {
  if (typeof ports === 'string') return ports
  if (!Array.isArray(ports)) return ''
  // Формат podman: [{host_ip, host_port, container_port, protocol}]
  return ports
    .map((p: Record<string, unknown>) => (p && p.host_port ? `${p.host_ip || '0.0.0.0'}:${p.host_port}->${p.container_port}/${p.protocol ?? 'tcp'}` : ''))
    .filter(Boolean)
    .join(', ')
}

export function parseDocker(lines: string[] | undefined, rcLine: string[] | undefined, sudo: boolean): DockerView | null {
  if (!lines) return null
  const rc = Number(rcLine?.[0] ?? NaN)
  if (rc !== 0) {
    const text = stripAnsi(lines.join('\n')).trim().slice(0, 2000)
    const problem = /permission denied/i.test(text) ? 'denied' : /cannot connect to the docker daemon|is the docker daemon running|daemon is not running/i.test(text) ? 'daemon' : 'other'
    return { containers: [], problem, text, sudo: false }
  }
  const containers: DockerContainer[] = []
  for (const line of lines) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    let o: Record<string, unknown>
    try {
      o = JSON.parse(t) as Record<string, unknown>
    } catch {
      continue
    }
    const id = String(o.ID ?? o.Id ?? '').toLowerCase()
    if (!CONTAINER_RE.test(id)) continue
    const names = Array.isArray(o.Names) ? String(o.Names[0] ?? '') : String(o.Names ?? '').split(',')[0]
    const status = String(o.Status ?? '')
    const health = /\(healthy\)/i.test(status) ? 'healthy' : /\(unhealthy\)/i.test(status) ? 'unhealthy' : /health: starting/i.test(status) ? 'starting' : null
    containers.push({
      id,
      name: names.replace(/^\//, '') || id.slice(0, 12),
      image: String(o.Image ?? ''),
      state: containerState(o.State, status),
      status,
      ports: portsText(o.Ports),
      health
    })
  }
  containers.sort((a, b) => a.name.localeCompare(b.name))
  return { containers, problem: null, sudo }
}

// ---------- журнал ----------

/** Журнал без прав не виден целиком: journalctl так и пишет. */
const JOURNAL_DENIED = /No journal files were opened due to insufficient permissions|insufficient permissions|You are currently not seeing messages from other users and the system/i

function logCommand(kind: ServiceKind, name: string, lines: number, follow: boolean): string {
  const q = shellQuote(name)
  if (kind === 'systemd') return `journalctl -u ${q} -n ${lines} --no-pager -o short-iso${follow ? ' -f' : ''} 2>&1`
  return `docker logs --tail ${lines} --timestamps${follow ? ' -f' : ''} ${q} 2>&1`
}

const clampLines = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? Math.min(MAX_LOG_LINES, Math.max(10, Math.floor(n))) : 200)

function trimLog(text: string): string {
  return text.length > MAX_LOG_CHARS ? text.slice(-MAX_LOG_CHARS) : text
}

/** Скрипт журнала: метка, потом сам журнал. */
const logScript = (command: string, exec = false) => `LC_ALL=C; export LC_ALL\necho '${MARK}out'\n${exec ? 'exec ' : ''}${command}\n`

/** Вывод после метки (до неё — приветствия из .bashrc и т. п.). */
export function afterMark(out: string): string {
  const at = out.indexOf(`${MARK}out\n`)
  return at < 0 ? out : out.slice(at + MARK.length + 4)
}

const PRIVILEGE_TEXT: Record<ServicePrivilegeProblem, string> = {
  'sudo-password': 'Нужен пароль sudo.',
  'sudo-wrong': 'Пароль sudo не подошёл.',
  'no-sudo': 'У пользователя нет прав администратора (sudo) на этом сервере.'
}

// ---------- службы одного подключения ----------

export class ServerServices {
  /** Права root, если уже получены (или известно, что пароль не нужен). */
  private privilege: Privilege | null = null
  /** Проверяли, есть ли права без пароля. */
  private quietChecked = false
  /** Docker доступен только с правами root. */
  private dockerSudo = false
  /** Журнал систем виден только с правами root. */
  private journalSudo = false
  private readonly follows = new Map<string, RunningCommand>()
  private disposed = false

  constructor(private readonly client: Client) {}

  /** Права без вопросов: root или sudo без пароля. Проверяется один раз на подключение. */
  private async quietPrivilege(): Promise<Privilege | null> {
    if (this.privilege || this.quietChecked) return this.privilege
    this.quietChecked = true
    const res = await obtainPrivilege(this.client).catch(() => null)
    if (res?.ok) this.privilege = res.privilege
    return this.privilege
  }

  /** Права root для действия; пароль sudo — если его только что ввели. */
  private async needPrivilege(sudoPassword: unknown): Promise<{ ok: true; privilege: Privilege } | { ok: false; problem: ServicePrivilegeProblem }> {
    const quiet = await this.quietPrivilege()
    if (quiet) return { ok: true, privilege: quiet }
    const res = await obtainPrivilege(this.client, typeof sudoPassword === 'string' && sudoPassword ? sudoPassword : undefined)
    if (!res.ok) return res
    this.privilege = res.privilege
    return res
  }

  async list(sudoPassword?: unknown): Promise<ServicesSnapshot> {
    const out = await run(this.client, 'sh -s', buildListScript(), LIST_TIMEOUT)
    const sec = parseSections(out.out)
    if (!sec.has('end')) throw new Error('Сервер не выполнил команды (возможно, разрешён только SFTP или это не Linux).')
    let docker = parseDocker(sec.get('docker'), sec.get('docker-rc'), false)
    // Нет доступа к Docker обычному пользователю — с правами root, если они есть или их дали.
    if (docker?.problem === 'denied' && (this.dockerSudo || this.privilege || typeof sudoPassword === 'string' || (await this.quietPrivilege()))) {
      const priv = await this.needPrivilege(sudoPassword)
      if (priv.ok) {
        const again = parseSections((await run(this.client, priv.privilege.command, priv.privilege.prefix + DOCKER_SCRIPT, LIST_TIMEOUT)).out)
        const view = parseDocker(again.get('docker'), again.get('docker-rc'), true)
        if (view && !view.problem) {
          docker = view
          this.dockerSudo = true
        }
      } else if (priv.problem === 'sudo-wrong') throw new Error(PRIVILEGE_TEXT['sudo-wrong'])
    }
    return {
      at: Date.now(),
      systemd: parseUnits(sec.get('units'), sec.get('files')),
      docker,
      privileged: !!(await this.quietPrivilege()) || !!this.privilege
    }
  }

  async action(kindRaw: unknown, nameRaw: unknown, actionRaw: unknown, sudoPassword?: unknown): Promise<ServiceActionResult> {
    const { kind, name } = target(kindRaw, nameRaw)
    const allowed = kind === 'systemd' ? SYSTEMD_ACTIONS : DOCKER_ACTIONS
    if (typeof actionRaw !== 'string' || !allowed.includes(actionRaw as ServiceAction)) throw new Error('Некорректное действие.')
    const action = actionRaw as ServiceAction
    const command = kind === 'systemd' ? `systemctl ${action} -- ${shellQuote(name)}` : `docker ${action} ${shellQuote(name)}`
    const script = `LC_ALL=C; export LC_ALL\necho '${MARK}out'\n${command} 2>&1\necho "${MARK}rc $?"\n`

    let res
    if (kind === 'docker' && !this.dockerSudo) {
      res = await run(this.client, 'sh -s', script, ACTION_TIMEOUT)
    } else {
      const priv = await this.needPrivilege(sudoPassword)
      if (!priv.ok) return { ok: false, problem: priv.problem, message: PRIVILEGE_TEXT[priv.problem] }
      res = await run(this.client, priv.privilege.command, priv.privilege.prefix + script, ACTION_TIMEOUT)
    }
    const sec = parseSections(res.out)
    const rc = Number(sec.get('rc')?.[0] ?? NaN)
    const text = stripAnsi((sec.get('out') ?? []).join('\n')).trim()
    if (rc === 0) return { ok: true, problem: null, message: text || null }
    return { ok: false, problem: 'failed', message: text.split('\n').slice(-12).join('\n') || 'Команда не выполнилась.' }
  }

  async logs(kindRaw: unknown, nameRaw: unknown, linesRaw: unknown, sudoPassword?: unknown): Promise<ServiceLogResult> {
    const { kind, name } = target(kindRaw, nameRaw)
    const lines = clampLines(linesRaw)
    const command = logCommand(kind, name, lines, false)
    const needsRoot = (kind === 'docker' && this.dockerSudo) || (kind === 'systemd' && this.journalSudo)
    if (!needsRoot) {
      const res = await run(this.client, 'sh -s', logScript(command), LOG_TIMEOUT)
      const text = stripAnsi(afterMark(res.out))
      if (kind === 'docker' || !JOURNAL_DENIED.test(text)) return { text: trimLog(text), problem: res.code === 0 ? null : 'failed', message: null }
      // Без прав journalctl показывает не всё — с правами root, если их дали.
      const priv = await this.needPrivilege(sudoPassword)
      if (!priv.ok) return { text: trimLog(text), problem: priv.problem, message: 'Журнал службы виден целиком только с правами администратора.' }
      this.journalSudo = true
    }
    const priv = await this.needPrivilege(sudoPassword)
    if (!priv.ok) return { text: '', problem: priv.problem, message: PRIVILEGE_TEXT[priv.problem] }
    const res = await run(this.client, priv.privilege.command, priv.privilege.prefix + logScript(command), LOG_TIMEOUT)
    return { text: trimLog(stripAnsi(afterMark(res.out))), problem: res.code === 0 ? null : 'failed', message: null }
  }

  /** Следить за журналом: новые строки — в onEvent (пачками), конец — событие с done. */
  async follow(jobId: string, kindRaw: unknown, nameRaw: unknown, linesRaw: unknown, onEvent: (e: ServiceFollowEvent) => void): Promise<void> {
    const { kind, name } = target(kindRaw, nameRaw)
    if (this.follows.has(jobId)) throw new Error('Слежение уже идёт.')
    if (this.follows.size >= MAX_FOLLOWS) throw new Error('Слишком много журналов сразу — остановите один из них.')
    const lines = clampLines(linesRaw)
    const script = logScript(logCommand(kind, name, lines, true), true)
    const needsRoot = (kind === 'docker' && this.dockerSudo) || (kind === 'systemd' && this.journalSudo)
    const priv = needsRoot ? this.privilege : null
    if (needsRoot && !priv) throw new Error('Нужны права администратора — обновите журнал и введите пароль sudo.')

    let buf = ''
    // Пока не пришла метка — это приветствия оболочки, не журнал.
    let head: string | null = ''
    let timer: ReturnType<typeof setTimeout> | null = null
    const flush = () => {
      timer = null
      if (!buf) return
      onEvent({ jobId, text: stripAnsi(buf) })
      buf = ''
    }
    const cmd = await stream(this.client, priv ? priv.command : 'sh -s', (priv?.prefix ?? '') + script, (chunk) => {
      let text = chunk
      if (head !== null) {
        head += chunk
        const at = head.indexOf(`${MARK}out\n`)
        if (at < 0) {
          if (head.length > 64 * 1024) head = head.slice(-1024)
          return
        }
        text = head.slice(at + MARK.length + 4)
        head = null
        if (!text) return
      }
      buf += text
      if (buf.length > MAX_LOG_CHARS) buf = buf.slice(-MAX_LOG_CHARS)
      timer ??= setTimeout(flush, FOLLOW_FLUSH_MS)
    })
    if (this.disposed) {
      cmd.stop()
      return
    }
    this.follows.set(jobId, cmd)
    void cmd.done.then(() => {
      if (timer) clearTimeout(timer)
      flush()
      this.follows.delete(jobId)
      onEvent({ jobId, text: '', done: true })
    })
  }

  stopFollow(jobId: unknown): void {
    if (typeof jobId !== 'string') return
    this.follows.get(jobId)?.stop()
  }

  dispose(): void {
    this.disposed = true
    for (const f of this.follows.values()) f.stop()
    this.follows.clear()
    this.privilege = null
  }
}

function target(kind: unknown, name: unknown): { kind: ServiceKind; name: string } {
  if (kind === 'systemd') {
    if (typeof name !== 'string' || !UNIT_RE.test(name) || name.includes('@.service')) throw new Error('Некорректное имя службы.')
    return { kind, name }
  }
  if (kind === 'docker') {
    if (typeof name !== 'string' || !CONTAINER_RE.test(name)) throw new Error('Некорректный контейнер.')
    return { kind, name }
  }
  throw new Error('Некорректный вид службы.')
}
