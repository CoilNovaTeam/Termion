import { useState } from 'react'
import { errorText } from '../../api'
import { closeDialog, toast } from '../../store/actions'
import type { DialogState } from '../../store/app'
import { Modal } from './Modal'

type Props = Extract<DialogState, { type: 'confirm' }>

export function ConfirmDialog({ title, message, confirmLabel, danger, icon, preview, onConfirm, onCancel }: Props) {
  const [busy, setBusy] = useState(false)
  const cancel = () => {
    closeDialog()
    onCancel?.()
  }
  const confirm = async () => {
    setBusy(true)
    try {
      await onConfirm()
      closeDialog()
    } catch (err) {
      toast(errorText(err), 'error', 6000)
      setBusy(false)
    }
  }
  return (
    <Modal
      title={title}
      icon={icon ?? (danger ? 'trash' : 'info')}
      tone={danger ? 'danger' : 'default'}
      width={preview ? 520 : 440}
      onCancel={cancel}
      footer={
        <>
          <button className="btn" onClick={cancel}>
            Отмена
          </button>
          <button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy} onClick={confirm} data-autofocus>
            {confirmLabel}
          </button>
        </>
      }
    >
      <p className="mtext">{message}</p>
      {preview && <pre className="confirm-preview mono">{preview}</pre>}
    </Modal>
  )
}
