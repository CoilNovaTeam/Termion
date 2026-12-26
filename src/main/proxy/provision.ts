// Установка и удаление прокси Termion на сервере.
//
// На сервер кладутся три файла:
//   /opt/termion-proxy/termion-proxy.py      — сам прокси (общий для всех прокси Termion на сервере);
//   /etc/termion-proxy/<служба>.json         — порт и логин с солёным хешем пароля (только root);
//   /etc/systemd/system/<служба>.service     — служба systemd, запускается и после перезагрузки.
// Служба называется termion-proxy-<порт>. Удаление убирает ровно её (и общий скрипт, если
// это был последний прокси Termion), ничего другого на сервере не трогает.
//
// Скрипты выполняются через «sh -s» (текст — через stdin), поэтому не зависят от оболочки
// пользователя. Нужны права root: вход под root, sudo без пароля или sudo с паролем.
// Ход работы скрипт сообщает строками «@@…», их разбирает ProxyInstaller.

import { createHash, randomBytes } from 'node:crypto'
import type { Client } from 'ssh2'
import type { ProxyCreateProblem, ProxyStepId } from '@shared/types'
import { PROXY_UNIT_RE } from '@shared/validate'
import { run, type Privilege } from '../ssh/remoteExec'
import rawProxySource from './termion-proxy.py?raw'

/** Текст скрипта прокси с переводами строк Linux, даже если файл попал в сборку с CRLF. */
const proxySource = rawProxySource.replace(/\r\n/g, '\n')

export const PROXY_SCRIPT_DIR = '/opt/termion-proxy'
export const PROXY_CONFIG_DIR = '/etc/termion-proxy'
/** Пометка в начале скрипта установки (по ней тестовый сервер узнаёт установку). */
export const INSTALL_MARK = '# termion-proxy install'
export const REMOVE_MARK = '# termion-proxy remove'
export const CHANGE_MARK = '# termion-proxy change'
export { obtainPrivilege, run, SUDO_CHECK, SUDO_RUN, type Privilege, type PrivilegeResult } from '../ssh/remoteExec'

const INSTALL_TIMEOUT = 180_000
const LOG_LINES = 60

export function proxyUnitName(port: number): string {
  return `termion-proxy-${port}`
}

/** Запись о пользователе для настроек прокси: пароль на сервере хранится только как солёный SHA-256. */
export function proxyUserEntry(name: string, password: string, salt = randomBytes(16)): { name: string; salt: string; hash: string } {
  const hash = createHash('sha256').update(salt).update(password, 'utf8').digest('hex')
  return { name, salt: salt.toString('hex'), hash }
}

export function proxyConfig(port: number, username: string, password: string): string {
  return JSON.stringify({ port, users: [proxyUserEntry(username, password)] }, null, 2)
}

