// Сквозная проверка собранной программы: настоящее окно Termion + локальный SSH-сервер.
// Запуск: npm run e2e (сначала собирает программу). Скриншоты — в test-results/e2e.
// Данные программы пишутся во временную папку, настоящие сессии не затрагиваются.

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import { _electron as electron } from 'playwright-core'
import { findPython, generateKey, startTestServer, TEST_HOME, TEST_USER } from '../tests/helpers/sshServer.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const shots = join(root, 'test-results', 'e2e')
mkdirSync(shots, { recursive: true })
// Старые скриншоты убираем, чтобы в папке были только снимки этого прогона.
for (const name of readdirSync(shots)) if (name.endsWith('.png')) rmSync(join(shots, name), { force: true })
const dataDir = mkdtempSync(join(tmpdir(), 'termion-e2e-'))
const sftpRoot = mkdtempSync(join(tmpdir(), 'termion-e2e-sftp-'))
const localDir = mkdtempSync(join(tmpdir(), 'termion-e2e-local-'))
const keyDir = mkdtempSync(join(tmpdir(), 'termion-e2e-keys-'))
const PASSWORD = 'e2e-secret-пароль'

let step = 0
const log = (msg) => console.log(`  ${String(++step).padStart(2, '0')}. ${msg}`)
const fail = (msg) => {
  throw new Error(msg)
}

// TERMION_E2E_EXE=dist/win-unpacked/Termion.exe — проверить собранную программу, а не версию для разработки.
const packagedExe = process.env.TERMION_E2E_EXE ? resolve(root, process.env.TERMION_E2E_EXE) : null

/** Запущенная программа — чтобы закрыть её и при ошибке (иначе процесс теста не завершится). */
let current = null

async function launch() {
  const app = await electron.launch({
    executablePath: packagedExe ?? electronPath,
    args: packagedExe ? [] : [root],
    cwd: root,
    env: { ...process.env, TERMION_DATA_DIR: dataDir, ELECTRON_ENABLE_LOGGING: '0' }
  })
  const win = await app.firstWindow()
  current = { app, win, proc: app.process() }
  await win.waitForSelector('.app', { timeout: 20_000 })
  // Уведомления Windows не показываем на рабочем столе, а запоминаем — тест их проверит.
  await app.evaluate(({ Notification }) => {
    globalThis.e2eNotes = []
    Notification.prototype.show = function () {
      globalThis.e2eNotes.push({ title: this.title, body: this.body })
    }
  })
  return { app, win }
}

/** Уведомления Windows, которые программа показала бы. */
const notes = (app) => app.evaluate(() => globalThis.e2eNotes)

/**
 * Сообщение: при окне на переднем плане — внутри окна, иначе — уведомление Windows.
 * Возвращает, где оно оказалось.
 */
async function waitNotice(app, win, text, timeout = 15_000) {
  let where = null
  await until(
    async () => {
      if (await win.locator('.toast', { hasText: text }).count()) where = 'toast'
      else if ((await notes(app)).some((n) => `${n.title}. ${n.body}`.includes(text))) where = 'windows'
      return !!where
    },
    `нет уведомления «${text}»`,
    timeout
  )
  return where
}

/** Свободный порт на 127.0.0.1. */
async function freePort() {
  const srv = createServer()
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()
  await new Promise((r) => srv.close(r))
  return port
}

/** Отправить строку на порт и дождаться её обратно (эхо). */
function roundTrip(port, text) {
  return new Promise((resolve, reject) => {
    const sock = connect(port, '127.0.0.1', () => sock.write(text))
    let got = ''
    sock.setEncoding('utf8')
    const timer = setTimeout(() => {
      sock.destroy()
      reject(new Error('нет ответа'))
    }, 5000)
    sock.on('data', (d) => {
      got += d
      if (got.length >= text.length) {
        clearTimeout(timer)
        sock.end()
        resolve(got)
      }
    })
    sock.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

const shot = (win, name) => win.screenshot({ path: join(shots, `${name}.png`) })

async function waitStatus(win, text, timeout = 15_000) {
  await win.locator('.status', { hasText: text }).waitFor({ timeout })
}

async function waitServerLine(server, line, timeout = 10_000) {
  const start = Date.now()
  while (!server.lines.includes(line)) {
    if (Date.now() - start > timeout) fail(`сервер не получил строку «${line}»`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** HTML5-перетаскивание настоящими DOM-событиями (как у живого пользователя: с паузами). */
async function htmlDrag(win, sourceSelector, targetSelector) {
  await win.evaluate(
    async ([s, t]) => {
      const pause = () => new Promise((r) => setTimeout(r, 60))
      const src = document.querySelector(s)
      const dst = document.querySelector(t)
      if (!src || !dst) throw new Error('не найдены элементы для перетаскивания')
      const dt = new DataTransfer()
      const fire = (el, type) => {
        const r = el.getBoundingClientRect()
        el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }))
      }
      fire(src, 'dragstart')
      await pause()
      fire(dst, 'dragenter')
      fire(dst, 'dragover')
      await pause()
      fire(dst, 'dragover')
      await pause()
      fire(dst, 'drop')
      fire(src, 'dragend')
    },
    [sourceSelector, targetSelector]
  )
}

async function readJsonWhen(path, check, timeout = 5000) {
  const start = Date.now()
  for (;;) {
    let data = null
    try {
      data = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      // файл ещё не записан (настройки сохраняются с небольшой задержкой)
    }
    if (data && check(data)) return data
    if (Date.now() - start > timeout) return data ?? {}
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** Ждать, пока check() не станет true (опрос раз в 100 мс). */
async function until(check, message, timeout = 8000) {
  const start = Date.now()
  for (;;) {
    let ok = false
    try {
      ok = await check()
    } catch {
      ok = false
    }
    if (ok) return
    if (Date.now() - start > timeout) fail(typeof message === 'function' ? message() : message)
    await new Promise((r) => setTimeout(r, 100))
  }
}

const readText = (path) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

async function waitFile(path, expected) {
  await until(
    () => readText(path) === expected,
    () => `${path}: ожидалось ${JSON.stringify(expected)}, на диске ${JSON.stringify(readText(path))}`
  )
}

/** Строка в Windows-1251 (только латиница и кириллица — для тестов достаточно). */
function cp1251(text) {
  return Buffer.from(
    Array.from(text, (ch) => {
      const c = ch.codePointAt(0)
      if (c < 0x80) return c
      if (c >= 0x410 && c <= 0x44f) return c - 0x410 + 0xc0
      if (c === 0x401) return 0xa8
      if (c === 0x451) return 0xb8
      throw new Error(`нет в cp1251: ${ch}`)
    })
  )
}

/** Файлы «сервера» для проверки дерева и редактора. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 1, 2, 3])
function seedServerFiles(server) {
  const put = (path, data) => {
    const real = server.real(path)
    mkdirSync(dirname(real), { recursive: true })
    writeFileSync(real, data)
  }
  put(`${TEST_HOME}/app/config.yml`, 'name: demo\r\nport: 8080\r\n')
  put(`${TEST_HOME}/app/legacy.txt`, cp1251('Привет, мир\r\n'))
  put(`${TEST_HOME}/app/logo.png`, PNG)
  put(`${TEST_HOME}/notes.txt`, 'notes\n')
  put(`${TEST_HOME}/.bashrc`, "alias ll='ls -l'\n")
  put('/etc/nginx/nginx.conf', 'user www-data;\n')
  put('/etc/nginx/conf.d/site.conf', 'server { listen 80; }\n')
  for (const name of ['a.txt', 'b.txt', 'c.txt']) put(`${TEST_HOME}/move/${name}`, `${name}\n`)
  mkdirSync(server.real(`${TEST_HOME}/move/sub`), { recursive: true })
  mkdirSync(server.real(`${TEST_HOME}/move/target`), { recursive: true })
  put(`${TEST_HOME}/zip/top.txt`, 'top\n')
  put(`${TEST_HOME}/zip/inner/deep.txt`, 'глубоко\n')
}

/** Начать перетаскивание строки дерева и вернуть ссылку для Проводника (DownloadURL). */
async function dragOutUrl(win, selector) {
  return win.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) throw new Error('нет строки ' + sel)
    const dt = new DataTransfer()
    const r = el.getBoundingClientRect()
    el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.x + 8, clientY: r.y + 8 }))
    const url = dt.getData('DownloadURL')
    el.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }))
    return url
  }, selector)
}

/** Скачать ссылку так же, как это делает Chromium, когда её отпускают в Проводнике. */
async function fetchLikeExplorer(app, link, target) {
  await app.evaluate(
    async ({ BrowserWindow, session }, { link, target }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents
      await new Promise((resolve, reject) => {
        session.defaultSession.once('will-download', (_e, item) => {
          item.setSavePath(target)
          item.once('done', (_e2, state) => (state === 'completed' ? resolve(undefined) : reject(new Error(`скачивание: ${state}`))))
        })
        wc.downloadURL(link)
      })
    },
    { link, target }
  )
}

async function typeInTerminal(win, text) {
  await win.locator('.term-view.active .xterm').click({ position: { x: 200, y: 120 } })
  await win.keyboard.type(text, { delay: 8 })
  await win.keyboard.press('Enter')
}

// ---------- обзор серверов: выдуманные серверы и история за сутки ----------

const MIN = 60_000
const HOUR = 60 * MIN

/** Псевдослучайные числа с зерном — графики одинаковые от запуска к запуску. */
function random(seed) {
  let s = seed >>> 0
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32
}

const r2 = (v) => Math.round(v * 100) / 100
const clampPct = (v) => Math.max(0, Math.min(100, v))

/**
 * Поминутная история за сутки: дневной ритм нагрузки, шум, всплески, перерывы (программа была
 * закрыта, сервер недоступен). Последние три часа плавно сходятся к тому, что отдаёт тестовый сервер.
 * Формат точки — как в monitor-history.json: [время, замеров, ЦП, память, диск, приём, отдача, нагрузка].
 */
function fakeHistory(now, { seed, cpu, mem, disk, live, gaps = [], spikes = [] }) {
  const rnd = random(seed)
  const end = Math.floor(now / MIN) * MIN // текущую минуту дополнят живые замеры
  const points = []
  for (let t = end - 24 * HOUR + MIN; t < end; t += MIN) {
    const ago = now - t
    if (gaps.some(([from, to]) => ago <= from && ago >= to)) continue
    const d = new Date(t)
    const hour = d.getHours() + d.getMinutes() / 60
    const day = Math.max(0, Math.sin(((hour - 7) / 16) * Math.PI)) // рабочий день 7:00–23:00
    const spike = spikes.some(([at, len]) => ago <= at && ago >= at - len) ? 45 + rnd() * 20 : 0
    const near = Math.max(0, 1 - ago / (3 * HOUR))
    const blend = near * near * (3 - 2 * near) // плавно, без ступеньки в конце
    const mix = (v, target) => v + (target - v) * blend
    const c = clampPct(mix(cpu[0] + cpu[1] * day + (rnd() - 0.5) * 8 + spike, live.cpu))
    const m = clampPct(mix(mem[0] + mem[1] * day + (rnd() - 0.5) * 3, live.mem))
    const k = mix(disk[0] + (disk[1] - disk[0]) * (1 - ago / (24 * HOUR)), live.disk)
    const rx = Math.round((40 + 600 * day * rnd()) * 1024)
    const tx = Math.round((5 + 120 * day * rnd()) * 1024)
    points.push([t, 12, r2(c), r2(m), r2(k), rx, tx, r2((c / 100) * 2 * (0.8 + rnd() * 0.4))])
  }
  return points
}

/** Что отдают тестовые серверы прямо сейчас (см. tests/helpers/sshServer.ts). */
const LIVE = { cpu: 25, mem: 30.2, disk: 47.5 }
const LIVE_FULL = { ...LIVE, disk: 93 }

const DEMO = {
  web: { id: 'e2e-web-01', name: 'web-01' },
  db: { id: 'e2e-db-main', name: 'db-main' },
  backup: { id: 'e2e-backup', name: 'backup' },
  old: { id: 'e2e-old-vps', name: 'old-vps' },
  staging: { id: 'e2e-staging', name: 'staging' }
}

/** Сессии, ключ второго сервера, история подключений и графиков — пока программа закрыта. */
function seedDashboard() {
  const now = Date.now()
  const node = (demo, port, auth) => ({
    type: 'session',
    ...demo,
    host: '127.0.0.1',
    port,
    username: TEST_USER,
    auth,
    keyPath: auth === 'key' ? clientKeyPath : ''
  })
  const sessionsPath = join(dataDir, 'sessions.json')
  const sessions = JSON.parse(readFileSync(sessionsPath, 'utf8'))
  sessions.tree.push(
    node(DEMO.web, server.port, 'key'),
    node(DEMO.db, server2.port, 'key'),
    node(DEMO.backup, server.port, 'password'), // пароль не сохранён — «нужен вход»
    node(DEMO.old, 1, 'key'), // никто не слушает — «недоступен»
    node(DEMO.staging, server.port, 'key')
  )
  writeFileSync(sessionsPath, JSON.stringify(sessions, null, 2))

  // Второй сервер с тем же ключом: доверие переносим, как будто ключ уже подтверждали.
  const knownPath = join(dataDir, 'known_hosts.json')
  const known = JSON.parse(readFileSync(knownPath, 'utf8'))
  known.hosts[`[127.0.0.1]:${server2.port}`] = known.hosts[`[127.0.0.1]:${server.port}`]
  writeFileSync(knownPath, JSON.stringify(known, null, 2))

  const usagePath = join(dataDir, 'usage.json')
  const usage = existsSync(usagePath) ? JSON.parse(readFileSync(usagePath, 'utf8')) : { version: 1, visits: {} }
  const visits = (n, everyHours) => Array.from({ length: n }, (_, i) => now - (n - i) * everyHours * HOUR)
  Object.assign(usage.visits, {
    [DEMO.web.id]: visits(15, 20),
    [DEMO.db.id]: visits(12, 30),
    [DEMO.backup.id]: visits(6, 60),
    [DEMO.old.id]: visits(4, 100)
  })
  writeFileSync(usagePath, JSON.stringify(usage))

  const historyPath = join(dataDir, 'monitor-history.json')
  const history = existsSync(historyPath) ? JSON.parse(readFileSync(historyPath, 'utf8')) : { version: 1, series: {} }
  const testId = sessions.tree.find((n) => n.type === 'folder').children[0].id
  const real = history.series[testId] ?? []
  const firstReal = real.length ? real[0][0] : now
  history.series[testId] = [
    ...fakeHistory(now, { seed: 1, cpu: [8, 22], mem: [24, 10], disk: [46.8, 47.5], live: LIVE, gaps: [[19 * HOUR, 15 * HOUR]] }).filter((p) => p[0] < firstReal),
    ...real
  ]
  Object.assign(history.series, {
    [DEMO.web.id]: fakeHistory(now, { seed: 2, cpu: [12, 38], mem: [38, 18], disk: [46, 47.5], live: LIVE, spikes: [[5 * HOUR, 25 * MIN], [13 * HOUR, 12 * MIN]] }),
    [DEMO.db.id]: fakeHistory(now, { seed: 3, cpu: [20, 30], mem: [72, 12], disk: [87.5, 93], live: LIVE_FULL, spikes: [[3 * HOUR, 40 * MIN]] }),
    [DEMO.backup.id]: fakeHistory(now, { seed: 4, cpu: [4, 6], mem: [18, 4], disk: [70, 71], live: LIVE, gaps: [[8 * HOUR, 0]], spikes: [[20 * HOUR, 90 * MIN]] }),
    [DEMO.old.id]: fakeHistory(now, { seed: 5, cpu: [30, 25], mem: [55, 10], disk: [79, 80], live: LIVE, gaps: [[3 * HOUR, 0]] })
  })
  writeFileSync(historyPath, JSON.stringify(history))
}

