// Окно макроса: название, команды, где показывать, горячая клавиша.

import { useMemo, useState, type FormEvent, type KeyboardEvent } from 'react'
import { hotkeyOf, hotkeyProblem } from '@shared/hotkeys'
import { locate, walk } from '@shared/tree'
import type { MacroScope, TreeNode } from '@shared/types'
import { MACRO_DELAYS, normalizeName } from '@shared/validate'
import { errorText } from '../../api'
import { plural } from '../../format'
import { closeDialog, toast } from '../../store/actions'
import { useApp } from '../../store/app'
import { askDeleteMacro, saveMacro } from '../../store/macros'
import { Icon } from '../Icon'
import { Modal } from './Modal'

/** Выбор мест: компьютер, папки, сессии. Пустой выбор при сохранении означает «везде». */
interface Picked {
  local: boolean
  folders: string[]
  sessions: string[]
}

const fromScope = (s: MacroScope): Picked => (s.type === 'all' ? { local: false, folders: [], sessions: [] } : { local: s.local, folders: [...s.folders], sessions: [...s.sessions] })

/** Папка выше по дереву, которая уже выбрана (тогда узел входит в выбор через неё). */
function coveredBy(tree: readonly TreeNode[], id: string, folders: readonly string[]): string | null {
  const found = locate(tree, id)
  const hit = found?.ancestors.find((a) => folders.includes(a.id))
  return hit ? hit.name : null
}

/** Убрать то, что и так входит в выбранные папки, и то, чего уже нет в дереве. */
function prune(tree: readonly TreeNode[], p: Picked): Picked {
  const exists = (id: string, type: TreeNode['type']) => locate(tree, id)?.node.type === type
  const folders = p.folders.filter((id) => exists(id, 'folder'))
  return {
    local: p.local,
    folders: folders.filter((id) => !coveredBy(tree, id, folders)),
    sessions: p.sessions.filter((id) => exists(id, 'session') && !coveredBy(tree, id, folders))
  }
}

function ScopePicker({ value, onChange }: { value: Picked; onChange: (p: Picked) => void }) {
  const tree = useApp((s) => s.tree)
  const hasShells = useApp((s) => s.shells.length > 0)
  const [query, setQuery] = useState('')

  const rows = useMemo(() => {
    const out: { node: TreeNode; depth: number }[] = []
    walk(tree, (node, depth) => out.push({ node, depth }))
    return out
  }, [tree])

  // Поиск: подходящие узлы и папки над ними, чтобы было видно, где они лежат.
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return rows
    const keep = new Set<string>()
    for (const { node } of rows) {
      const hay = node.type === 'session' ? `${node.name} ${node.host} ${node.username}` : node.name
      if (!hay.toLowerCase().includes(q)) continue
      keep.add(node.id)
      for (const a of locate(tree, node.id)?.ancestors ?? []) keep.add(a.id)
    }
    return rows.filter((r) => keep.has(r.node.id))
  }, [rows, query, tree])

  const toggle = (node: TreeNode, on: boolean) => {
    const key = node.type === 'folder' ? 'folders' : 'sessions'
    const list = value[key].filter((id) => id !== node.id)
    onChange({ ...value, [key]: on ? [...list, node.id] : list })
  }

  // Сколько сессий получится: выбранные сами по себе и всё внутри выбранных папок.
  const covered = rows.filter(({ node }) => node.type === 'session' && (value.sessions.includes(node.id) || coveredBy(tree, node.id, value.folders))).length
  const chips = prune(tree, value)
  const nothing = !chips.local && !chips.folders.length && !chips.sessions.length

  return (
    <div className="scope-pick">
      {rows.length > 6 && (
        <div className="sp-search">
          <Icon name="search" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Найти папку или сессию" aria-label="Найти папку или сессию" />
        </div>
      )}
      <div className="sp-list" role="group" aria-label="Где показывать макрос">
        {hasShells && !query && (
          <label className="sp-row">
            <input type="checkbox" checked={value.local} onChange={(e) => onChange({ ...value, local: e.target.checked })} />
            <Icon name="term" className="sp-ic" />
            <span className="sp-name">Терминалы компьютера</span>
          </label>
        )}
        {shown.map(({ node, depth }) => {
          const via = coveredBy(tree, node.id, value.folders)
          const own = node.type === 'folder' ? value.folders.includes(node.id) : value.sessions.includes(node.id)
          return (
            <label
              key={node.id}
              className={`sp-row${via ? ' via' : ''}`}
              style={{ paddingLeft: 8 + depth * 18 }}
              title={via ? `Уже входит: выбрана папка «${via}»` : undefined}
            >
              <input type="checkbox" checked={own || !!via} disabled={!!via} onChange={(e) => toggle(node, e.target.checked)} />
              <Icon name={node.type === 'folder' ? 'folder' : 'server'} className={`sp-ic${node.type === 'folder' ? ' is-folder' : ''}`} />
              <span className="sp-name">{node.name}</span>
              {node.type === 'folder' && <span className="sp-sub">вся папка</span>}
              {node.type === 'session' && <span className="sp-sub mono">{node.host}</span>}
            </label>
          )
        })}
        {!shown.length && <div className="sp-empty">{query ? 'Ничего не найдено' : 'Сессий пока нет'}</div>}
      </div>
      <div className="sp-foot">
        {nothing ? (
          <span className="sp-hint">Отметьте папки или сессии — можно несколько, из разных мест</span>
        ) : (
          <>
            <div className="sp-chips">
              {chips.local && (
                <span className="sp-chip">
                  <Icon name="term" />
                  Компьютер
                  <button type="button" title="Убрать" onClick={() => onChange({ ...value, local: false })}>
                    <Icon name="x" size={11} />
                  </button>
                </span>
              )}
              {[...chips.folders.map((id) => ['folders', id] as const), ...chips.sessions.map((id) => ['sessions', id] as const)].map(([key, id]) => {
                const node = locate(tree, id)?.node
                if (!node) return null
                return (
                  <span key={id} className="sp-chip">
                    <Icon name={key === 'folders' ? 'folder' : 'server'} />
                    {node.name}
                    <button type="button" title="Убрать" onClick={() => onChange({ ...value, [key]: value[key].filter((x) => x !== id) })}>
                      <Icon name="x" size={11} />
                    </button>
                  </span>
                )
              })}
            </div>
            <span className="sp-hint">
              {covered ? `${covered} ${plural(covered, 'сессия', 'сессии', 'сессий')}` : 'Ни одной сессии'}
              {chips.local ? ' и терминалы компьютера' : ''}
            </span>
          </>
        )}
      </div>
    </div>
  )
}