/** Разделитель heredoc, которого точно нет в тексте. */
function delimiter(text: string, base: string): string {
  let mark = base
  while (text.includes(mark)) mark = `${base}_${randomBytes(4).toString('hex')}`
  return mark
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

function heredoc(path: string, text: string, base: string): string {
  const mark = delimiter(text, base)
  return `cat > ${shellQuote(path)} <<'${mark}'\n${text.endsWith('\n') ? text : text + '\n'}${mark}\n`
}

export function installScript(opts: { unit: string; port: number; config: string }): string {
  const { unit, port, config } = opts
  if (!PROXY_UNIT_RE.test(unit)) throw new Error('Некорректное имя службы прокси.')
  const service = `/etc/systemd/system/${unit}.service`
  const conf = `${PROXY_CONFIG_DIR}/${unit}.json`
  const script = `${PROXY_SCRIPT_DIR}/termion-proxy.py`
  return `${INSTALL_MARK}
set -u
UNIT=${unit}
PORT=${port}
say() { printf '@@%s\\n' "$*"; }
log_unit() { journalctl -u "$UNIT" -n 15 --no-pager 2>&1 | sed 's/^/@@LOG /'; }
# Неудачный запуск: убрать за собой службу и настройки, чтобы на сервере не осталось мусора.
cleanup() {
  systemctl disable --now "$UNIT" >/dev/null 2>&1
  rm -f ${service} ${conf}
  systemctl daemon-reload >/dev/null 2>&1
  systemctl reset-failed "$UNIT" >/dev/null 2>&1
  ls /etc/systemd/system/termion-proxy-*.service >/dev/null 2>&1 || rm -rf ${PROXY_SCRIPT_DIR} ${PROXY_CONFIG_DIR}
}
fail() { say "FAIL $1"; exit 0; }

say "STEP check"
[ "$(id -u)" = 0 ] || fail not-root
OS=Linux
if [ -r /etc/os-release ]; then OS=$(. /etc/os-release; printf '%s' "\${PRETTY_NAME:-Linux}"); fi
say "INFO os=$OS"
PY=$(command -v python3 2>/dev/null || true)
[ -n "$PY" ] || fail no-python
"$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 6) else 1)' 2>/dev/null || fail no-python
say "INFO python=$("$PY" -c 'import platform; print(platform.python_version())')"
{ [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; } || fail no-systemd
if [ -f ${service} ] && systemctl is-active --quiet "$UNIT"; then fail port-busy; fi
if command -v ss >/dev/null 2>&1; then
  ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$PORT\\$" && fail port-busy
fi

say "STEP install"
umask 022
mkdir -p ${PROXY_SCRIPT_DIR} || fail failed
${heredoc(`${script}.new`, proxySource, 'TERMION_PY')}mv -f ${script}.new ${script} || fail failed
umask 077
mkdir -p ${PROXY_CONFIG_DIR} || fail failed
${heredoc(conf, config, 'TERMION_CONF')}chmod 600 ${conf}
umask 022
cat > ${service} <<TERMION_UNIT
# Служба создана Termion. Удаляется в Termion: «Прокси» → «Удалить с сервера».
[Unit]
Description=Termion proxy on port $PORT (SOCKS5 and HTTP)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$PY ${script} ${conf}
Restart=always
RestartSec=3
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
CapabilityBoundingSet=CAP_SETUID CAP_SETGID

[Install]
WantedBy=multi-user.target
TERMION_UNIT

say "STEP start"
systemctl daemon-reload
if ! systemctl enable --now "$UNIT" >/dev/null 2>&1; then log_unit; cleanup; fail start; fi
sleep 1
if ! systemctl is-active --quiet "$UNIT"; then log_unit; cleanup; fail start; fi
FW=none
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
  # Своё правило для этого порта у пользователя уже есть — не добавляем и потом не удаляем.
  if ! ufw status 2>/dev/null | grep -Eq "^$PORT(/tcp)?[[:space:]]"; then
    { ufw allow "$PORT/tcp" comment termion-proxy >/dev/null 2>&1 || ufw allow "$PORT/tcp" >/dev/null 2>&1; } && FW=ufw
  fi
elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  if ! firewall-cmd --list-ports 2>/dev/null | grep -Eq "(^|[[:space:]])$PORT/tcp"; then
    firewall-cmd --quiet --permanent --add-port="$PORT/tcp" && firewall-cmd --quiet --reload && FW=firewalld
  fi
fi
say "INFO firewall=$FW"
say "DONE"
`
}

/**
 * Сменить логин и пароль прокси: новые настройки и свежий скрипт прокси, перезапуск службы.
 * Если с новыми настройками служба не запустилась — вернуть старые и запустить снова.
 */
export function changeScript(opts: { unit: string; config: string }): string {
  const { unit, config } = opts
  if (!PROXY_UNIT_RE.test(unit)) throw new Error('Некорректное имя службы прокси.')
  const conf = `${PROXY_CONFIG_DIR}/${unit}.json`
  const script = `${PROXY_SCRIPT_DIR}/termion-proxy.py`
  return `${CHANGE_MARK}
set -u
UNIT=${unit}
say() { printf '@@%s\\n' "$*"; }
fail() { say "FAIL $1"; exit 0; }
[ "$(id -u)" = 0 ] || fail not-root
[ -f /etc/systemd/system/$UNIT.service ] && [ -f ${conf} ] || fail missing

say "STEP change"
umask 022
${heredoc(`${script}.new`, proxySource, 'TERMION_PY')}mv -f ${script}.new ${script} || fail failed
umask 077
cp -p ${conf} ${conf}.old || fail failed
${heredoc(`${conf}.new`, config, 'TERMION_CONF')}chmod 600 ${conf}.new && mv -f ${conf}.new ${conf} || fail failed

say "STEP restart"
systemctl restart "$UNIT" >/dev/null 2>&1
sleep 1
if ! systemctl is-active --quiet "$UNIT"; then
  journalctl -u "$UNIT" -n 15 --no-pager 2>&1 | sed 's/^/@@LOG /'
  mv -f ${conf}.old ${conf}
  systemctl restart "$UNIT" >/dev/null 2>&1
  fail start
fi
rm -f ${conf}.old
say "DONE"
`
}

/** Выполнить смену логина и пароля. */
export async function runChange(client: Client, privilege: Privilege, script: string): Promise<{ ok: boolean; problem: 'missing' | 'start' | 'failed' | 'no-sudo' | null; log: string }> {
  const res = await run(client, privilege.command, privilege.prefix + script, 60_000)
  const fail = /^@@FAIL (\S+)/m.exec(res.out)?.[1]
  const log = res.out
    .split('\n')
    .filter((l) => l.startsWith('@@LOG '))
    .map((l) => l.slice(6))
    .join('\n')
  if (/^@@DONE$/m.test(res.out) && !fail) return { ok: true, problem: null, log }
  const problem = fail === 'missing' || fail === 'start' ? fail : fail === 'not-root' ? 'no-sudo' : 'failed'
  return { ok: false, problem, log: log || res.out.slice(-4000) }
}

export function removeScript(opts: { unit: string; port: number; firewall: 'ufw' | 'firewalld' | null }): string {
  const { unit, port, firewall } = opts
  if (!PROXY_UNIT_RE.test(unit)) throw new Error('Некорректное имя службы прокси.')
  return `${REMOVE_MARK}
set -u
UNIT=${unit}
PORT=${port}
say() { printf '@@%s\\n' "$*"; }
[ "$(id -u)" = 0 ] || { say "FAIL not-root"; exit 0; }
say "STEP remove"
systemctl disable --now "$UNIT" >/dev/null 2>&1
rm -f /etc/systemd/system/$UNIT.service ${PROXY_CONFIG_DIR}/$UNIT.json
systemctl daemon-reload >/dev/null 2>&1
systemctl reset-failed "$UNIT" >/dev/null 2>&1
${
  firewall === 'ufw'
    ? 'command -v ufw >/dev/null 2>&1 && ufw delete allow "$PORT/tcp" >/dev/null 2>&1\n'
    : firewall === 'firewalld'
      ? 'command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --quiet --permanent --remove-port="$PORT/tcp" && firewall-cmd --quiet --reload\n'
      : ''
}# Это был последний прокси Termion на сервере — убираем и общий скрипт.
ls /etc/systemd/system/termion-proxy-*.service >/dev/null 2>&1 || rm -rf ${PROXY_SCRIPT_DIR} ${PROXY_CONFIG_DIR}
say "DONE"
`
}

// ---------- выполнение на сервере ----------

export interface InstallOutcome {
  ok: boolean
  problem: ProxyCreateProblem | null
  firewall: 'ufw' | 'firewalld' | null
  os: string
  python: string
  log: string
}

export type StepReport = (step: ProxyStepId, state: 'active' | 'done' | 'error', text?: string) => void

/** Выполнить скрипт установки и разобрать его ход. */
export async function runInstall(client: Client, privilege: Privilege, script: string, report: StepReport): Promise<InstallOutcome> {
  const result: InstallOutcome = { ok: false, problem: null, firewall: null, os: '', python: '', log: '' }
  const log: string[] = []
  let step: ProxyStepId | null = null
  const enter = (next: ProxyStepId) => {
    if (step) report(step, 'done', step === 'check' ? [result.os, result.python && `Python ${result.python}`].filter(Boolean).join(', ') : undefined)
    step = next
    report(next, 'active')
  }
  let done = false
  const res = await run(client, privilege.command, privilege.prefix + script, INSTALL_TIMEOUT, (line) => {
    if (!line.startsWith('@@')) {
      if (line.trim()) log.push(line)
      return
    }
    const [tag, ...rest] = line.slice(2).split(' ')
    const value = rest.join(' ')
    if (tag === 'STEP' && (value === 'check' || value === 'install' || value === 'start')) enter(value)
    else if (tag === 'INFO') {
      const eq = value.indexOf('=')
      const key = value.slice(0, eq)
      const v = value.slice(eq + 1)
      if (key === 'os') result.os = v
      else if (key === 'python') result.python = v
      else if (key === 'firewall') result.firewall = v === 'ufw' || v === 'firewalld' ? v : null
    } else if (tag === 'LOG') log.push(value)
    else if (tag === 'FAIL') result.problem = failProblem(value)
    else if (tag === 'DONE') done = true
  })
  result.log = log.slice(-LOG_LINES).join('\n')
  if (done && !result.problem) {
    if (step) report(step, 'done')
    result.ok = true
    return result
  }
  result.problem ??= 'failed'
  if (step) report(step, 'error')
  if (!done && res.code !== 0 && !log.length) result.log = res.out.slice(-4000)
  return result
}

function failProblem(code: string): ProxyCreateProblem {
  switch (code) {
    case 'no-python':
    case 'no-systemd':
    case 'port-busy':
      return code
    case 'not-root':
      return 'no-sudo'
    default:
      return 'failed'
  }
}

/** Выполнить скрипт удаления. */
export async function runRemove(client: Client, privilege: Privilege, script: string): Promise<{ ok: boolean; log: string }> {
  const res = await run(client, privilege.command, privilege.prefix + script, 60_000)
  return { ok: /^@@DONE$/m.test(res.out), log: res.out.slice(-4000) }
}
