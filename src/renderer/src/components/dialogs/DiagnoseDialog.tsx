// Диагностика подключения: почему Termion не подключается к серверу и каким путём получится.
// Проверка идёт по шагам для каждого пути (как настроено, запасной, через открытые серверы и те,
// что выбрал пользователь). На сам сервер Termion не входит — попытки входа не тратятся.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { findSession, newId, walk } from '@shared/tree'
import type { DiagAdvice, DiagPath, DiagReport, DiagState, ProxyItem, SessionFallback, SessionNode, TreeNode } from '@shared/types'
import { sameRoute } from '@shared/validate'
import { api, errorText } from '../../api'
import { activateTab, closeDialog, openSession, persistTree, reconnect, toast } from '../../store/actions'
import { getState, isTerminal, useApp } from '../../store/app'
import { setFallback, setRoutes, swapRoutes } from '../../store/proxies'
import { Icon, type IconName } from '../Icon'
import { Modal } from './Modal'

const STEP_ICON: Record<DiagState, IconName | null> = { wait: null, active: 'refresh', ok: 'check', warn: 'warn', fail: 'x', skip: 'minus' }
const PATH_ICON: Record<DiagPath['state'], IconName | null> = { wait: null, running: 'refresh', ok: 'check', flaky: 'warn', fail: 'x' }
const ROLE: Record<DiagPath['role'], string> = { primary: 'как настроено', fallback: 'запасной путь', extra: 'для сравнения' }
const ADVICE: Record<DiagAdvice['tone'], { cls: string; icon: IconName }> = {
  ok: { cls: 'ok', icon: 'check' },
  warn: { cls: 'warn', icon: 'warn' },
  err: { cls: 'danger', icon: 'warn' }
}

/** «напрямую», «через прокси «X»», «через сервер «X»». */
function routeText(route: SessionFallback, tree: readonly TreeNode[], proxies: readonly ProxyItem[]): string {
  if (route.type === 'direct') return 'напрямую'
  if (route.type === 'proxy') return `через прокси «${proxies.find((p) => p.id === route.proxyId)?.name ?? 'удалённый'}»`
  return `через сервер «${findSession(tree, route.sessionId)?.name ?? 'удалённый'}»`
}

/** Серверы, через которые можно проверить ещё: не сам этот и не те, что идут через него. */
function hopOptions(tree: readonly TreeNode[], session: SessionNode, used: ReadonlySet<string>): { id: string; label: string }[] {
  const out: { id: string; label: string }[] = []
  const stack: string[] = []
  walk(tree, (node, depth) => {
    stack.length = depth
    if (node.type === 'folder') {
      stack[depth] = node.name
      return
    }
    if (node.id === session.id || used.has(node.id)) return
    const through = [node.via, node.fallback].some((r) => r?.type === 'jump' && r.sessionId === session.id)
    if (through) return
    out.push({ id: node.id, label: [...stack.filter(Boolean), node.name].join(' / ') })
  })
  return out
}

function PathCard({ path }: { path: DiagPath }) {
  const icon = PATH_ICON[path.state]
  return (
    <section className={`dg-path is-${path.state}`} aria-label={path.title}>
      <header className="dg-head">
        <span className="dg-ic">{icon ? <Icon name={icon} size={12} className={path.state === 'running' ? 'spin' : undefined} /> : <i />}</span>
        <b className="dg-title" title={path.title}>
          {path.title}
        </b>
        <span className={`dg-role role-${path.role}`}>{ROLE[path.role]}</span>
      </header>
      <ol className="dg-steps">
        {path.steps.map((s) => {
          const ic = STEP_ICON[s.state]
          return (
            <li key={s.id} className={`dg-step is-${s.state}`}>
              <span className="dg-step-ic">{ic ? <Icon name={ic} size={12} className={s.state === 'active' ? 'spin' : undefined} /> : <i />}</span>
              <span className="dg-step-label">{s.label}</span>
              <span className="dg-step-text">{s.state === 'skip' ? 'не проверялось' : s.text}</span>
            </li>
          )
        })}
      </ol>
      {path.summary && <p className="dg-summary">{path.summary}</p>}
    </section>
  )
}

