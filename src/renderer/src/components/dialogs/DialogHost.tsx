import { useApp } from '../../store/app'
import { ConfirmDialog } from './ConfirmDialog'
import { DiagnoseDialog } from './DiagnoseDialog'
import { CloseAppDialog, ConflictDialog, MoveDialog, UnsavedDialog } from './FileDialogs'
import { FolderDialog } from './FolderDialog'
import { HotkeysDialog } from './HotkeysDialog'
import { MacroDialog } from './MacroDialog'
import { PromptDialog } from './PromptDialog'
import { ProxiesDialog } from './ProxiesDialog'
import { ProxyCreateDialog } from './ProxyCreateDialog'
import { ProxyEditDialog } from './ProxyEditDialog'
import { SessionDialog } from './SessionDialog'
import { SettingsDialog } from './SettingsDialog'
import { TunnelsDialog } from './TunnelsDialog'
import { ExportDialog, ImportDialog } from './TransferDialogs'
import { WebAuthDialog, WebLinkDialog, WebOpenDialog } from './WebDialogs'

export function DialogHost() {
  const dialog = useApp((s) => s.dialog)
  const prompt = useApp((s) => s.prompts[0])
  const webAuth = useApp((s) => s.webAuth[0])
  return (
    <>
      {dialog?.type === 'session' && <SessionDialog key={`s-${dialog.editId}`} editId={dialog.editId} parentId={dialog.parentId} />}
      {dialog?.type === 'folder' && <FolderDialog key={`f-${dialog.editId}`} editId={dialog.editId} parentId={dialog.parentId} />}
      {dialog?.type === 'confirm' && <ConfirmDialog {...dialog} />}
      {dialog?.type === 'settings' && <SettingsDialog />}
      {dialog?.type === 'hotkeys' && <HotkeysDialog />}
      {dialog?.type === 'unsaved' && <UnsavedDialog dirtyIds={dialog.dirtyIds} />}
      {dialog?.type === 'conflict' && <ConflictDialog key={`c-${dialog.tabId}`} tabId={dialog.tabId} conflict={dialog.conflict} />}
      {dialog?.type === 'close-app' && <CloseAppDialog connections={dialog.connections} locals={dialog.locals} dirtyIds={dialog.dirtyIds} />}
      {dialog?.type === 'macro' && <MacroDialog key={`m-${dialog.editId}`} editId={dialog.editId} scope={dialog.scope} />}
      {dialog?.type === 'move' && <MoveDialog key={dialog.paths.join('|')} paths={dialog.paths} dir={dialog.dir} />}
      {dialog?.type === 'tunnels' && <TunnelsDialog key={dialog.sessionId} sessionId={dialog.sessionId} />}
      {dialog?.type === 'proxies' && <ProxiesDialog />}
      {dialog?.type === 'proxy-create' && <ProxyCreateDialog key={`pc-${dialog.sessionId}`} sessionId={dialog.sessionId} back={dialog.back} />}
      {dialog?.type === 'proxy-edit' && <ProxyEditDialog key={`pe-${dialog.editId}`} editId={dialog.editId} back={dialog.back} />}
      {dialog?.type === 'diagnose' && <DiagnoseDialog key={`dg-${dialog.sessionId}`} sessionId={dialog.sessionId} />}
      {dialog?.type === 'export' && <ExportDialog />}
      {dialog?.type === 'import' && <ImportDialog key={`im-${dialog.preview.token}`} preview={dialog.preview} />}
      {dialog?.type === 'web' && <WebOpenDialog key={`wb-${dialog.sessionId}`} sessionId={dialog.sessionId} />}
      {dialog?.type === 'web-link' && (
        <WebLinkDialog key={`wl-${dialog.editId}-${dialog.url}`} sessionId={dialog.sessionId} editId={dialog.editId} name={dialog.name} url={dialog.url} back={dialog.back} />
      )}
      {/* Страница веб-панели спрашивает логин и пароль — тоже поверх окон: она ждёт ответа. */}
      {webAuth && !prompt && <WebAuthDialog key={webAuth.id} req={webAuth} />}
      {/* Вопросы от SSH — поверх любых окон: подключение ждёт ответа. */}
      {prompt && <PromptDialog key={prompt.promptId} prompt={prompt} />}
    </>
  )
}
