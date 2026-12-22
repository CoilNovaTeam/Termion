// Прокси Termion на настоящем сервере (по умолчанию пропускается).
//
// Запуск:
//   TERMION_REAL_PROXY=root@сервер[:22]           — куда поставить тестовый прокси (нужен root или sudo без пароля);
//   TERMION_REAL_JUMP=root@другой-сервер[:22]     — необязательно: входить через этот сервер (как ssh -J);
//                                                    с него же проверяется прокси, если с компьютера до сервера не дойти;
//   TERMION_REAL_HOSTKEY_ALIAS=адрес=имя,…        — необязательно: искать ключ сервера в known_hosts под другим
//                                                    именем (как HostKeyAlias в OpenSSH), например после смены IP.
//   npm test -- realProxy
//
// Вход — ключами из ~/.ssh, ключи серверов — только из ~/.ssh/known_hosts (незнакомому ключу тест не доверяет).
// На сервере появляется служба termion-proxy-<случайный порт> и её файлы; в конце они удаляются, и тест
// сверяет, что остальные службы, контейнеры и состояние ufw те же, что были до него.
// На промежуточном сервере ничего не меняется: только вход и curl через прокси.

import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { IPC } from '../src/shared/ipc'
import type { PromptPayload, ProxyProgress, SessionNode } from '../src/shared/types'
import { newId } from '../src/shared/tree'
import { proxyUnitName, removeScript, run } from '../src/main/proxy/provision'
import { ProxyService } from '../src/main/proxy/service'
import { ConnectionManager, type Owner } from '../src/main/ssh/manager'
import { checkOpenSshKnownHosts } from '../src/main/ssh/opensshKnownHosts'
import { createRouter } from '../src/main/ssh/route'
import { ProxiesStore } from '../src/main/store/proxies'
import { SecretsStore } from '../src/main/store/secrets'

const parse = (v: string | undefined) => {
  const m = (v ?? '').match(/^([^@]+)@([^:]+)(?::(\d+))?$/)
  return m ? { username: m[1], host: m[2], port: Number(m[3] ?? 22) } : null
}
const target = parse(process.env.TERMION_REAL_PROXY)
const jump = parse(process.env.TERMION_REAL_JUMP)
const aliases = new Map(
  (process.env.TERMION_REAL_HOSTKEY_ALIAS ?? '')
    .split(',')
    .map((pair) => pair.split('=').map((s) => s.trim()))
    .filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1])
)

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'termion-real-proxy-'))
  dirs.push(d)
  return d
}

