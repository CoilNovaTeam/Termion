import { useEffect } from 'react'
import { locate } from '@shared/tree'
import { closeTab, cycleTab, duplicateTab, focusSearch, openDialog, openLocal, reconnect } from '../store/actions'
import { getState, isEditor, isServices, isTerminal, isWeb, setState } from '../store/app'
import { refreshServices } from '../store/services'
import { webCommand, type WebCommand } from '../store/web'
import { reloadFile, saveEditor, toggleWordWrap } from '../store/editors'
import { runHotkey } from '../store/macros'
import { openPalette } from '../store/palette'
import * as terminals from '../terminal/registry'
import { hotkeyOf } from '@shared/hotkeys'

/** Папка для новой сессии: выбранная папка или папка выбранной сессии. */
export function currentFolderId(): string | null {
  const { tree, selectedId } = getState()
  if (!selectedId) return null
  const found = locate(tree, selectedId)
  if (!found) return null
  return found.node.type === 'folder' ? found.node.id : (found.parent?.id ?? null)
}

/**
 * Клавиши браузера во вкладке веб-панели — когда фокус на странице или на её панели.
 * Нажатое на самой странице приходит сюда из главного процесса (см. web/panels.ts).
 */
function webKey(e: KeyboardEvent, tabId: string): boolean {
  const target = e.target as Element | null
  if (!target?.closest?.(`[data-web="${tabId}"]`)) return false
  const ctrl = e.ctrlKey && !e.altKey && !e.metaKey
  const plain = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey
  const alt = e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey
  let cmd: WebCommand | null = null
  if (plain && e.code === 'F5') cmd = 'reload'
  else if (plain && e.code === 'F6') cmd = 'address'
  else if (ctrl && e.code === 'F5') cmd = 'reload-hard'
  else if (ctrl && !e.shiftKey && e.code === 'KeyR') cmd = 'reload'
  else if (ctrl && !e.shiftKey && e.code === 'KeyL') cmd = 'address'
  else if (ctrl && e.shiftKey && e.code === 'KeyF') cmd = 'find'
  else if (alt && e.code === 'ArrowLeft') cmd = 'back'
  else if (alt && e.code === 'ArrowRight') cmd = 'forward'
  else if (ctrl && (e.code === 'Equal' || e.code === 'NumpadAdd')) cmd = 'zoom-in'
  else if (ctrl && !e.shiftKey && (e.code === 'Minus' || e.code === 'NumpadSubtract')) cmd = 'zoom-out'
  else if (ctrl && !e.shiftKey && (e.code === 'Digit0' || e.code === 'Numpad0')) cmd = 'zoom-reset'
  if (!cmd) return false
  webCommand(tabId, cmd)
  return true
}

/**
 * Глобальные сочетания клавиш. Перехватываются до терминала (фаза capture), поэтому
 * работают и когда фокус в терминале. Используется event.code — сочетания не зависят
 * от раскладки (русская/английская). Ctrl+W, Ctrl+N и подобные намеренно не заняты:
 * они нужны программам на сервере (bash, nano, vim). Исключение — Ctrl+P (палитра команд):
 * в командной строке это то же, что стрелка вверх, а в полноэкранных программах оно
 * не перехватывается; так же с F1 (справка). Ctrl+S сохраняет файл, только когда открыта
 * вкладка редактора — в терминале это сочетание уходит на сервер. Всё, что здесь занято,
 * перечислено в справке: src/shared/shortcuts.ts.
 */
export function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = getState()
      if (s.dialog || s.prompts.length || s.menu || s.palette) return
      const tab = s.activeTabId
      const current = s.tabs.find((t) => t.id === tab)
      const editor = isEditor(current)
      // Палитра команд: Ctrl+P и Ctrl+Shift+P. В полноэкранных программах (nano, vim, mc)
      // Ctrl+P остаётся программе — там это «строка вверх».
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyP' && (e.shiftKey || !(isTerminal(current) && terminals.fullScreen(current.id)))) {
        e.preventDefault()
        e.stopPropagation()
        openPalette()
        return
      }
      // F1 — справка по сочетаниям. В mc, htop и nano F1 — их собственная справка, там не перехватываем.
      if (e.code === 'F1' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && !(isTerminal(current) && terminals.fullScreen(current.id))) {
        e.preventDefault()
        e.stopPropagation()
        openDialog({ type: 'hotkeys' })
        return
      }
      // Веб-панель: F5, Alt+←, Ctrl+L, масштаб — как в браузере.
      if (isWeb(current) && webKey(e, current.id)) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      // Горячие клавиши макросов (Ctrl+Alt+1 и т. п.) — раньше терминала и редактора.
      const hotkey = hotkeyOf(e)
      if (hotkey && (e.ctrlKey || e.altKey) && runHotkey(hotkey)) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      // Alt+Z — перенос строк в редакторе (в терминале это сочетание нужно программам на сервере).
      if (editor && e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.code === 'KeyZ') {
        e.preventDefault()
        e.stopPropagation()
        toggleWordWrap()
        return
      }
      const ctrl = e.ctrlKey && !e.altKey && !e.metaKey
      if (!ctrl) return
      let handled = true
      if (!e.shiftKey && e.code === 'KeyS' && editor && tab) void saveEditor(tab)
      else if (!e.shiftKey && e.code === 'KeyK') focusSearch()
      else if (!e.shiftKey && e.code === 'Comma') openDialog({ type: 'settings' })
      else if (e.code === 'Tab') cycleTab(e.shiftKey ? -1 : 1)
      else if (!e.shiftKey && e.code === 'PageDown') cycleTab(1)
      else if (!e.shiftKey && e.code === 'PageUp') cycleTab(-1)
      else if (e.shiftKey && e.code === 'KeyN') openDialog({ type: 'session', editId: null, parentId: currentFolderId() })
      else if (e.shiftKey && e.code === 'KeyT') openLocal()
      else if (e.shiftKey && e.code === 'KeyW' && tab) closeTab(tab)
      else if (e.shiftKey && e.code === 'KeyD' && tab) duplicateTab(tab)
      else if (e.shiftKey && e.code === 'KeyF' && isTerminal(current)) setState({ termSearch: current.id })
      else if (e.shiftKey && e.code === 'KeyF' && isWeb(current)) webCommand(current.id, 'find')
      else if (e.shiftKey && e.code === 'KeyR' && tab) {
        if (editor) reloadFile(tab)
        else if (isServices(current)) refreshServices(tab)
        else if (isWeb(current)) webCommand(tab, 'reload-hard')
        else reconnect(tab)
      }
      else handled = false
      if (handled) {
        e.preventDefault()
        e.stopPropagation()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
}
