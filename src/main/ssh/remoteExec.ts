// Команды на сервере отдельным каналом подключения и права root для них.
//
// Скрипты выполняются через «sh -s» (текст — через stdin), поэтому не зависят от оболочки
// пользователя (bash, zsh, fish, csh). Права root — вход под root, sudo без пароля или sudo
// с паролем; пароль sudo уходит первой строкой stdin и никогда не попадает в командную строку.

import type { Client, ClientChannel } from 'ssh2'

const RUN_TIMEOUT = 15_000

export interface RunResult {
  code: number | null
  out: string
}

/** Выполнить команду; stdin — текст для неё (закрывается после записи). Вывод и ошибки — вместе. */
export function run(client: Client, command: string, stdin = '', timeout = RUN_TIMEOUT, onLine?: (line: string) => void): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) return reject(err)
      let out = ''
      let pending = ''
      let code: number | null = null
      const timer = setTimeout(() => {
        stream.close()
        reject(new Error('Сервер слишком долго не отвечал.'))
      }, timeout)
      const take = (chunk: Buffer) => {
        const text = chunk.toString('utf8')
        out += text
        if (out.length > 256 * 1024) out = out.slice(-128 * 1024)
        if (!onLine) return
        pending += text
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) onLine(line.replace(/\r$/, ''))
      }
      stream.on('data', take)
      stream.stderr.on('data', take)
      stream.on('exit', (c: number | null) => {
        code = c
      })
      stream.on('close', () => {
        clearTimeout(timer)
        if (onLine && pending) onLine(pending)
        resolve({ code, out })
      })
      stream.end(stdin)
    })
  })
}

/** Долгая команда (например, журнал «следить»): вывод кусками, остановка — stop(). */
export interface RunningCommand {
  stop(): void
  /** Закончилась сама или после stop(). */
  readonly done: Promise<number | null>
}

export function stream(client: Client, command: string, stdin: string, onData: (text: string) => void): Promise<RunningCommand> {
  return new Promise<RunningCommand>((resolve, reject) => {
    client.exec(command, (err, ch: ClientChannel) => {
      if (err) return reject(err)
      let code: number | null = null
      let closed = false
      const done = new Promise<number | null>((res) => {
        ch.on('close', () => {
          closed = true
          res(code)
        })
      })
      const decoder = new TextDecoder('utf-8')
      const take = (chunk: Buffer) => onData(decoder.decode(chunk, { stream: true }))
      ch.on('data', take)
      ch.stderr.on('data', take)
      ch.on('exit', (c: number | null) => {
        code = c
      })
      ch.on('error', () => undefined)
      ch.end(stdin)
      resolve({
        done,
        stop: () => {
          if (closed) return
          // Сигнал — чтобы команда на сервере закончилась сразу, а не при следующей строке вывода.
          try {
            ch.signal('TERM')
          } catch {
            // сервер не принимает сигналы — хватит закрытия канала
          }
          ch.close()
        }
      })
    })
  })
}

export interface Privilege {
  /** Команда запуска скрипта с правами root. */
  command: string
  /** Что подать на stdin перед скриптом (пароль sudo). */
  prefix: string
}

/** Команды получения прав (по ним же их узнаёт тестовый сервер). */
export const SUDO_CHECK = "sudo -k -S -p '' -v"
export const SUDO_RUN = "sudo -k -S -p '' sh -s"

export type PrivilegeProblem = 'no-sudo' | 'sudo-password' | 'sudo-wrong'
export type PrivilegeResult = { ok: true; privilege: Privilege } | { ok: false; problem: PrivilegeProblem }

/** Как получить права root: вход под root, sudo без пароля, sudo с паролем. */
export async function obtainPrivilege(client: Client, sudoPassword?: string): Promise<PrivilegeResult> {
  const id = await run(client, 'id -u')
  if (id.out.trim() === '0') return { ok: true, privilege: { command: 'sh -s', prefix: '' } }
  const hasSudo = await run(client, "sh -c 'command -v sudo'")
  if (hasSudo.code !== 0) return { ok: false, problem: 'no-sudo' }
  const free = await run(client, 'sudo -n true')
  if (free.code === 0) return { ok: true, privilege: { command: 'sudo -n sh -s', prefix: '' } }
  if (!sudoPassword) return { ok: false, problem: 'sudo-password' }
  // Сначала проверяем пароль отдельно: иначе при неверном sudo съел бы строки скрипта как новые попытки.
  // -k — не верить запомненному входу: sudo обязательно прочитает пароль первой строкой stdin,
  // и пароль никогда не попадёт в оболочку как команда.
  const check = await run(client, SUDO_CHECK, sudoPassword + '\n')
  if (check.code !== 0) return { ok: false, problem: /not in the sudoers|is not allowed|не разрешено/i.test(check.out) ? 'no-sudo' : 'sudo-wrong' }
  return { ok: true, privilege: { command: SUDO_RUN, prefix: sudoPassword + '\n' } }
}

/** Строка в одинарных кавычках для sh. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}