// Вход по ключу — для серверов обзора (фоновое подключение пароль не спрашивает).
const clientKey = generateKey()
const clientKeyPath = join(keyDir, 'id_ed25519')
writeFileSync(clientKeyPath, clientKey.private)
const hostKey = generateKey().private

// proxyHost: на этот «сервер» можно поставить прокси Termion (тестовый сервер запустит настоящий прокси на 127.0.0.1).
// fakeDns: имена, которые этот сервер «видит» в своей сети (для проверки пути через него).
const fakeDns = {}
// Службы и контейнеры «сервера» (выдуманные) — для вкладки «Службы».
const WEB_ID = 'a1b2c3d4e5f6'.repeat(5) + 'a1b2'
const fakeServices = {
  units: [
    { name: 'nginx.service', description: 'A high performance web server', active: 'active', sub: 'running', enabled: 'enabled' },
    { name: 'demo-worker.service', description: 'Demo queue worker', active: 'failed', sub: 'failed', enabled: 'enabled', broken: true },
    { name: 'backup.service', description: 'Nightly backup', active: 'inactive', sub: 'dead', enabled: 'disabled' },
    { name: 'ssh.service', description: 'OpenBSD Secure Shell server', active: 'active', sub: 'running', enabled: 'enabled' },
    { name: 'cron.service', description: 'Regular background program processing daemon', active: 'active', sub: 'running', enabled: 'enabled' }
  ],
  containers: [
    { id: WEB_ID, name: 'web', image: 'nginx:1.27', state: 'running', status: 'Up 3 hours (healthy)', ports: '0.0.0.0:8080->80/tcp', logs: ['2026-01-01T00:00:00Z GET / 200', '2026-01-01T00:00:01Z GET /health 200'] },
    { id: 'b2c3d4e5f6a1'.repeat(5) + 'b2c3', name: 'db', image: 'postgres:16', state: 'exited', status: 'Exited (1) 2 days ago' }
  ],
  journal: { 'nginx.service': Array.from({ length: 40 }, (_, i) => `2026-01-01T00:00:${String(i).padStart(2, '0')}+0000 demo nginx[100]: request ${i + 1} served`) },
  log: []
}
// Веб-панель «на сервере»: настоящая страница на 127.0.0.1 компьютера (тестовый сервер ведёт туда
// direct-tcpip), имя demo-panel.internal знает только сервер. Каждый запрос страницы записывается.
const webHits = []
const WEB_PAGES = { '/': 'Demo dashboard', '/about': 'About demo', '/report': 'Demo report' }
const webPage = createHttpServer((req, res) => {
  webHits.push({ host: req.headers.host ?? '', url: req.url ?? '', ua: req.headers['user-agent'] ?? '', cookie: req.headers.cookie ?? '' })
  const title = WEB_PAGES[req.url ?? '']
  if (!title) {
    res.writeHead(404)
    return res.end('not found')
  }
  const headers = { 'Content-Type': 'text/html; charset=utf-8' }
  if (!req.headers.cookie?.includes('demo=1')) headers['Set-Cookie'] = 'demo=1; Path=/; HttpOnly'
  res.writeHead(200, headers)
  res.end(
    `<!doctype html><title>${title}</title><body style="font:15px sans-serif;padding:24px;background:#f6f7f9;color:#222">` +
      `<h1>${title}</h1><p>Termion e2e panel: status ok, 3 workers.</p>` +
      '<p><a id="about" href="/about">About</a> · <a id="blank" href="/report" target="_blank">Report in a new window</a></p></body>'
  )
})
await new Promise((r) => webPage.listen(0, '127.0.0.1', r))
const webPort = webPage.address().port
const webClosed = await freePort()
fakeDns['demo-panel.internal'] = '127.0.0.1'
const webListen = {
  ss: [
    'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
    `LISTEN 0 4096 127.0.0.1:${webPort} 0.0.0.0:* users:(("demo-panel",pid=10,fd=3))`,
    `LISTEN 0 128 127.0.0.1:${webClosed} 0.0.0.0:*`,
    'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))'
  ].join('\n')
}
const pageHits = () => webHits.filter((h) => h.url === '/' && /Chrome\//.test(h.ua))
const server = await startTestServer({ password: PASSWORD, sftpRoot, hostKey, clientKeys: [clientKey.parsed], proxyHost: {}, hosts: fakeDns, services: fakeServices, webListen })
// Второй «сервер» для обзора: другой Linux и почти заполненный диск.
const server2 = await startTestServer({ hostKey, clientKeys: [clientKey.parsed], fakeLinux: { os: 'Debian GNU/Linux 12 (bookworm)', rootUsedPct: 93 } })
seedServerFiles(server)
console.log(`Тестовый SSH-сервер: 127.0.0.1:${server.port}; данные: ${dataDir}`)
console.log(`Программа: ${packagedExe ?? 'версия для разработки (out/)'}`)

try {
  // ---------- первый запуск ----------
  let { app, win } = await launch()
  await win.setViewportSize?.({ width: 1360, height: 840 }).catch(() => undefined)
  await win.locator('.empty h2', { hasText: 'Termion' }).waitFor()
  await shot(win, '01-empty')
  log('Первый запуск: пустой список и приветствие')

  await win.locator('.empty-actions button', { hasText: 'Новая сессия' }).click()
  await win.getByLabel('Название').fill('Тестовый сервер')
  await win.getByLabel('Адрес сервера').fill(`${TEST_USER}@127.0.0.1:${server.port}`)
  await win.getByLabel('Название').click() // уход с поля адреса разбирает user@host:port
  const port = await win.getByLabel('Порт').inputValue()
  const user = await win.getByLabel('Пользователь').inputValue()
  if (port !== String(server.port) || user !== TEST_USER) fail(`не разобран адрес: порт ${port}, пользователь ${user}`)
  await shot(win, '02-session-dialog')
  log('Окно новой сессии: «user@host:port» разобран на поля')

  await win.getByRole('button', { name: 'Сохранить и подключиться' }).click()
  await win.getByRole('button', { name: 'Доверять и подключиться' }).waitFor()
  await shot(win, '03-hostkey')
  await win.getByRole('button', { name: 'Доверять и подключиться' }).click()
  log('Вопрос о новом ключе сервера — подтверждён')

  await win.getByPlaceholder('пароль', { exact: true }).waitFor()
  await win.getByPlaceholder('пароль', { exact: true }).fill(PASSWORD)
  await shot(win, '04-password')
  await win.keyboard.press('Enter')
  await waitStatus(win, 'Подключено')
  log('Пароль принят, статус «Подключено»')

  await typeInTerminal(win, 'hello from termion')
  await waitServerLine(server, 'hello from termion')
  await typeInTerminal(win, 'привет, сервер')
  await waitServerLine(server, 'привет, сервер')
  log('Ввод в терминал доходит до сервера (латиница и кириллица)')

  await typeInTerminal(win, 'flood 3000000')
  await typeInTerminal(win, 'after flood')
  await waitServerLine(server, 'after flood', 30_000)
  await waitStatus(win, 'Подключено')
  await shot(win, '05-terminal')
  log('3 МБ вывода отрисованы, терминал отзывчив')

  // ---------- сведения о сервере ----------
  const meters = win.locator('.status .meters')
  await meters.waitFor({ timeout: 15_000 })
  await win.locator('.status .meters', { hasText: 'ЦП' }).waitFor()
  const metersText = await meters.innerText()
  if (!/ЦП\s*2[3-7]%/.test(metersText) || !metersText.includes('ОЗУ') || !metersText.includes('своб.')) fail(`индикаторы: ${metersText}`)
  await meters.click()
  const pop = win.locator('.srv-pop')
  await pop.locator('.srv-proc', { hasText: 'node' }).waitFor({ timeout: 15_000 })
  const popText = await pop.innerText()
  for (const expected of ['Ubuntu 24.04.1 LTS', 'Xeon', 'KVM', '/mnt/data backup', '203.0.113.10', 'nginx: worker', 'работает 3 дн · исправен']) {
    if (!popText.includes(expected)) fail(`в сводке о сервере нет «${expected}»`)
  }
  const procNames = await pop.locator('.srv-proc .pn').allInnerTexts()
  if (procNames.some((n) => n === 'sh' || n === 'cat')) fail(`в списке процессов виден сам сбор сведений: ${procNames}`)
  await shot(win, 'h1-server')
  await win.keyboard.press('Escape')
  await pop.waitFor({ state: 'detached' })
  log('Сведения о сервере: индикаторы в строке состояния и подробная сводка')

  // ---------- макросы ----------
  const countLine = (line) => server.lines.filter((l) => l === line).length
  await win.locator('.macros .chip-add').click()
  const macroModal = win.locator('.modal', { hasText: 'Новый макрос' })
  await macroModal.waitFor()
  await macroModal.getByLabel('Название').fill('Проверка сервера')
  await macroModal.locator('textarea').fill(['echo macro-one', 'echo macro-two'].join('\n'))
  await macroModal.getByLabel('Горячая клавиша').click()
  await win.keyboard.press('Control+Alt+Digit1')
  if ((await macroModal.getByLabel('Горячая клавиша').inputValue()) !== 'Ctrl+Alt+1') fail('горячая клавиша не записалась')
  await shot(win, 'j1-macro-dialog')
  await macroModal.getByRole('button', { name: 'Сохранить' }).click()
  const chip = win.locator('.macros .chip', { hasText: 'Проверка сервера' })
  await chip.click()
  await waitServerLine(server, 'echo macro-one')
  await waitServerLine(server, 'echo macro-two')
  await win.locator('.term-view.active .xterm').click({ position: { x: 200, y: 120 } })
  await win.keyboard.press('Control+Alt+Digit1')
  await until(() => countLine('echo macro-two') === 2, 'горячая клавиша макроса не сработала')
  log('Макрос: создан, выполняется кнопкой и горячей клавишей Ctrl+Alt+1')

  await win.locator('.row.sess', { hasText: 'Тестовый сервер' }).click({ button: 'right' })
  await win.locator('.ctx-item', { hasText: 'Новый макрос для сессии' }).click()
  const sessionMacro = win.locator('.modal', { hasText: 'Новый макрос' })
  await sessionMacro.getByLabel('Название').fill('При входе')
  await sessionMacro.locator('textarea').fill('echo autorun-ok')
  await sessionMacro.getByRole('button', { name: 'Сохранить' }).click()
  await win.locator('.macros .chip', { hasText: 'При входе' }).waitFor()
  await win.locator('.row.sess', { hasText: 'Тестовый сервер' }).click({ button: 'right' })
  await win.locator('.ctx-item', { hasText: 'Изменить' }).click()
  await win.locator('.modal').getByLabel('После входа выполнить').selectOption({ label: 'При входе' })
  await win.locator('.modal').getByRole('button', { name: 'Сохранить', exact: true }).click()
  await win.locator('.modal').waitFor({ state: 'detached' })
  await win.locator('.term-view.active .xterm').click({ position: { x: 200, y: 120 } })
  await win.keyboard.press('Control+Shift+R')
  await waitServerLine(server, 'echo autorun-ok', 20_000)
  await shot(win, 'j2-macros-bar')
  await win.locator('.macros .chip.running').waitFor({ state: 'detached', timeout: 3000 })
  const savedMacros = await readJsonWhen(join(dataDir, 'macros.json'), (d) => d.macros?.length === 2)
  if (savedMacros.macros?.length !== 2) fail('macros.json не сохранён')
  const savedSessions = await readJsonWhen(join(dataDir, 'sessions.json'), (d) => !!d.tree?.[0]?.onConnect)
  if (!savedSessions.tree?.[0]?.onConnect) fail('«После входа выполнить» не сохранилось в сессии')
  log('Макрос сессии: выполняется сам после входа («После входа выполнить»), всё сохранено')

  // ---------- файлы данных ----------
  const sessions = JSON.parse(readFileSync(join(dataDir, 'sessions.json'), 'utf8'))
  if (sessions.tree[0]?.host !== '127.0.0.1' || sessions.tree[0]?.port !== server.port) fail('сессия не сохранена')
  const secretsRaw = readFileSync(join(dataDir, 'secrets.json'), 'utf8')
  if (secretsRaw.includes(PASSWORD)) fail('пароль лежит в secrets.json открытым текстом!')
  if (!Object.keys(JSON.parse(secretsRaw).sessions).length) fail('пароль не сохранён')
  const known = JSON.parse(readFileSync(join(dataDir, 'known_hosts.json'), 'utf8'))
  if (!Object.values(known.hosts)[0]?.[0]?.key) fail('ключ сервера не сохранён')
  log('sessions.json, known_hosts.json и зашифрованный secrets.json на месте')

  // ---------- файлы на сервере ----------
  const files = win.locator('.files')
  const row = (path) => files.locator(`.row[data-path="${path}"]`)
  const activeFileTab = win.locator('.tab.is-file.active')
  const dirtyMark = win.locator('.tab.is-file.active .tab-x.dirty')
  const editorLine = (text) => win.locator('.editor-view.active .cm-line', { hasText: text })
  const typeAtEnd = async (text) => {
    await win.locator('.editor-view.active .cm-content').click()
    await win.keyboard.press('Control+End')
    await win.keyboard.type(text)
    await dirtyMark.waitFor()
  }

  await row(`${TEST_HOME}/app`).waitFor({ timeout: 15_000 })
  if ((await row(`${TEST_HOME}/.bashrc`).count()) !== 1) fail('скрытые файлы не показаны')
  await row(`${TEST_HOME}/app`).click()
  await row(`${TEST_HOME}/app/config.yml`).waitFor()
  await shot(win, 'f1-files')
  log('Дерево файлов сервера: домашняя папка, папка раскрывается щелчком')

  await row(`${TEST_HOME}/app/config.yml`).dblclick()
  await editorLine('port: 8080').waitFor()
  await typeAtEnd('debug: true')
  await shot(win, 'f2-editor')
  await win.keyboard.press('Control+S')
  await waitFile(server.real(`${TEST_HOME}/app/config.yml`), 'name: demo\r\nport: 8080\r\ndebug: true')
  await dirtyMark.waitFor({ state: 'detached' })
  log('Редактор: файл открыт, изменён и сохранён по Ctrl+S, окончания строк CRLF сохранены')

  const cfgPath = server.real(`${TEST_HOME}/app/config.yml`)
  writeFileSync(cfgPath, 'changed on server\n')
  const later = new Date(Date.now() + 120_000)
  utimesSync(cfgPath, later, later)
  await typeAtEnd('!')
  await win.keyboard.press('Control+S')
  await win.locator('.modal', { hasText: 'Файл изменён на сервере' }).waitFor()
  await shot(win, 'f3-conflict')
  await win.getByRole('button', { name: 'Перезаписать' }).click()
  await waitFile(cfgPath, 'name: demo\r\nport: 8080\r\ndebug: true!')
  await dirtyMark.waitFor({ state: 'detached' })
  log('Файл изменили на сервере — при сохранении вопрос, «Перезаписать» работает')

  await row(`${TEST_HOME}/app/legacy.txt`).dblclick()
  await editorLine('Привет, мир').waitFor()
  await win.locator('.status', { hasText: 'Windows-1251' }).waitFor()
  await win.locator('.status', { hasText: 'CRLF' }).waitFor()
  await typeAtEnd('Пока')
  await win.keyboard.press('Control+S')
  const legacyPath = server.real(`${TEST_HOME}/app/legacy.txt`)
  const legacyText = () => new TextDecoder('windows-1251').decode(readFileSync(legacyPath))
  await until(() => legacyText() === 'Привет, мир\r\nПока', () => `legacy.txt сохранён неверно: ${JSON.stringify(legacyText())}`)
  log('Файл в Windows-1251: кириллица прочитана и сохранена в той же кодировке')

  await row(`${TEST_HOME}/app/logo.png`).dblclick()
  await win.locator('.editor-view.active .ed-overlay', { hasText: 'двоичный файл' }).waitFor()
  const savedPng = join(localDir, 'logo.png')
  await app.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target })
  }, savedPng)
  await win.locator('.editor-view.active .ed-overlay button', { hasText: 'Скачать' }).click()
  await until(() => existsSync(savedPng) && readFileSync(savedPng).equals(PNG), 'logo.png не скачан')
  await files.locator('.xfer.done').first().waitFor()
  await shot(win, 'f4-download')
  await win.keyboard.press('Control+Shift+W')
  await win.locator('.tab.is-file', { hasText: 'logo.png' }).waitFor({ state: 'detached' })
  log('Двоичный файл не открывается как текст; скачивание на компьютер — «Готово»')

  await row(`${TEST_HOME}/app/config.yml`).click()
  await files.locator('button[title="Новый файл"]').click()
  await files.locator('.inline-input').waitFor()
  await win.keyboard.type('hello.sh')
  await win.keyboard.press('Enter')
  await activeFileTab.filter({ hasText: 'hello.sh' }).waitFor()
  await win.locator('.editor-view.active .cm-content').click()
  await win.keyboard.type('echo hi')
  await dirtyMark.waitFor()
  await win.keyboard.press('Control+S')
  await waitFile(server.real(`${TEST_HOME}/app/hello.sh`), 'echo hi')
  log('Новый файл создан из дерева и сразу открыт в редакторе')

  await row(`${TEST_HOME}/app/hello.sh`).click()
  await win.keyboard.press('F2')
  await files.locator('.inline-input').waitFor()
  await win.keyboard.press('Control+A')
  await win.keyboard.type('run.sh')
  await win.keyboard.press('Enter')
  await row(`${TEST_HOME}/app/run.sh`).waitFor()
  if (existsSync(server.real(`${TEST_HOME}/app/hello.sh`))) fail('после переименования осталось старое имя')
  await win.locator('.tab.is-file', { hasText: 'run.sh' }).waitFor()
  log('Переименование (F2): файл на сервере и вкладка редактора получили новое имя')

  await row(`${TEST_HOME}/app/run.sh`).click()
  await win.keyboard.press('Delete')
  await win.locator('.modal', { hasText: 'Удалить файл?' }).waitFor()
  await win.locator('.modal').getByRole('button', { name: 'Удалить' }).click()
  await row(`${TEST_HOME}/app/run.sh`).waitFor({ state: 'detached' })
  if (existsSync(server.real(`${TEST_HOME}/app/run.sh`))) fail('файл не удалён')
  await win.locator('.tab.is-file', { hasText: 'run.sh' }).waitFor({ state: 'detached' })
  log('Удаление (Del) с подтверждением; вкладка удалённого файла закрыта')

  const localFile = join(localDir, 'upload me.txt')
  writeFileSync(localFile, 'uploaded content')
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths })
  }, [localFile])
  await files.locator('button[title="Загрузить файлы на сервер"]').click()
  await waitFile(server.real(`${TEST_HOME}/upload me.txt`), 'uploaded content')
  await row(`${TEST_HOME}/upload me.txt`).waitFor()
  log('Загрузка с компьютера: файл на сервере и сразу в дереве')

  await win.locator('.tab.is-term').click()
  await typeInTerminal(win, 'cd /etc/nginx')
  await files.locator('.crumb.last', { hasText: 'nginx' }).waitFor()
  await row('/etc/nginx/nginx.conf').waitFor()
  await row('/etc/nginx/conf.d').click({ button: 'right' })
  await win.locator('.ctx-item', { hasText: 'Перейти сюда в терминале' }).click()
  await waitServerLine(server, 'cd /etc/nginx/conf.d')
  await row('/etc/nginx/conf.d/site.conf').waitFor()
  await shot(win, 'f5-follow')
  log('Дерево следует за папкой терминала; «Перейти сюда в терминале» отправляет cd')

  await row('/etc/nginx/conf.d/site.conf').dblclick()
  await editorLine('listen 80').waitFor()
  await typeAtEnd('# note')
  await win.keyboard.press('Control+Shift+W')
  await win.locator('.modal', { hasText: 'Сохранить изменения?' }).waitFor()
  await win.locator('.modal').getByRole('button', { name: 'Отмена' }).click()
  await dirtyMark.waitFor()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  await win.locator('.modal', { hasText: 'Сохранить изменения перед выходом?' }).waitFor()
  await shot(win, 'f6-close-app')
  await win.locator('.modal').getByRole('button', { name: 'Отмена' }).click()
  await win.waitForTimeout(400)
  if (win.isClosed()) fail('окно закрылось, хотя нажата «Отмена»')
  log('Несохранённый файл: вопрос при закрытии вкладки и при выходе из программы')

  await win.keyboard.press('Control+Shift+W')
  await win.locator('.modal', { hasText: 'Сохранить изменения?' }).waitFor()
  await win.locator('.modal').getByRole('button', { name: 'Сохранить', exact: true }).click()
  await waitFile(server.real('/etc/nginx/conf.d/site.conf'), 'server { listen 80; }\n# note')
  await win.locator('.tab.is-file', { hasText: 'site.conf' }).waitFor({ state: 'detached' })
  log('«Сохранить» в окне закрытия вкладки: файл записан, вкладка закрыта')
  await win.locator('.tab.is-term').click()

  // ---------- выделение, перемещение, перетаскивание в Проводник ----------
  const moveDir = `${TEST_HOME}/move`
  const rowSel = (path) => `.files .row[data-path="${path}"]`
  await files.locator('button[title^="Домашняя папка"]').click()
  await row(moveDir).waitFor()
  await row(moveDir).click()
  await row(`${moveDir}/a.txt`).waitFor()
  await row(`${moveDir}/a.txt`).click()
  await row(`${moveDir}/b.txt`).click({ modifiers: ['Control'] })
  await files.locator('.sel-bar', { hasText: 'Выделено: 2' }).waitFor()
  await row(`${moveDir}/c.txt`).click({ modifiers: ['Shift'] })
  const selectedNow = await files.locator('.row.selected').evaluateAll((els) => els.map((el) => el.getAttribute('data-path')))
  if (selectedNow.join(',') !== `${moveDir}/b.txt,${moveDir}/c.txt`) fail(`Shift+щелчок выделил не то: ${selectedNow}`)
  await shot(win, 'g1-multiselect')
  log('Выделение нескольких файлов: Ctrl+щелчок и Shift+щелчок, строка «Выделено: 2»')

  await htmlDrag(win, rowSel(`${moveDir}/b.txt`), rowSel(`${moveDir}/target`))
  await win.locator('.modal', { hasText: 'Переместить 2 объекта?' }).waitFor()
  await shot(win, 'g2-move-dialog')
  await win.locator('.modal').getByRole('button', { name: 'Переместить' }).click()
  await waitFile(server.real(`${moveDir}/target/b.txt`), 'b.txt\n')
  await waitFile(server.real(`${moveDir}/target/c.txt`), 'c.txt\n')
  if (existsSync(server.real(`${moveDir}/b.txt`))) fail('после перемещения файл остался на старом месте')
  await row(`${moveDir}/target/c.txt`).waitFor()
  log('Перетаскивание внутри дерева: 2 файла перемещены в папку (с подтверждением)')

  await htmlDrag(win, rowSel(`${moveDir}/a.txt`), rowSel(`${moveDir}/sub`))
  await win.locator('.modal', { hasText: 'Переместить?' }).waitFor()
  await win.locator('.modal').getByLabel('Больше не спрашивать').check()
  await win.locator('.modal').getByRole('button', { name: 'Переместить' }).click()
  await waitFile(server.real(`${moveDir}/sub/a.txt`), 'a.txt\n')
  await row(`${moveDir}/sub`).waitFor()
  await htmlDrag(win, rowSel(`${moveDir}/sub`), rowSel(`${moveDir}/target`))
  await waitFile(server.real(`${moveDir}/target/sub/a.txt`), 'a.txt\n')
  if (await win.locator('.modal').count()) fail('после «Больше не спрашивать» снова появился вопрос')
  const afterMoves = await readJsonWhen(join(dataDir, 'settings.json'), (d) => d.files?.confirmMove === false)
  if (afterMoves.files?.confirmMove !== false) fail('настройка «не спрашивать» не сохранилась')
  log('«Больше не спрашивать»: папка перемещена сразу, настройка сохранена')

  await row(`${moveDir}/target/b.txt`).click()
  await row(`${moveDir}/target/c.txt`).click({ modifiers: ['Control'] })
  await win.keyboard.press('Delete')
  await win.locator('.modal', { hasText: 'Удалить 2 объекта?' }).waitFor()
  await win.locator('.modal').getByRole('button', { name: 'Удалить' }).click()
  await row(`${moveDir}/target/b.txt`).waitFor({ state: 'detached' })
  if (existsSync(server.real(`${moveDir}/target/b.txt`)) || existsSync(server.real(`${moveDir}/target/c.txt`))) fail('файлы не удалены')
  log('Удаление нескольких выделенных файлов одним подтверждением')

  const fileUrl = await dragOutUrl(win, rowSel(`${TEST_HOME}/notes.txt`))
  const [fileMime, fileName, ...fileRest] = fileUrl.split(':')
  if (fileMime !== 'application/octet-stream' || fileName !== 'notes.txt') fail(`ссылка для Проводника: ${fileUrl}`)
  await new Promise((r) => setTimeout(r, 300))
  const outFile = join(localDir, 'dragged-notes.txt')
  await fetchLikeExplorer(app, fileRest.join(':'), outFile)
  if (readFileSync(outFile, 'utf8') !== 'notes\n') fail('перетащенный в Проводник файл не совпадает')
  await files.locator('.xfer.done', { hasText: 'Передано в Проводник' }).first().waitFor()
  log('Перетаскивание файла в Проводник: ссылка DownloadURL, файл скачивается как есть')

  const zipUrl = await dragOutUrl(win, rowSel(`${TEST_HOME}/zip`))
  const [zipMime, zipName, ...zipRest] = zipUrl.split(':')
  if (zipMime !== 'application/zip' || zipName !== 'zip.zip') fail(`ссылка для папки: ${zipUrl}`)
  await new Promise((r) => setTimeout(r, 300))
  const outZip = join(localDir, 'dragged.zip')
  await fetchLikeExplorer(app, zipRest.join(':'), outZip)
  const unpacked = join(localDir, 'unzipped')
  mkdirSync(unpacked)
  execFileSync('C:\\Windows\\System32\\tar.exe', ['-xf', outZip, '-C', unpacked])
  if (readFileSync(join(unpacked, 'zip', 'inner', 'deep.txt'), 'utf8') !== 'глубоко\n') fail('в архиве папки не то содержимое')
  await shot(win, 'g3-dragout')
  log('Перетаскивание папки в Проводник: zip-архив с вложенными папками')

  // ---------- повторное подключение без вопросов ----------
  await win.keyboard.press('Control+Shift+W')
  // Вкладок нет — на экране обзор. Он пуст, пока серверы не добавлены, и лишь подсказывает, с чем вы работали.
  await win.locator('.db .db-welcome .db-chip', { hasText: 'Тестовый сервер' }).waitFor()
  await win.locator('.row.sess', { hasText: 'Тестовый сервер' }).dblclick()
  await waitStatus(win, 'Подключено')
  if (await win.locator('.overlay').count()) fail('при повторном подключении появился вопрос')
  log('Повторное подключение: ни одного вопроса (ключ и пароль запомнены)')

  // ---------- папки, меню, темы ----------
  await win.locator('.sessions .ph-actions button[title="Новая папка"]').click()
  await win.getByLabel('Название').fill('Продакшн')
  await win.getByRole('button', { name: 'Создать' }).click()
  await win.locator('.row.folder', { hasText: 'Продакшн' }).waitFor()
  await htmlDrag(win, '.row.sess', '.row.folder')
  const inFolder = (data) => data.tree.find((n) => n.type === 'folder')?.children?.[0]?.name === 'Тестовый сервер'
  const afterDrag = await readJsonWhen(join(dataDir, 'sessions.json'), inFolder)
  if (!inFolder(afterDrag)) fail('перетаскивание сессии в папку не сработало')
  if (afterDrag.tree.length !== 1) fail('после перетаскивания сессия осталась и в корне')
  log('Папка создана, сессия перетащена в неё (сохранено в sessions.json)')

  // Перетаскивание обратно в корень — на пустое место под деревом.
  await htmlDrag(win, '.row.sess', '.sessions .tree')
  const atRoot = (data) => data.tree.some((n) => n.type === 'session')
  if (!atRoot(await readJsonWhen(join(dataDir, 'sessions.json'), atRoot))) fail('перетаскивание в корень не сработало')
  await htmlDrag(win, '.row.sess', '.row.folder')
  if (!inFolder(await readJsonWhen(join(dataDir, 'sessions.json'), inFolder))) fail('повторное перетаскивание в папку не сработало')
  log('Перетаскивание обратно в корень и снова в папку')

  await win.locator('.row.sess', { hasText: 'Тестовый сервер' }).click({ button: 'right' })
  await win.locator('.ctx').waitFor()
  await shot(win, '06-context-menu')
  await win.keyboard.press('Escape')
  log('Контекстное меню сессии')

  // ---------- метка «Боевой» ----------
  await win.locator('.row.folder', { hasText: 'Продакшн' }).click({ button: 'right' })
  await win.locator('.ctx-item', { hasText: 'Изменить: название и метка' }).click()
  const folderModal = win.locator('.modal', { hasText: 'Папка «Продакшн»' })
  await folderModal.waitFor()
  await folderModal.getByRole('radio', { name: 'Боевой', exact: true }).click()
  await shot(win, 'm1-folder-mark')
  await folderModal.getByRole('button', { name: 'Сохранить' }).click()
  await folderModal.waitFor({ state: 'detached' })
  const prodFolder = (d) => d.tree?.find((n) => n.type === 'folder')?.mark === 'prod'
  if (!prodFolder(await readJsonWhen(join(dataDir, 'sessions.json'), prodFolder))) fail('метка папки не сохранилась в sessions.json')
  await win.locator('.tab.is-term[data-mark="prod"]').waitFor()
  await win.locator('.row.sess[data-mark="prod"]').waitFor()
  await win.locator('.term-view.active[data-mark="prod"] .term-frame').waitFor()
  await win.locator('.status .st-mark', { hasText: 'Боевой' }).waitFor()
  await shot(win, 'm2-prod-tab')
  log('Метка «Боевой» у папки: полоса на вкладке и в списке, рамка у терминала, значок в строке состояния')

  const setClipboard = (text) => app.evaluate(({ clipboard }, t) => clipboard.writeText(t), text)
  const clickTerminal = () => win.locator('.term-view.active .xterm').click({ position: { x: 200, y: 120 } })
  const pasteAsk = win.locator('.modal', { hasText: 'Вставить на боевой сервер?' })
  await setClipboard('echo single-line')
  await clickTerminal()
  await win.keyboard.press('Control+V')
  await win.waitForTimeout(300)
  if (await pasteAsk.count()) fail('одна строка без перевода строки — вопрос не нужен')
  await win.keyboard.press('Enter')
  await waitServerLine(server, 'echo single-line')
  await setClipboard('echo paste-one\necho paste-two\n')
  await clickTerminal()
  await win.keyboard.press('Control+V')
  await pasteAsk.waitFor()
  const previewText = await pasteAsk.locator('.confirm-preview').innerText()
  if (!previewText.includes('echo paste-one') || !previewText.includes('echo paste-two')) fail(`в вопросе не видно, что будет вставлено: ${previewText}`)
  if (!(await pasteAsk.innerText()).includes('Текст из 2 строк')) fail('в вопросе о вставке нет числа строк')
  await shot(win, 'm3-prod-paste')
  await pasteAsk.getByRole('button', { name: 'Отмена' }).click()
  await pasteAsk.waitFor({ state: 'detached' })
  await win.waitForTimeout(400)
  if (server.lines.includes('echo paste-one')) fail('после «Отмена» текст всё равно ушёл на боевой сервер')
  await clickTerminal()
  await win.keyboard.press('Control+V')
  await pasteAsk.getByRole('button', { name: 'Вставить', exact: true }).click()
  await waitServerLine(server, 'echo paste-one')
  await waitServerLine(server, 'echo paste-two')
  log('Боевой сервер: вставка нескольких строк — вопрос с текстом; «Отмена» ничего не отправляет; одна строка — без вопроса')

  const macroRuns = countLine('echo macro-one')
  await win.locator('.macros .chip', { hasText: 'Проверка сервера' }).click()
  const macroAsk = win.locator('.modal', { hasText: 'Выполнить макрос на боевом сервере?' })
  await macroAsk.waitFor()
  if (!(await macroAsk.locator('.confirm-preview').innerText()).includes('echo macro-two')) fail('в вопросе о макросе нет его команд')
  await shot(win, 'm4-prod-macro')
  await macroAsk.getByRole('button', { name: 'Выполнить', exact: true }).click()
  await until(() => countLine('echo macro-one') === macroRuns + 1, 'макрос после подтверждения не выполнился')
  await waitServerLine(server, 'echo macro-two')
  log('Боевой сервер: макрос выполняется только после подтверждения')

  // ---------- поиск по выводу и подсветка ошибок ----------
  await typeInTerminal(win, 'deploy failed: error 42, warning: disk')
  await waitServerLine(server, 'deploy failed: error 42, warning: disk')
  await until(async () => (await win.locator('.term-view.active .xterm-decoration').count()) >= 3, 'error, failed и warning в выводе не подсвечены')
  await win.keyboard.press('Control+Shift+F')
  const tsearch = win.locator('.term-view.active .tsearch')
  await tsearch.waitFor()
  await win.keyboard.type('error 42')
  const tsCount = tsearch.locator('.ts-count')
  await until(async () => /^\d+ из \d+$|^\d+\+$/.test((await tsCount.innerText()).trim()), async () => `поиск по выводу: «${await tsCount.innerText()}»`)
  await win.keyboard.press('Enter')
  await shot(win, 'n1-search')
  await win.keyboard.press('Escape')
  await tsearch.waitFor({ state: 'detached' })
  log('Поиск по выводу (Ctrl+Shift+F): «N из M», Enter — следующее; error, failed, warning подсвечены')

  // ---------- палитра Ctrl+P ----------
  await clickTerminal()
  await win.keyboard.press('Control+P')
  const pal = win.locator('.pl')
  await pal.waitFor()
  await pal.getByText('Недавние файлы', { exact: true }).waitFor()
  await pal.locator('.pl-item', { hasText: 'config.yml' }).waitFor()
  for (const gone of ['hello.sh', 'run.sh']) if (await pal.locator('.pl-item', { hasText: gone }).count()) fail(`в недавних остался переименованный/удалённый ${gone}`)
  await win.waitForTimeout(250)
  await shot(win, 'p1-palette')
  await win.keyboard.type('legacy')
  await pal.locator('.pl-item.sel', { hasText: 'legacy.txt' }).waitFor()
  await win.keyboard.press('Enter')
  await pal.waitFor({ state: 'detached' })
  await win.locator('.tab.is-file.active', { hasText: 'legacy.txt' }).waitFor()
  await editorLine('Пока').waitFor()
  const recent = (d) => Array.isArray(d.files) && d.files.some((f) => f.path.endsWith('/legacy.txt')) && d.files.some((f) => f.path.endsWith('/config.yml'))
  if (!recent(await readJsonWhen(join(dataDir, 'usage.json'), recent))) fail('недавние файлы не сохранены в usage.json')
  await win.keyboard.press('Control+Shift+W')
  await win.locator('.tab.is-file').waitFor({ state: 'detached' })
  await win.keyboard.press('Control+Shift+P')
  await pal.waitFor()
  await win.keyboard.type('>полноч')
  await pal.locator('.pl-item.sel', { hasText: 'Тема: Полночь' }).waitFor()
  await win.waitForTimeout(250)
  await shot(win, 'p2-palette-actions')
  await win.keyboard.press('Enter')
  const midnight = (d) => d.theme === 'midnight'
  if (!midnight(await readJsonWhen(join(dataDir, 'settings.json'), midnight))) fail('тема из палитры не применилась')
  await typeInTerminal(win, 'after palette')
  await waitServerLine(server, 'after palette')
  log('Палитра (Ctrl+P в терминале, Ctrl+Shift+P): недавние файлы открываются, «>» — действия и темы; на сервер ничего лишнего не ушло')

  // ---------- справка по горячим клавишам (F1) ----------
  await clickTerminal()
  await win.keyboard.press('F1')
  const help = win.locator('.modal', { hasText: 'Горячие клавиши' })
  await help.waitFor()
  for (const title of ['Основное', 'Вкладки', 'Терминал', 'Редактор файлов', 'Список сессий', 'Файлы на сервере', 'Палитра команд', 'Ваши макросы'])
    await help.getByRole('region', { name: title }).waitFor()
  const macroHelp = help.getByRole('region', { name: 'Ваши макросы' }).locator('.hk-row', { hasText: 'Проверка сервера' })
  if ((await macroHelp.locator('kbd').allInnerTexts()).join('+') !== 'Ctrl+Alt+1') fail('в справке нет сочетания макроса Ctrl+Alt+1')
  await win.waitForTimeout(250)
  await shot(win, 'p3-hotkeys')
  await win.keyboard.press('Escape')
  await help.waitFor({ state: 'detached' })
  await win.getByRole('button', { name: 'Горячие клавиши', exact: true }).click()
  await help.waitFor()
  await win.keyboard.press('Escape')
  await help.waitFor({ state: 'detached' })
  // В полноэкранной программе F1 — её собственная справка: окно не открывается, клавиша уходит на сервер.
  await typeInTerminal(win, 'altscreen on')
  await waitServerLine(server, 'altscreen on')
  await win.waitForTimeout(300)
  await win.keyboard.press('F1')
  await win.waitForTimeout(400)
  if (await help.count()) fail('в полноэкранной программе F1 открыл справку вместо программы')
  await win.keyboard.press('Enter')
  await waitServerLine(server, '\x1bOP')
  await typeInTerminal(win, 'altscreen off')
  await waitServerLine(server, 'altscreen off')
  log('Справка (F1 и кнопка в заголовке): все разделы и сочетания макросов; в полноэкранной программе F1 уходит ей')

  // ---------- терминалы рядом и ввод во все ----------
  const mainTab = win.locator('.tab.is-term').first()
  await win.keyboard.press('Control+Shift+D')
  const dupTab = win.locator('.tab.is-term', { hasText: 'Тестовый сервер (2)' })
  await dupTab.waitFor()
  await waitStatus(win, 'Подключено')
  await mainTab.click({ button: 'right' })
  await win.locator('.ctx-item', { hasText: 'Показать рядом с «Тестовый сервер (2)»' }).click()
  await win.locator('.split-bar', { hasText: 'Терминалы рядом · 2' }).waitFor()
  if ((await win.locator('.term-view.in-split').count()) !== 2) fail('рядом показано не два терминала')
  await win.waitForTimeout(400)
  await shot(win, 'q1-split')
  await win.locator('.split-bar button', { hasText: 'Ввод во все' }).click()
  const castAsk = win.locator('.modal', { hasText: 'Ввод во все терминалы?' })
  await castAsk.waitFor()
  await castAsk.getByRole('button', { name: 'Включить' }).click()
  await win.locator('.split-bar.casting').waitFor()
  await win.locator('.term-view.focused .xterm').click({ position: { x: 150, y: 100 } })
  await win.keyboard.type('to-all-panes', { delay: 8 })
  await win.keyboard.press('Enter')
  await until(() => countLine('to-all-panes') === 2, () => `ввод во все: сервер получил строку ${countLine('to-all-panes')} раз`)
  await win.waitForTimeout(300)
  await shot(win, 'q2-broadcast')
  await win.locator('.split-bar button', { hasText: 'Разъединить' }).click()
  await win.locator('.split-bar').waitFor({ state: 'detached' })
  log('Терминалы рядом: два терминала одной кнопкой; ввод во все (на боевом — с вопросом) доходит в обе сессии')

  // ---------- уведомление о долгой команде ----------
  await mainTab.click()
  await typeInTerminal(win, 'wait 10500')
  await dupTab.click()
  await mainTab.locator('.tab-badge').waitFor({ timeout: 25_000 })
  const doneWhere = await waitNotice(app, win, 'команда завершилась')
  await shot(win, 'r1-command-done')
  if (doneWhere === 'toast') await win.locator('.toast', { hasText: 'команда завершилась' }).locator('.toast-act').click()
  else await mainTab.click()
  await win.locator('.tab.is-term.active .tab-badge').waitFor({ state: 'detached' })
  if (!(await mainTab.getAttribute('class')).includes('active')) fail('«Перейти» не открыл вкладку с завершённой командой')
  log(`Долгая команда в фоновой вкладке: отметка на вкладке и ${doneWhere === 'toast' ? 'сообщение в окне' : 'уведомление Windows'}; переход снимает отметку`)
  await dupTab.click()
  await win.keyboard.press('Control+Shift+W')
  await dupTab.waitFor({ state: 'detached' })

  // ---------- туннель ----------
  const echoServer = createServer((sock) => sock.pipe(sock))
  await new Promise((r) => echoServer.listen(0, '127.0.0.1', r))
  const echoPort = echoServer.address().port
  const tunnelPort = await freePort()
  await win.locator('.status button[aria-label="Туннели"]').click()
  const tn = win.locator('.modal', { hasText: 'Туннели — «Тестовый сервер»' })
  await tn.waitFor()
  await tn.getByRole('button', { name: 'Добавить туннель' }).click()
  await tn.getByLabel('Порт на компьютере').fill(String(tunnelPort))
  await tn.getByLabel('Куда: адрес, видный с сервера').fill('127.0.0.1')
  await tn.getByLabel('Порт', { exact: true }).fill(String(echoPort))
  await tn.getByLabel('Подпись — необязательно').fill('База данных')
  await shot(win, 's1-tunnel-form')
  await tn.getByRole('button', { name: 'Сохранить туннель' }).click()
  const tnRow = tn.locator('.tn-row', { hasText: 'База данных' })
  await tnRow.waitFor()
  await tnRow.getByLabel('Включить туннель').check()
  await tnRow.locator('.tn-state.on').waitFor()
  const echoed = await roundTrip(tunnelPort, 'ping через туннель')
  if (echoed !== 'ping через туннель') fail(`через туннель пришло: ${echoed}`)
  await shot(win, 's2-tunnels')
  await tn.getByRole('button', { name: 'Готово' }).click()
  await win.locator('.status .st-btn.st-on').waitFor()
  const hasTunnel = (d) => d.tree?.[0]?.children?.[0]?.tunnels?.[0]?.listenPort === tunnelPort
  if (!hasTunnel(await readJsonWhen(join(dataDir, 'sessions.json'), hasTunnel))) fail('туннель не сохранён в сессии')
  await win.locator('.status .st-btn.st-on').click()
  await tnRow.getByLabel('Выключить туннель').uncheck()
  await tnRow.locator('.tn-state.off').waitFor()
  let closed = false
  await roundTrip(tunnelPort, 'x').catch(() => (closed = true))
  if (!closed) fail('выключенный туннель всё ещё принимает соединения')
  await tn.getByRole('button', { name: 'Готово' }).click()
  echoServer.close()
  log('Туннель: добавлен, включён одной кнопкой, соединение доходит до службы за сервером; сохранён в сессии; выключение закрывает порт')

  // ---------- прокси: создать на сервере, подключиться через него, удалить ----------
  if (!findPython()) {
    log('Прокси: пропущено — на компьютере нет Python 3 (тестовый сервер запускает настоящий прокси Termion)')
  } else {
    const behind = await startTestServer({ password: PASSWORD })
    try {
      await win.locator('.titlebar button[aria-label="Прокси"]').click()
      const pxModal = win.locator('.modal', { hasText: 'Для серверов, к которым не подключиться напрямую' })
      await pxModal.locator('.px-empty', { hasText: 'Прокси пока нет' }).waitFor()
      await win.waitForTimeout(300) // окно появляется с анимацией
      await shot(win, 'v1-proxies-empty')
      await pxModal.getByRole('button', { name: 'Создать на сервере…' }).click()
      const pc = win.locator('.modal', { hasText: 'Termion поставит свой прокси на сервер' })
      await pc.waitFor()
      const testId = JSON.parse(readFileSync(join(dataDir, 'sessions.json'), 'utf8')).tree[0].children[0].id
      await pc.getByLabel('Сервер, на котором будет работать прокси').selectOption(testId)
      const proxyPort = await freePort()
      await pc.getByLabel('Порт').fill(String(proxyPort))
      const proxyPassword = await pc.getByLabel('Пароль').inputValue()
      if (proxyPassword.length !== 20) fail('пароль прокси не сгенерирован')
      await shot(win, 'v2-proxy-create')
      await pc.getByRole('button', { name: 'Создать прокси' }).click()
      const ready = win.locator('.modal', { hasText: 'Прокси работает' })
      await ready.waitFor({ timeout: 30_000 })
      if (!(await ready.innerText()).includes(`socks5://termion:••••••@127.0.0.1:${proxyPort}`)) fail('в итоге нет ссылки SOCKS5 (со скрытым паролем)')
      if ((await ready.innerText()).includes(proxyPassword)) fail('пароль прокси виден без нажатия на «глаз»')
      if (!server.proxies.has(`termion-proxy-${proxyPort}`)) fail('на тестовом сервере не запущен прокси')
      await shot(win, 'v3-proxy-ready')

      // Копирование из окна: в буфере ссылка целиком, сообщение «скопировано» видно поверх окна.
      const readClipboard = () => app.evaluate(({ clipboard }) => clipboard.readText())
      const fullLink = `socks5://termion:${proxyPassword}@127.0.0.1:${proxyPort}`
      const onTop = (loc) =>
        loc.evaluate((el) => {
          const r = el.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return !!hit && (el === hit || el.contains(hit))
        })
      await setClipboard('')
      await ready.getByRole('button', { name: 'Копировать: SOCKS5' }).click()
      if ((await readClipboard()) !== fullLink) fail('в мастере скопирована не вся ссылка SOCKS5')
      const readyToast = win.locator('.toast', { hasText: 'Ссылка SOCKS5 с логином и паролем скопирована' })
      await readyToast.waitFor()
      if (!(await onTop(readyToast))) fail('сообщение «скопировано» спряталось под окном мастера')
      await ready.getByRole('button', { name: 'Готово' }).click()

      const pxCard = pxModal.locator('.px-card', { hasText: 'Тестовый сервер — прокси' })
      await pxCard.waitFor()
      await pxCard.getByTitle('Проверить с этого компьютера').click()
      await pxCard.locator('.px-status.ok').waitFor({ timeout: 15_000 })
      await shot(win, 'v4-proxies-list')

      // Меню «Копировать адрес» — поверх окна «Прокси», по нему можно щёлкнуть.
      await setClipboard('')
      await pxCard.getByTitle('Копировать адрес').click()
      const fullItem = win.locator('.ctx-item', { hasText: 'целиком' }).first()
      await fullItem.waitFor()
      if (!(await onTop(fullItem))) fail('меню копирования открылось под окном «Прокси»')
      await shot(win, 'v4b-proxy-copy-menu')
      await fullItem.click()
      await win.waitForFunction(() => !document.querySelector('.ctx'))
      for (let i = 0; i < 20 && (await readClipboard()) !== fullLink; i++) await win.waitForTimeout(100)
      if ((await readClipboard()) !== fullLink) fail('из меню скопирована не вся ссылка SOCKS5')
      const listToast = win.locator('.toast', { hasText: 'Ссылка SOCKS5 с логином и паролем скопирована' }).last()
      await listToast.waitFor()
      if (!(await onTop(listToast))) fail('сообщение «скопировано» спряталось под окном «Прокси»')
      if (!(await win.evaluate(() => !!document.activeElement?.closest('.modal')))) fail('после меню фокус не вернулся в окно «Прокси»')
      await pxModal.getByRole('button', { name: 'Готово' }).click()
      log('Прокси на сервере: мастер (сервер, случайный порт и пароль), установка, ссылка целиком; в списке — «работает» после проверки; меню копирования поверх окна')

      await win.keyboard.press('Control+Shift+N')
      await win.getByLabel('Название').fill('За прокси')
      await win.getByLabel('Адрес сервера').fill(`${TEST_USER}@127.0.0.1:${behind.port}`)
      await win.getByLabel('Название').click()
      await win.getByRole('radio', { name: 'Через прокси' }).click()
      if (!(await win.getByLabel('Прокси для подключения').inputValue())) fail('прокси не выбран сам, хотя он единственный')
      await shot(win, 'v5-session-route')
      await win.getByRole('button', { name: 'Сохранить и подключиться' }).click()
      await win.getByRole('button', { name: 'Доверять и подключиться' }).click()
      await win.getByPlaceholder('пароль', { exact: true }).fill(PASSWORD)
      await win.keyboard.press('Enter')
      await waitStatus(win, 'Подключено')
      await win.locator('.status', { hasText: 'через «Тестовый сервер — прокси»' }).waitFor()
      await win.locator('.row.sess', { hasText: 'За прокси' }).locator('.route-ic').waitFor()
      await win.keyboard.press('Control+Shift+F')
      const routeSearch = win.locator('.term-view.active .tsearch')
      await routeSearch.waitFor()
      await win.keyboard.type('Через прокси')
      await until(async () => /^1 из 1$/.test((await routeSearch.locator('.ts-count').innerText()).trim()), 'в терминале нет сообщения о подключении через прокси')
      await win.keyboard.press('Escape')
      await typeInTerminal(win, 'hello via proxy')
      await waitServerLine(behind, 'hello via proxy')
      await shot(win, 'v6-via-proxy')
      // Ctrl+Shift+N создаёт сессию в текущей папке — ищем по всему дереву.
      const findNode = (nodes, name) => {
        for (const n of nodes ?? []) {
          if (n.name === name) return n
          const inner = n.type === 'folder' ? findNode(n.children, name) : null
          if (inner) return inner
        }
        return null
      }
      const viaSaved = (d) => findNode(d.tree, 'За прокси')?.via?.type === 'proxy'
      if (!viaSaved(await readJsonWhen(join(dataDir, 'sessions.json'), viaSaved))) fail('маршрут сессии не сохранён')
      await win.keyboard.press('Control+Shift+W')
      log('Сессия «Через прокси»: подключение через созданный прокси, значок в списке, «через …» в строке состояния')

      // Смена логина и пароля на сервере: служба перезапущена с новыми, Termion помнит новый пароль сам.
      await win.locator('.titlebar button[aria-label="Прокси"]').click()
      await pxCard.getByTitle('Изменить').click()
      await win.getByRole('button', { name: 'Сменить логин и пароль…' }).click()
      const change = win.getByRole('group', { name: 'Смена логина и пароля прокси' })
      await change.getByLabel('Новый логин').fill('termion2')
      const newProxyPassword = await change.getByLabel('Новый пароль').inputValue()
      if (newProxyPassword.length !== 20 || newProxyPassword === proxyPassword) fail('новый пароль прокси не сгенерирован')
      await change.locator('.note', { hasText: 'Служба прокси на сервере перезапустится' }).waitFor()
      await shot(win, 'v6b-proxy-change')
      await change.getByRole('button', { name: 'Сменить на сервере' }).click()
      await win.locator('.toast', { hasText: 'Логин и пароль прокси сменены на сервере' }).waitFor({ timeout: 20_000 })
      await win.locator('.px-login', { hasText: 'termion2' }).waitFor()
      if (!(await win.evaluate(() => document.activeElement?.textContent?.includes('Сменить логин и пароль')))) fail('после смены фокус не вернулся на кнопку')
      await win.keyboard.press('Escape')
      await pxCard.getByTitle('Проверить с этого компьютера').click()
      await pxCard.locator('.px-status.ok').waitFor({ timeout: 15_000 })
      await setClipboard('')
      await pxCard.getByTitle('Копировать адрес').click()
      await win.locator('.ctx-item', { hasText: 'целиком' }).first().click()
      const newLink = `socks5://termion2:${newProxyPassword}@127.0.0.1:${proxyPort}`
      for (let i = 0; i < 20 && (await readClipboard()) !== newLink; i++) await win.waitForTimeout(100)
      if ((await readClipboard()) !== newLink) fail('после смены в ссылке старые логин или пароль')
      await pxModal.getByRole('button', { name: 'Готово' }).click()
      await win.locator('.row.sess', { hasText: 'За прокси' }).dblclick()
      await waitStatus(win, 'Подключено')
      await win.keyboard.press('Control+Shift+W')
      log('Смена логина и пароля прокси на сервере: служба перезапущена, проверка «работает», ссылка и подключение — с новыми')

      await win.locator('.titlebar button[aria-label="Прокси"]').click()
      await pxCard.getByTitle('Удалить…').click()
      await pxCard.locator('.px-remove', { hasText: 'станет подключаться напрямую' }).waitFor()
      await shot(win, 'v7-proxy-remove')
      await pxCard.getByRole('button', { name: 'Удалить с сервера' }).click()
      await pxCard.waitFor({ state: 'detached', timeout: 20_000 })
      await pxModal.locator('.px-empty').waitFor()
      if (server.proxies.size) fail('прокси остался на тестовом сервере')
      const viaGone = (d) => {
        const n = findNode(d.tree, 'За прокси')
        return !!n && !n.via
      }
      if (!viaGone(await readJsonWhen(join(dataDir, 'sessions.json'), viaGone))) fail('сессия всё ещё подключается через удалённый прокси')
      await pxModal.getByRole('button', { name: 'Готово' }).click()
      await win.locator('.row.sess', { hasText: 'За прокси' }).click({ button: 'right' })
      await win.locator('.ctx-item', { hasText: 'Удалить' }).click()
      await win.locator('.modal').getByRole('button', { name: 'Удалить' }).click()
      await win.locator('.row.sess', { hasText: 'За прокси' }).waitFor({ state: 'detached' })
      await win.locator('.tab.is-term', { hasText: 'Тестовый сервер' }).first().click()
      await waitStatus(win, 'Подключено')
      log('Удаление прокси с сервера: служба остановлена, сессия снова подключается напрямую')
    } finally {
      await behind.close()
    }
  }

  // ---------- не подключается: диагностика и запасной путь ----------
  {
    // «За стеной»: имя сервера не находится с этого компьютера, но видно с «Тестового сервера».
    const walled = await startTestServer({ password: PASSWORD })
    fakeDns['behind.invalid'] = '127.0.0.1'
    const findNode = (nodes, name) => {
      for (const n of nodes ?? []) {
        if (n.name === name) return n
        const inner = n.type === 'folder' ? findNode(n.children, name) : null
        if (inner) return inner
      }
      return null
    }
    try {
      await win.keyboard.press('Control+Shift+N')
      await win.getByLabel('Название').fill('За стеной')
      await win.getByLabel('Адрес сервера').fill(`${TEST_USER}@behind.invalid:${walled.port}`)
      await win.getByLabel('Название').click()
      await win.getByRole('button', { name: 'Сохранить и подключиться' }).click()
      const failbar = win.locator('.term-view.active .term-fail')
      await failbar.waitFor({ timeout: 20_000 })
      await shot(win, 'w1-connect-failed')
      await failbar.getByRole('button', { name: 'Диагностика' }).click()
      const dg = win.locator('.modal', { hasText: 'Диагностика подключения' })
      await dg.locator('.dg-path.is-fail', { hasText: 'Напрямую с этого компьютера' }).waitFor({ timeout: 20_000 })
      await dg.locator('.dg-path.is-ok', { hasText: 'Через сервер «Тестовый сервер»' }).waitFor({ timeout: 20_000 })
      await dg.locator('.dg-advice .note.warn').waitFor()
      if (!(await dg.locator('.dg-path.is-fail').innerText()).includes('Имя сервера')) fail('в диагностике нет шага «Имя сервера»')
      await win.waitForTimeout(250)
      await shot(win, 'w2-diagnose')
      await dg.getByRole('button', { name: 'Сделать запасным путём' }).click()
      await dg.locator('.note.ok', { hasText: 'запасной путь — через сервер «Тестовый сервер»' }).waitFor()
      const fbSaved = (d) => findNode(d.tree, 'За стеной')?.fallback?.type === 'jump' && !findNode(d.tree, 'За стеной')?.via
      if (!fbSaved(await readJsonWhen(join(dataDir, 'sessions.json'), fbSaved))) fail('запасной путь из диагностики не сохранён')
      await shot(win, 'w3-diagnose-applied')
      await dg.getByRole('button', { name: 'Подключиться' }).click()
      await win.getByRole('button', { name: 'Доверять и подключиться' }).click({ timeout: 30_000 })
      await win.getByPlaceholder('пароль', { exact: true }).fill(PASSWORD)
      await win.keyboard.press('Enter')
      await waitStatus(win, 'Подключено', 30_000)
      await win.locator('.status .st-fallback', { hasText: 'запасной путь: через «Тестовый сервер»' }).waitFor()
      if (await failbar.count()) fail('плашка «Не удалось подключиться» осталась после подключения')
      await typeInTerminal(win, 'hello via fallback')
      await waitServerLine(walled, 'hello via fallback')
      await shot(win, 'w4-fallback-connected')

      // Окно сессии: запасной путь виден и меняется там же.
      await win.locator('.row.sess', { hasText: 'За стеной' }).click({ button: 'right' })
      await win.locator('.ctx-item', { hasText: 'Изменить…' }).click()
      const sd = win.locator('.modal', { has: win.getByLabel('Запасной путь', { exact: true }) })
      if (!(await sd.getByRole('checkbox', { name: 'Если не получится — запасной путь' }).isChecked())) fail('в окне сессии не отмечен запасной путь')
      const fbText = await sd.getByLabel('Запасной путь', { exact: true }).evaluate((el) => el.selectedOptions[0]?.textContent ?? '')
      if (!fbText.includes('Тестовый сервер')) fail(`в окне сессии другой запасной путь: ${fbText}`)
      await shot(win, 'w5-session-fallback')
      await win.keyboard.press('Escape')
      await win.keyboard.press('Control+Shift+W')
      await win.locator('.row.sess', { hasText: 'За стеной' }).click({ button: 'right' })
      await win.locator('.ctx-item', { hasText: 'Удалить' }).click()
      await win.locator('.modal').getByRole('button', { name: 'Удалить' }).click()
      await win.locator('.row.sess', { hasText: 'За стеной' }).waitFor({ state: 'detached' })
      await win.locator('.tab.is-term', { hasText: 'Тестовый сервер' }).first().click()
      await waitStatus(win, 'Подключено')
      log('Не подключилось: плашка «Диагностика» → путь напрямую не работает, через открытый сервер — да; «Сделать запасным» → подключение запасным путём, значок в строке состояния')
    } finally {
      await walled.close()
      delete fakeDns['behind.invalid']
    }
  }

  // ---------- службы и Docker ----------
  {
    await win.locator('.tab.is-term', { hasText: 'Тестовый сервер' }).first().click({ button: 'right' })
    await win.locator('.ctx-item', { hasText: 'Службы и Docker' }).click()
    const svcTab = win.locator('.tab.is-svc', { hasText: 'Службы · Тестовый сервер' })
    await svcTab.waitFor()
    const svc = win.locator('.svc.active')
    const rows = svc.locator('.svc-row')
    await rows.first().waitFor({ timeout: 15_000 })
    if (!(await rows.first().innerText()).includes('demo-worker')) fail('служба с ошибкой не первая в списке')
    if ((await svc.locator('.svc-bad').first().innerText()).trim() !== '1') fail('нет отметки «1 с ошибкой»')
    if (await rows.filter({ hasText: 'ghost' }).count()) fail('в списке ссылка на несуществующую службу')
    await svc.getByRole('button', { name: 'С ошибкой', exact: true }).click()
    if ((await rows.count()) !== 1) fail('фильтр «С ошибкой» показывает не одну службу')
    await svc.getByRole('button', { name: 'Все', exact: true }).click()
    await svc.getByLabel('Поиск служб').fill('nginx')
    await until(async () => (await rows.count()) === 1, 'поиск «nginx» не оставил одну службу')
    await rows.first().click()
    const logText = svc.locator('.svc-log-text')
    await until(async () => (await logText.innerText()).includes('request 40 served'), 'журнал nginx не показан')
    await svc.getByRole('button', { name: 'Следить', exact: true }).click()
    await until(async () => (await logText.innerText()).includes('test follow line 2'), 'слежение не присылает новые строки', 10_000)
    await shot(win, 'x1-services-log')
    await svc.getByRole('button', { name: 'Слежу', exact: true }).click()
    await svc.getByRole('button', { name: 'Следить', exact: true }).waitFor()
    // Боевой сервер — перезапуск с вопросом.
    await rows.first().getByRole('button', { name: 'Перезапустить nginx' }).click()
    const ask = win.locator('.modal', { hasText: 'на боевом сервере' })
    await ask.waitFor()
    await ask.getByRole('button', { name: 'Перезапустить', exact: true }).click()
    await win.locator('.toast', { hasText: 'Служба «nginx.service» перезапущена' }).waitFor({ timeout: 15_000 })
    if (fakeServices.log.at(-1) !== 'systemctl restart nginx.service root') fail(`на сервере выполнено не то: ${fakeServices.log.at(-1)}`)
    // Служба не запускается — текст ошибки и кнопка «Показать журнал».
    await svc.getByLabel('Поиск служб').fill('')
    await rows.filter({ hasText: 'demo-worker' }).getByRole('button', { name: 'Запустить demo-worker' }).click()
    await svc.locator('.svc-failure', { hasText: 'failed because the control process exited' }).waitFor({ timeout: 15_000 })
    await shot(win, 'x2-services-failed')
    await svc.locator('.svc-failure').getByRole('button', { name: 'Скрыть', exact: true }).click()
    // Остановка SSH — отдельное предупреждение.
    await rows.filter({ hasText: 'ssh' }).getByRole('button', { name: 'Остановить ssh' }).click()
    const sshAsk = win.locator('.modal', { hasText: 'Это служба SSH' })
    await sshAsk.waitFor()
    await sshAsk.getByRole('button', { name: 'Отмена' }).click()
    if (fakeServices.log.some((l) => l.startsWith('systemctl stop ssh'))) fail('SSH остановлен без подтверждения')
    // Docker: контейнеры, остановка с вопросом.
    await svc.getByRole('tab', { name: /Docker/ }).click()
    await rows.filter({ hasText: 'web' }).waitFor()
    if (!(await rows.filter({ hasText: 'db' }).innerText()).includes('упал, код 1')) fail('у контейнера db не видно, что он упал')
    await shot(win, 'x3-services-docker')
    await rows.filter({ hasText: 'web' }).getByRole('button', { name: 'Остановить web' }).click()
    await win.locator('.modal', { hasText: 'Остановить контейнер «web»' }).getByRole('button', { name: 'Остановить', exact: true }).click()
    await rows.filter({ hasText: 'web' }).locator('.svc-state', { hasText: 'остановлен' }).waitFor({ timeout: 15_000 })
    await svcTab.click({ button: 'right' })
    await win.locator('.ctx-item', { hasText: 'Закрыть' }).first().click()
    await svcTab.waitFor({ state: 'detached' })
    await waitStatus(win, 'Подключено')
    log('Службы и Docker: вкладка из меню; упавшая служба сверху, фильтр и поиск; журнал и «Следить»; перезапуск на боевом — с вопросом; ошибка запуска с текстом; SSH и контейнер — с подтверждением')
  }

  // ---------- веб-панель сервера ----------
  {
    // «Открыть в браузере компьютера» не запускает настоящий браузер — только запоминает адрес.
    await app.evaluate(({ shell }) => {
      globalThis.e2eOpened = []
      shell.openExternal = async (url) => {
        globalThis.e2eOpened.push(url)
      }
    })
    const termTab = win.locator('.tab.is-term', { hasText: 'Тестовый сервер' }).first()
    await termTab.click({ button: 'right' })
    await win.locator('.ctx-item', { hasText: 'Веб-панель…' }).click()
    const dlg = win.locator('.modal', { hasText: 'Веб-панель — «Тестовый сервер»' })
    await dlg.waitFor()
    const found = dlg.locator(`[data-found="${webPort}"]`)
    await found.waitFor({ timeout: 20_000 })
    const foundText = await found.innerText()
    if (!foundText.includes('Demo dashboard') || !foundText.includes('только на сервере') || !foundText.includes('demo-panel')) fail(`найдено: ${foundText}`)
    if (await dlg.locator(`[data-found="${webClosed}"]`).count()) fail('закрытый порт показан как страница')
    if (await dlg.locator('[data-found="22"]').count()) fail('порт SSH показан как страница')
    await win.waitForTimeout(300)
    await shot(win, 'o1-web-found')
    await found.getByRole('button', { name: 'Открыть', exact: true }).click()
    await dlg.waitFor({ state: 'detached' })
    const webTab = win.locator('.tab.is-web')
    const wv = win.locator('.wv.active')
    // Заголовок на вкладке сначала — из поиска; ждём саму страницу.
    await until(() => pageHits().length > 0, () => `страницу не запросил браузер Termion; запросы: ${JSON.stringify(webHits)}`, 20_000)
    await wv.locator('.wv-cover').waitFor({ state: 'detached', timeout: 10_000 })
    await until(async () => (await webTab.first().innerText()).includes('Demo dashboard'), 'заголовок страницы не появился на вкладке')
    const firstHit = pageHits()[0]
    if (firstHit.host !== `127.0.0.1:${webPort}`) fail(`Host страницы: ${firstHit.host}`)
    if (/Electron|Termion/i.test(firstHit.ua)) fail(`в подписи браузера название программы: ${firstHit.ua}`)
    log('Веб-панель: окно из меню вкладки сам нашёл страницу сервера («только на сервере», программа), SSH и закрытый порт не показаны; страница открылась вкладкой с её заголовком')

    // Имя, которое знает только сервер: страница могла прийти только через него.
    const addr = wv.getByLabel('Адрес страницы на сервере')
    await addr.click()
    await addr.fill(`demo-panel.internal:${webPort}/about`)
    await addr.press('Enter')
    await until(async () => (await webTab.first().innerText()).includes('About demo'), 'страница по имени из сети сервера не открылась', 15_000)
    if (!webHits.some((h) => h.host === `demo-panel.internal:${webPort}` && h.url === '/about')) fail('запрос по имени сервера не дошёл со своим Host')
    await shot(win, 'o2-web-page')
    await wv.getByRole('button', { name: 'Назад', exact: true }).click()
    await until(async () => (await webTab.first().innerText()).includes('Demo dashboard'), '«Назад» не вернул прошлую страницу')
    log('Веб-панель: адрес из сети сервера (имя знает только сервер) открылся через него с правильным Host; «Назад» работает')

    // Ссылка «в новом окне» — новая вкладка Termion.
    const tabsBefore = await webTab.count()
    await win.evaluate(() => document.querySelector('.wv.active .wv-page').executeJavaScript("document.getElementById('blank').click()", true))
    const reportTab = webTab.filter({ hasText: 'Demo report' })
    await reportTab.waitFor({ timeout: 15_000 })
    if ((await webTab.count()) !== tabsBefore + 1) fail('ссылка «в новом окне» открыла не одну вкладку')
    await reportTab.click({ button: 'right' })
    await win.locator('.ctx-item', { hasText: 'Закрыть' }).first().click()
    await reportTab.waitFor({ state: 'detached' })
    const dashTab = webTab.filter({ hasText: 'Demo dashboard' })
    await dashTab.click()
    await wv.locator('.wv-page').waitFor()

    // Меню страницы — поверх неё; поиск по странице.
    const box = await wv.locator('.wv-page').boundingBox()
    await win.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' })
    const findItem = win.locator('.ctx-item', { hasText: 'Найти на странице' })
    await findItem.waitFor({ timeout: 8000 })
    const menuBox = await win.locator('.ctx').boundingBox()
    if (Math.abs(menuBox.x - (box.x + box.width / 2)) > 12 || Math.abs(menuBox.y - (box.y + box.height / 2)) > 12)
      fail(`меню страницы не там, где щёлкнули: ${Math.round(menuBox.x)},${Math.round(menuBox.y)}`)
    await shot(win, 'o3-web-menu')
    await findItem.click()
    const findInput = wv.getByLabel('Найти на странице')
    await findInput.fill('workers')
    await until(async () => (await wv.locator('.ts-count').innerText()).includes('1 из 1'), 'поиск по странице не нашёл текст')
    await shot(win, 'o4-web-find')
    await findInput.press('Escape')
    await findInput.waitFor({ state: 'detached' })

    // F5 на самой странице — обновить; cookie страница помнит. Клавиша приходит в страницу так же,
    // как от клавиатуры (Playwright посылает её окну, а не странице внутри).
    const before = pageHits().length
    await win.mouse.click(box.x + box.width / 2, box.y + box.height - 30)
    await app.evaluate(({ webContents }, url) => {
      const guest = webContents.getAllWebContents().find((w) => w.getType() === 'webview' && w.getURL() === url)
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'F5' })
      guest.sendInputEvent({ type: 'keyUp', keyCode: 'F5' })
    }, `http://127.0.0.1:${webPort}/`)
    await until(() => pageHits().length > before, 'F5 на странице не обновил её')
    if (!pageHits().at(-1).cookie.includes('demo=1')) fail('страница не помнит cookie')
    log('Веб-панель: ссылка «в новом окне» — вкладкой Termion; меню страницы поверх неё; поиск по странице; F5 на странице обновляет, cookie хранятся')

    // Сохранить в сессии.
    await wv.getByRole('button', { name: 'Сохранить в сессии' }).click()
    const saveDlg = win.locator('.modal', { hasText: 'Сохранить веб-панель' })
    await saveDlg.waitFor()
    if ((await saveDlg.getByLabel('Название').inputValue()) !== 'Demo dashboard') fail('название не взято из заголовка страницы')
    await saveDlg.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await saveDlg.waitFor({ state: 'detached' })
    await wv.getByRole('button', { name: 'Сохранённая панель' }).waitFor()
    const hasLink = (d) => JSON.stringify(d).includes(`"url":"http://127.0.0.1:${webPort}/"`)
    if (!hasLink(await readJsonWhen(join(dataDir, 'sessions.json'), hasLink))) fail('веб-панель не сохранена в сессии')

    // Открыть в браузере компьютера: временный порт на 127.0.0.1 ведёт к странице через сервер.
    await wv.getByRole('button', { name: 'Открыть в браузере' }).click()
    await until(async () => (await app.evaluate(() => globalThis.e2eOpened.length)) > 0, 'адрес для браузера не открыт')
    const opened = (await app.evaluate(() => globalThis.e2eOpened))[0]
    if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(opened)) fail(`адрес для браузера: ${opened}`)
    const viaLocal = await fetch(opened).then((r) => r.text())
    if (!viaLocal.includes('Demo dashboard')) fail('временный адрес не ведёт к странице')
    log('Веб-панель: сохранена в сессии звёздочкой (название — из заголовка); «Открыть в браузере» даёт рабочий адрес 127.0.0.1')

    // «Забыть входы» — окно поверх страницы; после него страница приходит без cookie.
    await wv.getByRole('button', { name: 'Ещё', exact: true }).click()
    await win.locator('.ctx-item', { hasText: 'Забыть входы' }).click()
    const forget = win.locator('.modal', { hasText: 'Забыть входы?' })
    await forget.waitFor()
    await win.waitForTimeout(300)
    await shot(win, 'o5-web-modal')
    const beforeForget = pageHits().length
    await forget.getByRole('button', { name: 'Забыть', exact: true }).click()
    await win.locator('.toast', { hasText: 'Входы на страницах этого сервера забыты' }).waitFor()
    await until(() => pageHits().length > beforeForget, 'после «Забыть входы» страница не обновилась')
    if (pageHits().at(-1).cookie) fail(`после «Забыть входы» остались cookie: ${pageHits().at(-1).cookie}`)

    // Порт, на котором никто не слушает: понятная причина вместо пустой страницы.
    await addr.click()
    await addr.fill(String(webClosed))
    await addr.press('Enter')
    const cover = wv.locator('.wv-cover')
    await cover.waitFor({ timeout: 15_000 })
    await until(async () => (await cover.innerText()).includes(`соединиться с 127.0.0.1:${webClosed}`), async () => `нет причины: ${await cover.innerText().catch(() => '')}`, 10_000)
    if ((await addr.inputValue()) !== `http://127.0.0.1:${webClosed}/`) fail(`в строке адреса не тот адрес: ${await addr.inputValue()}`)
    await shot(win, 'o6-web-failed')
    log('Веб-панель: «Забыть входы» — с вопросом поверх страницы, cookie стёрты; закрытый порт — понятная причина и кнопки')

    // Сохранённая панель — в меню сессии.
    await win.locator('.row.sess', { hasText: 'Тестовый сервер' }).click({ button: 'right' })
    await win.locator('.ctx-item', { hasText: 'Открыть «Demo dashboard»' }).click()
    await until(async () => (await win.locator('.wv.active .wv-cover').count()) === 0 && (await win.locator('.tab.is-web.active').innerText()).includes('Demo dashboard'), 'сохранённая панель не открылась из меню сессии', 15_000)
    while ((await webTab.count()) > 0) {
      await webTab.first().click({ button: 'right' })
      await win.locator('.ctx-item', { hasText: 'Закрыть' }).first().click()
      await win.waitForTimeout(150)
    }
    await waitStatus(win, 'Подключено')
    log('Веб-панель: сохранённая страница открывается из меню сессии; вкладки закрываются')
  }

  // ---------- перенос на другой компьютер: выгрузка в файл и загрузка из него ----------
  {
    const FILE_PASSWORD = 'e2e-файл-пароль'
    const transferPath = join(localDir, 'perenos.termion')
    // Окна выбора файла Windows подменяются: тест сам говорит, куда сохранить и что открыть.
    await app.evaluate(({ dialog }, p) => {
      globalThis.e2eDialogs = { save: dialog.showSaveDialog, open: dialog.showOpenDialog }
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: p })
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
    }, transferPath)
    try {
      await win.keyboard.press('Control+,')
      await win.getByRole('button', { name: 'Выгрузить в файл…' }).click()
      const ex = win.locator('.modal', { hasText: 'Выгрузить в файл' })
      await ex.waitFor()
      if (!(await ex.getByRole('checkbox', { name: /Сохранённые пароли/ }).isChecked())) fail('пароли по умолчанию не выбраны для выгрузки')
      await ex.getByRole('button', { name: 'Выбрать сессии…' }).click()
      await ex.locator('.pick-item', { hasText: 'Тестовый сервер' }).waitFor()
      await ex.getByLabel('Пароль файла').fill('short')
      await ex.getByRole('button', { name: 'Выгрузить…' }).click()
      await ex.locator('.fld .err', { hasText: 'Не короче 8 знаков' }).waitFor()
      await ex.getByLabel('Пароль файла').fill(FILE_PASSWORD)
      await ex.getByLabel('Ещё раз').fill(FILE_PASSWORD)
      await shot(win, 'y1-export')
      await ex.getByRole('button', { name: 'Выгрузить…' }).click()
      const done = win.locator('.modal', { hasText: 'Файл готов' })
      await done.waitFor({ timeout: 15_000 })
      await win.waitForTimeout(300) // окно появляется с анимацией
      await shot(win, 'y2-export-done')
      const fileText = readFileSync(transferPath, 'utf8')
      for (const secret of [PASSWORD, FILE_PASSWORD, 'Тестовый сервер', '127.0.0.1', TEST_USER]) {
        if (fileText.includes(secret)) fail(`в файле выгрузки открытым текстом: ${secret}`)
      }
      if (!JSON.parse(fileText).encrypted) fail('файл выгрузки не зашифрован')
      await done.getByRole('button', { name: 'Готово' }).click()
      log('Выгрузка в файл: пароль файла не короче 8 знаков; в файле ни паролей, ни адресов — всё зашифровано')

      // Загрузка: сначала неверный пароль, затем верный; копии — в отдельную папку.
      await win.keyboard.press('Control+,')
      await win.getByRole('button', { name: 'Загрузить из файла…' }).click()
      const im = win.locator('.modal', { hasText: 'Загрузить из файла' })
      await im.getByLabel('Пароль файла').fill('wrong-password')
      await im.getByRole('button', { name: 'Открыть' }).click()
      await im.locator('.fld .err', { hasText: 'Пароль не подходит' }).waitFor({ timeout: 10_000 })
      await im.getByLabel('Пароль файла').fill(FILE_PASSWORD)
      await im.getByRole('button', { name: 'Открыть' }).click()
      await im.locator('.tr-list li', { hasText: 'Тестовый сервер' }).waitFor({ timeout: 10_000 })
      if (!(await im.locator('.tr-list li', { hasText: 'Тестовый сервер' }).innerText()).includes('уже есть')) fail('повтор не отмечен «уже есть»')
      await im.getByRole('checkbox', { name: /Не добавлять те, что уже есть/ }).uncheck()
      if (!(await im.getByRole('checkbox', { name: 'Положить в отдельную папку' }).isChecked())) fail('для непустого списка не предложена отдельная папка')
      if (await im.getByRole('checkbox', { name: /Настройки и внешний вид/ }).isChecked()) fail('настройки выбраны для загрузки в непустую программу')
      // Макросы не берём: их копии мешали бы следующим шагам (те ищут макросы по имени).
      await im.getByRole('checkbox', { name: /^Макросы/ }).uncheck()
      await im.getByLabel('Название папки').fill('Перенос e2e')
      await shot(win, 'y3-import-preview')
      await im.getByRole('button', { name: 'Загрузить', exact: true }).click()
      const imported = win.locator('.modal', { hasText: 'Загружено' })
      await imported.waitFor({ timeout: 15_000 })
      await win.waitForTimeout(300) // окно появляется с анимацией
      await shot(win, 'y4-import-done')
      await imported.getByRole('button', { name: 'Готово' }).click()

      // Копия в новой папке подключается без единого вопроса: пароль и ключ сервера перенесены.
      const isImported = (d) => d.tree.some((n) => n.type === 'folder' && n.name === 'Перенос e2e')
      const saved = await readJsonWhen(join(dataDir, 'sessions.json'), isImported)
      const folder = saved.tree.find((n) => n.type === 'folder' && n.name === 'Перенос e2e')
      if (!folder) fail('папка «Перенос e2e» не сохранена')
      const copies = []
      const collect = (nodes) => nodes.forEach((n) => (n.type === 'folder' ? collect(n.children) : copies.push(n)))
      collect(folder.children)
      const copy = copies.find((n) => n.name === 'Тестовый сервер')
      if (!copy) fail('в папке «Перенос e2e» нет копии «Тестового сервера»')
      await win.locator(`.row.sess[data-id="${copy.id}"]`).dblclick()
      await waitStatus(win, 'Подключено', 20_000)
      if (await win.locator('.overlay').count()) fail('копия из файла спросила пароль или ключ сервера')
      await typeInTerminal(win, 'hello from imported copy')
      await waitServerLine(server, 'hello from imported copy')
      await win.keyboard.press('Control+Shift+W')

      await win.locator('.row.folder', { hasText: 'Перенос e2e' }).click({ button: 'right' })
      await win.locator('.ctx-item', { hasText: 'Удалить' }).click()
      await win.locator('.modal').getByRole('button', { name: 'Удалить' }).click()
      await win.locator('.row.folder', { hasText: 'Перенос e2e' }).waitFor({ state: 'detached' })
      const cleaned = (d) => !isImported(d)
      if (!cleaned(await readJsonWhen(join(dataDir, 'sessions.json'), cleaned))) fail('папка «Перенос e2e» не удалилась')
      await win.locator('.tab.is-term', { hasText: 'Тестовый сервер' }).first().click()
      await waitStatus(win, 'Подключено')
      log('Загрузка из файла: неверный пароль не открывает; повторы отмечены; копии — в папку; копия подключается без вопросов (пароль и ключ перенесены)')
    } finally {
      await app.evaluate(({ dialog }) => {
        dialog.showSaveDialog = globalThis.e2eDialogs.save
        dialog.showOpenDialog = globalThis.e2eDialogs.open
      })
    }
  }

  // ---------- файл из Проводника — в терминал ----------
  await typeInTerminal(win, 'cd app')
  await waitServerLine(server, 'cd app')
  await files.locator('.crumb.last', { hasText: 'app' }).waitFor()
  const dropFile = join(localDir, 'dropped.txt')
  writeFileSync(dropFile, 'брошено в терминал\n')
  const cdp = await win.context().newCDPSession(win)
  const termBox = await win.locator('.term-view.active').boundingBox()
  const at = { x: Math.round(termBox.x + termBox.width / 2), y: Math.round(termBox.y + termBox.height / 2) }
  const dragData = { items: [], files: [dropFile], dragOperationsMask: 1 }
  await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...at, data: dragData })
  await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...at, data: dragData })
  const dropHint = win.locator('.term-drop', { hasText: 'Отпустите, чтобы загрузить на сервер' })
  await dropHint.waitFor()
  if (!(await dropHint.innerText()).includes(`${TEST_HOME}/app`)) fail(`подсказка не называет текущую папку: ${await dropHint.innerText()}`)
  await shot(win, 't1-drop')
  await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...at, data: dragData })
  await waitFile(server.real(`${TEST_HOME}/app/dropped.txt`), 'брошено в терминал\n')
  await dropHint.waitFor({ state: 'detached' })
  await row(`${TEST_HOME}/app/dropped.txt`).waitFor()
  await cdp.detach()
  log('Файл из Проводника брошен в терминал — загружен в текущую папку терминала и виден в дереве')

  // ---------- темы, акцент, цвета терминала, полупрозрачное окно ----------
  const settingsModal = win.locator('.modal', { hasText: 'Настройки' })
  const cssVar = (name) => win.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name)
  const savedSettings = (check) => readJsonWhen(join(dataDir, 'settings.json'), check)
  for (const [label, id] of [
    ['Мох', 'moss'],
    ['Сумерки', 'dusk'],
    ['Янтарь', 'amber'],
    ['Контраст', 'contrast'],
    ['Песок', 'sand'],
    ['Иней', 'frost']
  ]) {
    await win.keyboard.press('Control+Comma')
    await settingsModal.waitFor()
    await settingsModal.locator('.cards.themes .card', { hasText: label }).click()
    await settingsModal.locator('.cards.themes .card.on', { hasText: label }).waitFor()
    await win.getByRole('button', { name: 'Готово' }).click()
    await settingsModal.waitFor({ state: 'detached' })
    if ((await savedSettings((d) => d.theme === id)).theme !== id) fail(`тема «${label}» не сохранилась`)
    await win.mouse.move(5, 5)
    await shot(win, `u-theme-${id}`)
  }
  log('Новые темы: Полночь, Мох, Сумерки, Янтарь, Контраст, Песок, Иней — переключаются на лету и сохраняются')

  await win.keyboard.press('Control+Comma')
  await settingsModal.waitFor()
  await settingsModal.locator('.cards.themes .card', { hasText: 'Как в Windows' }).click()
  await settingsModal.locator('.theme-pair').waitFor()
  const systemDark = await win.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)
  await settingsModal.getByRole('radio', { name: 'Розовый' }).click()
  await until(async () => (await cssVar('--accent')) === '#e0569b', async () => `акцент не применился: ${await cssVar('--accent')}`)
  const schemeSelect = settingsModal.locator('.setting-line', { hasText: 'Цвета терминала' }).locator('select')
  await schemeSelect.selectOption('amber')
  const colors = (d) => d.theme === 'system' && d.accent === '#e0569b' && d.terminal?.scheme === 'amber'
  if (!colors(await savedSettings(colors))) fail('«Как в Windows», акцент или цвета терминала не сохранились')
  await shot(win, '07-settings')
  const glassSwitch = settingsModal.locator('label.switch', { hasText: 'Полупрозрачное окно' }).locator('input')
  const glassTested = await glassSwitch.isEnabled()
  if (glassTested) {
    await glassSwitch.check()
    await until(() => win.evaluate(() => document.documentElement.classList.contains('glass')), 'полупрозрачное окно не включилось')
    if (!(await savedSettings((d) => d.glass === true)).glass) fail('полупрозрачное окно не сохранилось')
    await glassSwitch.uncheck()
    await until(async () => !(await win.evaluate(() => document.documentElement.classList.contains('glass'))), 'полупрозрачное окно не выключилось')
  }
  await win.getByRole('button', { name: 'Готово' }).click()
  await win.mouse.move(5, 5)
  await shot(win, 'u-system-accent')
  log(
    `«Как в Windows» (сейчас ${systemDark ? 'тёмная' : 'светлая'}), свой акцент, цвета терминала отдельно от окна; ` +
      (glassTested ? 'полупрозрачное окно включается и выключается' : 'полупрозрачное окно недоступно в этой Windows')
  )

  await win.keyboard.press('Control+Comma')
  await settingsModal.waitFor()
  await settingsModal.getByRole('radio', { name: 'Как у темы' }).click()
  await schemeSelect.selectOption('theme')
  await win.locator('.card', { hasText: 'Классика' }).first().click()
  await win.locator('.card', { hasText: 'Кнопки сверху' }).click()
  await win.getByRole('button', { name: 'Готово' }).click()
  await shot(win, '08-classic')
  await win.keyboard.press('Control+Comma')
  await win.locator('.card', { hasText: 'Светлая' }).first().click()
  await win.locator('.card', { hasText: 'Файлы справа' }).click()
  await win.getByRole('button', { name: 'Готово' }).click()
  await shot(win, '09-light')
  log('Темы и раскладки переключаются на лету')

  // ---------- закрытие и повторный запуск ----------
  await win.keyboard.press('Control+Shift+W')
  await win.locator('.db').waitFor()
  await app.close()
  const settings = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'))
  if (settings.theme !== 'light' || settings.layout !== 'ide') fail(`настройки не сохранились: ${settings.theme}/${settings.layout}`)
  if (!existsSync(join(dataDir, 'window-state.json'))) fail('не сохранено положение окна')
  log('Закрытие: настройки и положение окна сохранены')

  // ---------- обзор серверов ----------
  seedDashboard()
  const acceptedBefore = server.accepted + server2.accepted
  ;({ app, win } = await launch())
  const card = (name) => win.locator('.db-card', { has: win.locator('.db-card-title b', { hasText: name }) })
  const cardNames = () => win.locator('.db-card .db-card-title b').allInnerTexts()
  const cardMenu = async (name, item) => {
    await card(name).locator('button[title="Действия"]').click()
    await win.locator('.ctx-item', { hasText: item }).click()
  }
  const addServer = async (name) => {
    await win.locator('.db-tools button', { hasText: 'Добавить сервер' }).click()
    await win.locator('.ctx-item', { hasText: name }).click()
    await card(name).waitFor()
  }
  await win.locator('.tab.is-home.active').waitFor()
  await win.locator('.db-welcome').waitFor()
  const chips = (await win.locator('.db-chip').allInnerTexts()).map((t) => t.trim())
  if (chips[0] !== 'web-01' || !chips.includes('db-main')) fail(`подсказки «что добавить» не по частоте: ${chips.join(', ')}`)
  await win.waitForTimeout(2500)
  if (server.accepted + server2.accepted !== acceptedBefore) fail('Termion подключился к серверам, которых нет на обзоре')
  await shot(win, 'k0-dashboard-welcome')
  log('Обзор по умолчанию пуст: только подсказки, ни одного фонового подключения')

  await win.locator('.db-chip', { hasText: 'web-01' }).click()
  await card('web-01').waitFor()
  for (const name of ['db-main', 'backup', 'Тестовый сервер', 'old-vps']) await addServer(name)
  if ((await cardNames()).join() !== 'web-01,db-main,backup,Тестовый сервер,old-vps') fail(`порядок карточек: ${await cardNames()}`)
  for (const name of ['web-01', 'db-main', 'Тестовый сервер']) await card(name).locator('.db-dot.ok').waitFor({ timeout: 20_000 })
  await card('backup').locator('.db-note.warn', { hasText: 'Пароль не сохранён' }).waitFor({ timeout: 15_000 })
  await card('old-vps').locator('.db-note.err').waitFor({ timeout: 20_000 })
  await win.locator('.db-alert', { hasText: 'db-main: диск / занят на 93 %' }).waitFor()
  const diskNotice = await waitNotice(app, win, '«db-main»: диск заполнен на 93 %')
  if (diskNotice === 'toast') {
    await shot(win, 'k1-disk-notice')
    await win.locator('.toast', { hasText: 'диск заполнен' }).click()
    await win.locator('.toast', { hasText: 'диск заполнен' }).waitFor({ state: 'detached' })
  }
  if (!(await card('db-main').innerText()).includes('Debian GNU/Linux 12')) fail('в карточке нет системы сервера')
  if (!(await card('old-vps').locator('.tc-none').count())) fail('у недоступного сервера за последний час не написано «нет данных»')
  await win.mouse.move(5, 5)
  await win.waitForTimeout(400)
  await shot(win, 'k1-dashboard')
  log(`Добавленные серверы: графики; «на связи», «нужен вход», «недоступен», диск 93 % (${diskNotice === 'toast' ? 'сообщение в окне' : 'уведомление Windows'})`)

  await card('web-01').locator('.tc').first().hover({ position: { x: 70, y: 22 } })
  await card('web-01').locator('.tc-tip', { hasText: '%' }).waitFor()
  await shot(win, 'k2-dashboard-hover')
  log('Подсказка на графике: значение и время под указателем')

  await addServer('staging')
  await card('staging').locator('.db-dot.ok').waitFor({ timeout: 20_000 })
  await cardMenu('staging', 'Переместить левее')
  await until(async () => (await cardNames()).join() === 'web-01,db-main,backup,Тестовый сервер,staging,old-vps', async () => `после перемещения: ${await cardNames()}`)
  await win.locator('.db-tools .seg button', { hasText: '24 ч' }).click()
  const order = [DEMO.web.id, DEMO.db.id, DEMO.backup.id]
  const saved = (d) => d.dashboard?.range === '24h' && d.dashboard?.servers?.length === 6 && order.every((id, i) => d.dashboard.servers[i] === id)
  if (!saved(await readJsonWhen(join(dataDir, 'settings.json'), saved))) fail('список серверов обзора или период графиков не сохранились')
  if ((await card('old-vps').locator('.tc-line').count()) < 3) fail('за сутки у недоступного сервера не нарисована история')
  await win.mouse.move(5, 5)
  await shot(win, 'k3-dashboard-24h')
  await cardMenu('staging', 'Убрать с обзора')
  await card('staging').waitFor({ state: 'detached' })
  log('Добавление из меню, перемещение и удаление карточки, период «24 ч» (сохранено в settings.json)')

  await card('old-vps').getByRole('button', { name: 'Повторить' }).click()
  await card('old-vps').locator('.db-note.err').waitFor({ timeout: 20_000 })
  log('«Повторить» у недоступного сервера: новая попытка без ожидания')

  await card('Тестовый сервер').getByRole('button', { name: 'Подключить' }).click()
  await waitStatus(win, 'Подключено')
  await win.locator('.tab.is-home').click()
  await card('Тестовый сервер').getByRole('button', { name: 'Вкладка' }).waitFor()
  await win.locator('.tab.is-term', { hasText: 'Тестовый сервер' }).click()
  await waitStatus(win, 'Подключено')
  await typeInTerminal(win, 'second launch')
  await waitServerLine(server, 'second launch')
  await shot(win, '10-relaunch')
  log('Повторный запуск: сессия на месте, подключение без вопросов')

  // Две SSH-вкладки одного сервера: при переключении в панели файлов ровно одна строка пути.
  await win.keyboard.press('Control+Shift+D')
  await win.locator('.tab.is-term', { hasText: 'Тестовый сервер (2)' }).waitFor()
  await waitStatus(win, 'Подключено')
  await win.locator('.files .pathbar').waitFor()
  await win.locator('.tab.is-term', { hasText: 'Тестовый сервер' }).first().click()
  await win.locator('.files .pathbar').waitFor()
  if ((await win.locator('.files .pathbar').count()) !== 1) fail('после переключения SSH-вкладок в панели файлов несколько строк пути')
  log('Две SSH-вкладки: при переключении панель файлов показывает одну строку пути')

  // ---------- макрос для нескольких мест из разных папок ----------
  await win.locator('.macros .chip-add').click()
  const placesModal = win.locator('.modal', { hasText: 'Новый макрос' })
  await placesModal.waitFor()
  await placesModal.getByLabel('Название').fill('Логи nginx')
  await placesModal.locator('textarea').fill('tail -n 50 /var/log/nginx/error.log')
  await placesModal.getByRole('radio', { name: 'Только в выбранных местах' }).click()
  const spRow = (name) => placesModal.locator('.sp-row', { hasText: name })
  const spSearch = placesModal.getByLabel('Найти папку или сессию')
  await spRow('Продакшн').locator('input').check()
  if (!(await spRow('Тестовый сервер').locator('input').isDisabled())) fail('сессия в отмеченной папке должна быть отмечена через папку')
  await spSearch.fill('web')
  if ((await placesModal.locator('.sp-row').count()) !== 1) fail('поиск в списке мест не отфильтровал сессии')
  await spRow('web-01').locator('input').check()
  await spSearch.fill('')
  await spRow('db-main').locator('input').check()
  await placesModal.locator('.sp-foot', { hasText: '3 сессии' }).waitFor()
  await placesModal.locator('.sp-chip', { hasText: 'web-01' }).waitFor()
  await shot(win, 'j3-macro-places')
  await placesModal.getByRole('button', { name: 'Сохранить' }).click()
  await placesModal.waitFor({ state: 'detached' })
  const prodFolderId = JSON.parse(readFileSync(join(dataDir, 'sessions.json'), 'utf8')).tree.find((n) => n.type === 'folder').id
  const placesSaved = (d) => {
    const m = d.macros?.find((x) => x.name === 'Логи nginx')
    return (
      m?.scope?.type === 'some' &&
      m.scope.folders.join() === prodFolderId &&
      [...m.scope.sessions].sort().join() === [DEMO.web.id, DEMO.db.id].sort().join() &&
      m.scope.local === false
    )
  }
  if (!placesSaved(await readJsonWhen(join(dataDir, 'macros.json'), placesSaved))) fail('места макроса сохранены неверно')
  await win.locator('.macros .chip', { hasText: 'Логи nginx' }).filter({ hasText: 'Продакшн +2' }).waitFor()
  await shot(win, 'j4-macro-chip')
  log('Макрос для нескольких мест: папка и две сессии из разных мест, поиск, «3 сессии»; кнопка видна в сессии из папки')

  // ---------- терминал компьютера ----------
  await win.locator('.tab-add').click()
  await win.locator('.ctx-item', { hasText: 'Командная строка' }).click()
  await win.locator('.tab.is-local.active', { hasText: 'Командная строка' }).waitFor()
  await waitStatus(win, 'Работает')
  const marker = join(localDir, 'local-marker.txt')
  await typeInTerminal(win, `cd /d "${localDir}" & echo termion-local>local-marker.txt`)
  await until(() => readText(marker)?.trim() === 'termion-local', 'команда в терминале компьютера не выполнилась', 15_000)
  if (!(await win.locator('.files', { hasText: 'терминал компьютера' }).count())) fail('панель файлов не поясняет, что это терминал компьютера')
  if (await win.locator('.files .pathbar').count()) fail('у терминала компьютера осталась строка пути от SSH-вкладки')
  await shot(win, 'i1-local')
  await typeInTerminal(win, 'exit')
  await waitStatus(win, 'Завершён')
  await win.keyboard.press('Enter')
  await waitStatus(win, 'Работает')
  await win.waitForTimeout(1200)
  await shot(win, 'i2-local-restart')
  await win.keyboard.press('Control+Shift+W')
  await win.locator('.tab.is-local').waitFor({ state: 'detached' })
  log('Терминал компьютера: меню «+», командная строка выполняет команды, выход и перезапуск по Enter')

  // Обратно в графит, чтобы финальный скриншот был в основной теме.
  await win.keyboard.press('Control+Comma')
  await win.locator('.card', { hasText: 'Графит' }).first().click()
  await win.locator('.card', { hasText: 'Слева стопкой' }).click()
  await win.getByRole('button', { name: 'Готово' }).click()
  await shot(win, '11-graphite')
  await win.keyboard.press('Control+Shift+W')
  await win.keyboard.press('Control+Shift+W')
  await win.locator('.tab.is-term').first().waitFor({ state: 'detached' })
  await win.locator('.db').waitFor()
  await card('web-01').locator('.db-dot.ok').waitFor({ timeout: 20_000 })
  await card('Тестовый сервер').locator('.db-dot.ok').waitFor({ timeout: 20_000 })
  await win.mouse.move(5, 5)
  await shot(win, 'k4-dashboard-graphite')
  await win.keyboard.press('Control+Comma')
  await win.locator('.card', { hasText: 'Классика' }).first().click()
  await win.getByRole('button', { name: 'Готово' }).click()
  await shot(win, 'k5-dashboard-classic')
  log('Все вкладки закрыты — снова обзор (темы «Графит» и «Классика»)')

  // Сервер с обзора перестал отвечать — уведомление.
  await server2.close()
  await card('db-main').locator('.db-note.err').waitFor({ timeout: 30_000 })
  const offlineNotice = await waitNotice(app, win, '«db-main» не отвечает', 30_000)
  await win.mouse.move(5, 5)
  await shot(win, 'k6-offline')
  log(`Сервер с обзора перестал отвечать — ${offlineNotice === 'toast' ? 'сообщение в окне' : 'уведомление Windows'}`)
  await app.close()
  console.log('\nE2E: все проверки пройдены ✔')
} catch (err) {
  console.error('\nE2E: ОШИБКА —', err.message)
  process.exitCode = 1
  if (current && !current.win.isClosed()) await shot(current.win, 'zz-failure').catch(() => undefined)
} finally {
  // После ошибки окно может ждать ответа («закрыть с открытыми подключениями?») — не ждём его вечно.
  if (current) {
    const { proc } = current
    await Promise.race([current.app.close().catch(() => undefined), new Promise((r) => setTimeout(r, 5000))])
    if (proc.exitCode === null && proc.pid) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
  }
  await server.close()
  await server2.close()
  webPage.closeAllConnections()
  webPage.close()
  for (const dir of [dataDir, sftpRoot, localDir, keyDir]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      console.warn(`Не удалось убрать временную папку (программа ещё держит файлы): ${dir}`)
    }
  }
}
