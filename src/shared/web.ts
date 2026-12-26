// Адреса веб-панелей: как их пишет человек и как их хранит Termion.
//
// Адрес всегда «с точки зрения сервера»: 127.0.0.1 и localhost — это сам сервер, 10.0.0.5 —
// машина в его сети. Страница открывается так, будто браузер запущен на сервере.

/** Длина адреса веб-панели. */
export const WEB_URL_MAX = 2048

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/

/**
 * Проверенный адрес страницы: только http и https, с именем сервера, без логина и пароля
 * в адресе (их спрашивает сама страница). null — адрес не годится.
 */
export function normalizeWebUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const text = v.trim()
  if (!text || text.length > WEB_URL_MAX || CONTROL.test(text)) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!url.hostname || url.username || url.password) return null
  const href = url.href
  return href.length > WEB_URL_MAX ? null : href
}

/**
 * Адрес, как его ввёл человек: «3000», «:3000», «127.0.0.1:3000», «localhost:8080/admin»,
 * «[::1]:9000», «https://127.0.0.1:9443». Без схемы — http, без адреса — сам сервер.
 */
export function parseWebAddress(input: string): string | null {
  let text = input.trim()
  if (!text) return null
  if (/^:?\d{1,5}(\/.*)?$/.test(text)) text = `127.0.0.1${text.startsWith(':') ? '' : ':'}${text}`
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    // «localhost:3000» без схемы URL понял бы как схему «localhost:» — добавляем http://.
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)) return null
    text = `http://${text}`
  }
  const url = normalizeWebUrl(text)
  if (!url) return null
  const port = new URL(url).port
  if (port && (Number(port) < 1 || Number(port) > 65535)) return null
  return url
}

/** Имя и порт адреса (порт по умолчанию — 80 или 443). */
export function webTarget(url: string): { host: string; port: number; https: boolean } | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const https = u.protocol === 'https:'
  const host = u.hostname.startsWith('[') ? u.hostname.slice(1, -1) : u.hostname
  return { host, port: u.port ? Number(u.port) : https ? 443 : 80, https }
}

/** Короткая подпись: «127.0.0.1:3000/admin» (http не пишем, https — пишем). */
export function webLabel(url: string): string {
  try {
    const u = new URL(url)
    const rest = `${u.host}${u.pathname === '/' ? '' : u.pathname}${u.search}`
    return u.protocol === 'https:' ? `https://${rest}` : rest
  } catch {
    return url
  }
}

/** Тот же адрес, только другая схема (http ↔ https) — когда страница ждёт другую. */
export function swapScheme(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    const port = u.port
    u.protocol = u.protocol === 'http:' ? 'https:' : 'http:'
    // Порт оставляем как был: 127.0.0.1:9443 по http — это всё ещё порт 9443.
    if (port) u.port = port
    return u.href
  } catch {
    return null
  }
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/**
 * Адрес внутри сервера или его сети: сам сервер, частные сети, имена без точки и служебные
 * зоны (.local, .internal, .lan, .home.arpa). Для них сертификат HTTPS не проверяем: у таких
 * страниц он почти всегда самодельный, а до сервера соединение и так зашифровано SSH.
 */
export function isInnerHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!h) return false
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  const v4 = IPV4.exec(h)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
  }
  if (h.includes(':')) {
    if (h === '::1') return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h)
    if (mapped) return isInnerHost(mapped[1])
    return /^f[cd]/.test(h) || /^fe[89ab]/.test(h)
  }
  if (!h.includes('.')) return true
  return /\.(local|internal|lan|home\.arpa|intranet|corp)$/.test(h)
}