describe.skipIf(!target)('прокси Termion на настоящем сервере', () => {
  it('ставится, работает по SOCKS5 и HTTP, не пускает с неверным паролем и удаляется без следов', { timeout: 300_000 }, async () => {
    const home = homedir()
    const sessions: SessionNode[] = []
    if (jump) sessions.push({ type: 'session', id: 'jump', name: 'промежуточный', ...jump, auth: 'key', keyPath: '' })
    sessions.push({
      type: 'session',
      id: 'target',
      name: 'сервер для прокси',
      ...target!,
      auth: 'key',
      keyPath: '',
      ...(jump ? { via: { type: 'jump' as const, sessionId: 'jump' } } : {})
    })
    const find = (id: string) => sessions.find((s) => s.id === id) ?? null

    const dir = temp()
    const proxies = new ProxiesStore(dir)
    await proxies.load()
    const cipher = { available: () => true, encrypt: (s: string) => Buffer.from(s).toString('base64'), decrypt: (s: string) => Buffer.from(s, 'base64').toString() }
    const secrets = new SecretsStore(dir, cipher)
    await secrets.load()

    const prompts: PromptPayload[] = []
    const notices: string[] = []
    const failed = new Set<string>()
    let manager: ConnectionManager | null = null
    const owner: Owner = {
      id: 1,
      isDestroyed: () => false,
      send: (channel, payload) => {
        const e = payload as { connId: string; state?: string; text?: string }
        if (channel === IPC.evSshNotice && e.text) notices.push(e.text)
        if (channel === IPC.evSshState && (e.state === 'failed' || e.state === 'closed')) failed.add(e.connId)
        if (channel !== IPC.evSshPrompt) return
        // Ни пароля, ни доверия незнакомому ключу: только ключи из ~/.ssh и known_hosts.
        const p = payload as PromptPayload & { promptId: string }
        prompts.push(p)
        setImmediate(() => manager?.respond(1, p.promptId, p.kind.startsWith('hostkey') ? { accept: false } : { value: null }))
      }
    }
    /** Подключение «вкладки»: дальше вся служебная работа идёт через него, без новых входов на сервер. */
    // Сеть до сервера может терять новые соединения — несколько попыток с паузой.
    const openTab = async (sessionId: string) => {
      for (let attempt = 1; ; attempt++) {
        const connId = `tab-${sessionId}-${attempt}`
        manager!.connect(owner, connId, sessionId, 120, 30)
        const started = Date.now()
        while (!manager!.tabSource(sessionId) && !failed.has(connId) && Date.now() - started < 60_000) await new Promise((r) => setTimeout(r, 100))
        if (manager!.tabSource(sessionId)) return
        manager!.disconnect(1, connId)
        if (attempt >= 4) throw new Error(`не удалось войти на «${sessionId}»: ${notices.join(' | ')}`)
        console.log(`[real-proxy] вход на «${sessionId}» не удался (попытка ${attempt}), повтор через 15 с`)
        await new Promise((r) => setTimeout(r, 15_000))
      }
    }
    manager = new ConnectionManager({
      findSession: find,
      secrets,
      knownHosts: { lookup: () => [], remember: async () => undefined },
      checkOpenSsh: (h, p, t, k) => checkOpenSshKnownHosts(home, aliases.get(h) ?? h, p, t, k),
      homeDir: home,
      findAgent: () => null,
      route: createRouter({ findSession: find, findProxy: (id) => proxies.find(id), proxyPassword: (id) => secrets.getProxyPassword(id) })
    })
    const service = new ProxyService({ proxies, secrets, findSession: find, manager, checkTimeout: 10_000 })
    const onTarget = (cmd: string) => manager!.withServer(owner, 'target', (c) => run(c, cmd, '', 30_000))

    try {
      await openTab('target')
      if (jump) await openTab('jump')

      // ---------- что было до ----------
      const SNAPSHOT = [
        "systemctl list-units --type=service --state=running --no-legend --plain 2>/dev/null | awk '{print $1}' | grep -v '^termion-proxy-' | sort",
        'echo ---',
        "(command -v docker >/dev/null && docker ps --format '{{.Names}}' | sort) 2>/dev/null",
        'echo ---',
        "(command -v ufw >/dev/null && ufw status 2>/dev/null | head -1) || echo 'no ufw'"
      ].join('; ')
      const before = await onTarget(SNAPSHOT)
      expect(before.out, 'снимок состояния сервера').toContain('---')
      expect(prompts, 'вопросы при входе (ключ сервера не найден в known_hosts?)').toEqual([])

      // ---------- установка ----------
      const port = 20000 + Math.floor(Math.random() * 12768)
      const password = newId()
      const progress: ProxyProgress[] = []
      const res = await service.create(owner, { jobId: newId(), sessionId: 'target', name: 'проверка', port, username: 'termion-test', password }, (p) => progress.push(p))
      const steps = progress.map((p) => `${p.step}:${p.state}${p.text ? ` (${p.text})` : ''}`).join('\n')
      if (res.problem) {
        // Установка прервалась на середине — убрать то, что могло успеть появиться (только нашу службу).
        await manager
          .withServer(owner, 'target', (c) => run(c, 'sh -s', removeScript({ unit: proxyUnitName(port), port, firewall: null }), 60_000))
          .catch(() => undefined)
      }
      expect(res.problem, `${res.message}\n${res.log}\n${steps}`).toBeNull()
      const proxy = res.proxy!
      console.log(`[real-proxy] шаги:\n${steps}\n[real-proxy] итог: ${res.message ?? 'проверка с компьютера прошла'}`)

      try {
        // Служба запущена от nobody, настройки — только для root.
        const unit = proxy.managed!.unit
        const status = await onTarget(
          `systemctl is-active ${unit}; ps -o user= -p "$(systemctl show -p MainPID --value ${unit})"; stat -c '%a %U' /etc/termion-proxy/${unit}.json; journalctl -u ${unit} -n 5 --no-pager 2>/dev/null | grep -c 'listening on port ${port}'`
        )
        const [active, user, perms, listening] = status.out.trim().split('\n')
        expect(active).toBe('active')
        expect(user.trim()).toBe('nobody')
        expect(perms).toBe('600 root')
        expect(Number(listening)).toBeGreaterThan(0)

        // ---------- прокси работает: SOCKS5, HTTP, неверный пароль ----------
        // На самом сервере через 127.0.0.1 — без капризов сети; логин и пароль curl читает из stdin (-K -).
        const curl = (from: string, host: string, scheme: string, pw: string, retries = 0) =>
          manager!.withServer(owner, from, (c) =>
            run(
              c,
              `curl -sS -m 20 ${retries ? `--retry ${retries} --retry-all-errors --retry-delay 2 ` : ''}-K - -x ${scheme}://${host}:${port} -o /dev/null -w '%{http_code}' https://example.com/`,
              `proxy-user = "termion-test:${pw}"\n`,
              120_000
            )
          )
        const socks = await curl('target', '127.0.0.1', 'socks5h', password)
        const httpProxy = await curl('target', '127.0.0.1', 'http', password)
        const wrong = await curl('target', '127.0.0.1', 'socks5h', 'wrong-password')
        const wrongHttp = await curl('target', '127.0.0.1', 'http', 'wrong-password')
        console.log(
          `[real-proxy] на сервере: SOCKS5 → ${socks.out.trim()}; HTTP → ${httpProxy.out.trim()}; неверный пароль: SOCKS5 код ${wrong.code}, HTTP → ${wrongHttp.out.trim().slice(-3)}`
        )
        expect(socks.out.trim()).toBe('200')
        expect(httpProxy.out.trim()).toBe('200')
        expect(wrong.code).not.toBe(0)
        expect(wrongHttp.out).toMatch(/407/)

        // Снаружи: с промежуточного сервера (или прямо с компьютера, если сервер доступен напрямую).
        if (jump) {
          const outside = await curl('jump', target!.host, 'socks5h', password, 5)
          // Вывод curl вместе с ошибками повторных попыток: важны код завершения и последняя строка.
          const last = outside.out.trim().split('\n').pop()
          console.log(`[real-proxy] с промежуточного сервера по внешнему адресу: SOCKS5 → ${last} (код ${outside.code})`)
          expect(outside.code, `порт прокси не виден снаружи:\n${outside.out}`).toBe(0)
          expect(last).toBe('200')
        } else {
          expect(res.message, 'проверка с компьютера не прошла').toBeNull()
        }
      } finally {
        // ---------- удаление ----------
        const removed = await service.uninstall(owner, proxy.id, null)
        expect(removed).toEqual({ problem: null, message: null })
      }

      const left = await onTarget(`ls /etc/systemd/system/termion-proxy-* /opt/termion-proxy /etc/termion-proxy 2>&1 | grep -v 'No such file' ; echo end`)
      expect(left.out.trim(), 'после удаления на сервере остались файлы Termion').toBe('end')
      const after = await onTarget(SNAPSHOT)
      expect(after.out, 'службы, контейнеры или ufw изменились').toBe(before.out)
      expect(proxies.list).toEqual([])
    } finally {
      manager.disposeAll()
    }
  })
})