const delayLabel = (ms: number) => (ms ? `${String(ms / 1000).replace('.', ',')} с` : 'без пауз')

/** Поле горячей клавиши: нажмите сочетание — оно запишется. Backspace — очистить. */
function HotkeyInput({ value, onChange, error }: { value: string; onChange: (v: string) => void; error: string | null }) {
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Tab' || e.key === 'Escape') return
    e.preventDefault()
    if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey) {
      onChange('')
      return
    }
    const hk = hotkeyOf(e)
    if (hk) onChange(hk)
  }
  return (
    <div className="pw">
      <input
        className={`mono hotkey${error ? ' bad' : ''}`}
        value={value}
        readOnly
        placeholder="нажмите сочетание, например Ctrl+Alt+1"
        onKeyDown={onKeyDown}
        aria-label="Горячая клавиша"
      />
      {value && (
        <button type="button" className="icon-btn" style={{ width: 32, height: 32 }} title="Убрать горячую клавишу" onClick={() => onChange('')}>
          <Icon name="x" />
        </button>
      )}
    </div>
  )
}

export function MacroDialog({ editId, scope: scopeHint }: { editId: string | null; scope?: MacroScope }) {
  const macros = useApp((s) => s.macros)
  const tree = useApp((s) => s.tree)
  const existing = editId ? macros.find((m) => m.id === editId) : undefined

  const [name, setName] = useState(existing?.name ?? '')
  const [commands, setCommands] = useState(existing?.commands ?? '')
  const [enter, setEnter] = useState(existing?.enter ?? true)
  const [delay, setDelay] = useState(existing?.delay ?? 0)
  const initial = existing?.scope ?? scopeHint ?? { type: 'all' }
  const [everywhere, setEverywhere] = useState(initial.type === 'all')
  const [picked, setPicked] = useState<Picked>(fromScope(initial))
  const [hotkey, setHotkey] = useState(existing?.hotkey ?? '')
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)

  const nameError = !normalizeName(name) ? 'Введите название' : null
  const commandsError = !commands.trim() ? 'Добавьте хотя бы одну команду' : null
  const taken = hotkey ? macros.find((m) => m.id !== editId && m.hotkey === hotkey) : undefined
  const hotkeyError = hotkey ? (hotkeyProblem(hotkey) ?? (taken ? `Это сочетание уже у макроса «${taken.name}»` : null)) : null
  const lines = commands.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim()).length

  const scopeToSave = (): MacroScope => {
    if (everywhere) return { type: 'all' }
    const p = prune(tree, picked)
    return p.local || p.folders.length || p.sessions.length ? { type: 'some', ...p } : { type: 'all' }
  }

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    setTouched(true)
    if (nameError || commandsError || hotkeyError) return
    setBusy(true)
    try {
      await saveMacro({
        id: editId,
        name: normalizeName(name) as string,
        commands: commands.replace(/\r\n?/g, '\n'),
        enter,
        delay,
        scope: scopeToSave(),
        hotkey
      })
      closeDialog()
      toast(editId ? 'Макрос сохранён' : 'Макрос создан', 'success')
    } catch (err) {
      toast(errorText(err), 'error', 6000)
      setBusy(false)
    }
  }

  return (
    <Modal
      title={existing ? `Макрос «${existing.name}»` : 'Новый макрос'}
      icon="bolt"
      width={560}
      onCancel={closeDialog}
      footer={
        <>
          {existing && (
            <button className="btn danger-text left" onClick={() => askDeleteMacro(existing.id)}>
              Удалить
            </button>
          )}
          <button className="btn" onClick={closeDialog}>
            Отмена
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void submit()}>
            Сохранить
          </button>
        </>
      }
    >
      <form className="form" onSubmit={(e) => void submit(e)}>
        <label className={`fld${touched && nameError ? ' invalid' : ''}`}>
          <span className="fld-label">Название</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="например, Обновить проект" data-autofocus />
          {touched && nameError && <span className="err">{nameError}</span>}
        </label>
        <label className={`fld${touched && commandsError ? ' invalid' : ''}`}>
          <span className="fld-label">Команды — по одной на строку</span>
          <textarea
            className="mono"
            rows={6}
            spellCheck={false}
            value={commands}
            onChange={(e) => setCommands(e.target.value)}
            placeholder={'cd /var/www/app\ngit pull --ff-only\ndocker compose up -d --build'}
          />
          {touched && commandsError && <span className="err">{commandsError}</span>}
        </label>
        <label className="check">
          <input type="checkbox" checked={enter} onChange={(e) => setEnter(e.target.checked)} />
          Нажать Enter после последней строки
          {!enter && <span className="check-hint">— последняя команда только напечатается: проверите и запустите сами</span>}
        </label>
        <div className="fld">
          <span className="fld-label">Где показывать</span>
          <div className="seg scope-seg" role="radiogroup" aria-label="Где показывать">
            <button type="button" role="radio" aria-checked={everywhere} className={everywhere ? 'on' : ''} onClick={() => setEverywhere(true)}>
              <Icon name="grid" />
              Везде
            </button>
            <button type="button" role="radio" aria-checked={!everywhere} className={everywhere ? '' : 'on'} onClick={() => setEverywhere(false)}>
              <Icon name="target" />
              Только в выбранных местах
            </button>
          </div>
          {everywhere ? (
            <span className="hint-text">Во всех сессиях и в терминалах компьютера</span>
          ) : (
            <ScopePicker value={picked} onChange={setPicked} />
          )}
        </div>
        <div className="row2">
          <div className={`fld grow${hotkeyError ? ' invalid' : ''}`}>
            <span className="fld-label">Горячая клавиша</span>
            <HotkeyInput value={hotkey} onChange={setHotkey} error={hotkeyError} />
            {hotkeyError && <span className="err">{hotkeyError}</span>}
          </div>
          <label className="fld w150">
            <span className="fld-label">Пауза между строками</span>
            <select value={delay} onChange={(e) => setDelay(Number(e.target.value))}>
              {MACRO_DELAYS.map((ms) => (
                <option key={ms} value={ms}>
                  {delayLabel(ms)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="note">
          <Icon name="bolt" />
          <span>
            Макрос печатает {lines > 1 ? `эти ${lines} строки` : 'команду'} в терминал активной вкладки — как будто вы ввели их сами. Чтобы он
            выполнялся сам после входа на сервер, выберите его в настройках сессии: «После входа выполнить».
            {delay === 0 && lines > 1 && ' Если команда ждёт ввода (sudo, пароль), поставьте паузу между строками.'}
          </span>
        </p>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}