export function DiagnoseDialog({ sessionId }: { sessionId: string }) {
  const tree = useApp((s) => s.tree)
  const proxies = useApp((s) => s.proxies)
  const session = findSession(tree, sessionId)
  const [report, setReport] = useState<DiagReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [via, setVia] = useState<string[]>([])
  const [pick, setPick] = useState('')
  const [applied, setApplied] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const jobRef = useRef<string | null>(null)
  const connectRef = useRef<HTMLButtonElement>(null)
  // Путь сохранён — следующий шаг «Подключиться» (кнопка, на которой был фокус, исчезла).
  useEffect(() => {
    if (applied) connectRef.current?.focus()
  }, [applied])

  useEffect(() => {
    const off = api.diag.onProgress((r) => {
      if (r.jobId === jobRef.current) setReport(r)
    })
    return () => {
      off()
      // Закрыли окно — проверка больше не нужна (и вход на промежуточный сервер тоже).
      if (jobRef.current) api.diag.cancel(jobRef.current)
      jobRef.current = null
    }
  }, [])

  const run = useCallback(
    async (extra: string[]) => {
      if (jobRef.current) api.diag.cancel(jobRef.current)
      const jobId = newId()
      jobRef.current = jobId
      setReport(null)
      setError(null)
      try {
        await persistTree() // главный процесс берёт сессию из сохранённой копии
        const r = await api.diag.run({ jobId, sessionId, ...(extra.length ? { via: extra } : {}) })
        if (jobRef.current === jobId) setReport(r)
      } catch (err) {
        if (jobRef.current === jobId) setError(errorText(err))
      }
    },
    [sessionId]
  )

  useEffect(() => {
    void run([])
  }, [run])

  const used = useMemo(() => new Set((report?.paths ?? []).flatMap((p) => (p.route.type === 'jump' ? [p.route.sessionId] : []))), [report])
  const hops = useMemo(() => (session ? hopOptions(tree, session, used) : []), [tree, session, used])

  if (!session) {
    return (
      <Modal title="Диагностика подключения" icon="plug" onCancel={closeDialog} footer={<button className="btn primary" onClick={closeDialog}>Закрыть</button>}>
        <p className="mtext">Эта сессия удалена из списка — проверять нечего.</p>
      </Modal>
    )
  }

  const done = !!report?.done
  const running = !done && !error
  const advice = report?.advice ?? null
  const primary = report?.paths.find((p) => p.role === 'primary')

  const stop = () => {
    if (jobRef.current) api.diag.cancel(jobRef.current)
  }

  const again = () => {
    setApplied(null)
    void run(via)
  }

  const addHop = () => {
    if (!pick) return
    const next = [...via.filter((id) => id !== pick), pick]
    setVia(next)
    setPick('')
    setApplied(null)
    void run(next)
  }

  const apply = async (how: 'primary' | 'fallback' | 'swap', route: SessionFallback) => {
    setSaving(true)
    try {
      if (how === 'swap') await swapRoutes(session.id)
      else if (how === 'primary') await setRoutes([session.id], route.type === 'direct' ? null : route)
      else await setFallback(session.id, route)
      const now = findSession(getState().tree, session.id)
      const main = routeText(now?.via ?? { type: 'direct' }, getState().tree, getState().proxies)
      const spare = now?.fallback ? `, запасной путь — ${routeText(now.fallback, getState().tree, getState().proxies)}` : ''
      setApplied(`Сохранено: «${session.name}» подключается ${main}${spare}.`)
    } catch (err) {
      toast(errorText(err), 'error', 6000)
    } finally {
      setSaving(false)
    }
  }

  /** Подключиться заново: вкладка с этой сессией, которая не подключилась, — иначе новая. */
  const connect = () => {
    const { tabs, activeTabId } = getState()
    const idle = tabs.filter((t) => isTerminal(t) && !t.local && t.sessionId === session.id && (t.state === 'failed' || t.state === 'closed'))
    const tab = idle.find((t) => t.id === activeTabId) ?? idle[0]
    closeDialog()
    if (tab) {
      activateTab(tab.id)
      reconnect(tab.id)
    } else openSession(session.id)
  }

  let actions: { label: string; how: 'primary' | 'fallback' | 'swap'; main: boolean; title?: string }[] = []
  const suggest = advice?.suggest ?? null
  if (suggest && !applied) {
    const fb = session.fallback
    const isFallback = !!fb && (fb.type === 'direct' ? suggest.route.type === 'direct' : sameRoute(suggest.route, fb))
    const isPrimary = sameRoute(suggest.route, session.via)
    const text = routeText(suggest.route, tree, proxies)
    if (isFallback) actions = [{ label: 'Сделать основным путём', how: 'swap', main: true, title: 'Прежний путь станет запасным' }]
    else if (!isPrimary) {
      const flaky = primary?.state === 'flaky'
      actions = [
        { label: `Подключаться ${text}`, how: 'primary', main: !flaky, title: 'Сделать этот путь основным для сессии' },
        { label: 'Сделать запасным путём', how: 'fallback', main: flaky, title: 'Если основной путь не сработает, Termion подключится так' }
      ]
    }
  }

  return (
    <Modal
      title="Диагностика подключения"
      subtitle={`«${session.name}» · ${report?.target ?? `${session.host}:${session.port}`}`}
      icon="plug"
      tone={done && advice ? (advice.tone === 'ok' ? 'success' : 'warning') : 'default'}
      width={640}
      onCancel={closeDialog}
      footer={
        running ? (
          <>
            <button className="btn" onClick={closeDialog}>
              Закрыть
            </button>
            <button className="btn primary" data-autofocus onClick={stop}>
              Остановить
            </button>
          </>
        ) : (
          <>
            <button className="btn" onClick={closeDialog}>
              Закрыть
            </button>
            <button className={`btn${applied ? '' : ' primary'}`} data-autofocus={applied ? undefined : true} onClick={again}>
              <Icon name="refresh" />
              Проверить ещё раз
            </button>
            {applied && (
              <button ref={connectRef} className="btn primary" onClick={connect}>
                <Icon name="plug" />
                Подключиться
              </button>
            )}
          </>
        )
      }
    >
      <div className="dg">
        <p className="dg-intro">
          <Icon name="shield" size={13} />
          <span>Termion проверяет, отвечает ли сервер, но не входит на него — попытки входа не тратятся. На промежуточные серверы вход обычный.</span>
        </p>

        {error && (
          <p className="note danger">
            <Icon name="warn" />
            <span>{error}</span>
          </p>
        )}

        {!report && !error && (
          <div className="dg-wait">
            <Icon name="refresh" size={14} className="spin" />
            Готовлю проверку…
          </div>
        )}

        {report && (
          <div className="dg-paths" aria-live="polite">
            {report.paths.map((p) => (
              <PathCard key={p.id} path={p} />
            ))}
          </div>
        )}

        {done && advice && (
          <div className="dg-advice">
            <p className={`note ${ADVICE[advice.tone].cls}`} role="status">
              <Icon name={ADVICE[advice.tone].icon} />
              <span>{advice.text}</span>
            </p>
            {actions.length > 0 && suggest && (
              <div className="dg-actions">
                {actions.map((a) => (
                  <button key={a.how} className={`btn sm${a.main ? ' primary' : ''}`} title={a.title} disabled={saving} onClick={() => void apply(a.how, suggest.route)}>
                    {a.how === 'fallback' ? <Icon name="tunnelBack" /> : <Icon name="check" />}
                    {a.label}
                  </button>
                ))}
              </div>
            )}
            {applied && (
              <p className="note ok">
                <Icon name="check" />
                <span>{applied} Открытые вкладки перейдут на новый путь при переподключении.</span>
              </p>
            )}
          </div>
        )}

        {done && hops.length > 0 && (
          <div className="dg-more">
            <label className="fld">
              <span>Проверить ещё и через другой сервер</span>
              <div className="dg-more-row">
                <select aria-label="Сервер для проверки" value={pick} onChange={(e) => setPick(e.target.value)}>
                  <option value="">Выберите сервер…</option>
                  {hops.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.label}
                    </option>
                  ))}
                </select>
                <button className="btn" disabled={!pick} onClick={addHop}>
                  Проверить
                </button>
              </div>
              <span className="hint-text">Termion войдёт на выбранный сервер как обычно и проверит, виден ли с него этот.</span>
            </label>
          </div>
        )}
      </div>
    </Modal>
  )
}
