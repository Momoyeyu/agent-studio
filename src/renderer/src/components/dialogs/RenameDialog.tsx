import { useId, useRef, useState } from 'react'
import { Button, Field, formatErrorMessage, Input, Modal, useToast } from '@/ui'

export const RenameDialog = ({
  title,
  initial,
  onClose,
  onSubmit,
}: {
  title: string
  initial: string
  onClose: () => void
  onSubmit: (value: string) => Promise<void>
}) => {
  const toast = useToast()
  const formId = useId()
  const inputId = useId()
  const [value, setValue] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const isComposingRef = useRef(false)
  const lastCompositionEndRef = useRef(0)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isComposingRef.current || Date.now() - lastCompositionEndRef.current < 100) return
    if (!value.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await onSubmit(value.trim())
      toast.success(`${title}成功`)
      onClose()
    } catch (err) {
      setError(formatErrorMessage(err))
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title={title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy} disabled={!value.trim()}>
            保存
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit}>
        <Field label="名称" htmlFor={inputId} error={error}>
          <Input
            id={inputId}
            autoFocus
            placeholder="名称"
            value={value}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setValue(e.target.value)}
            onCompositionStart={() => {
              isComposingRef.current = true
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false
              lastCompositionEndRef.current = Date.now()
            }}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                (e.nativeEvent.isComposing ||
                  isComposingRef.current ||
                  e.keyCode === 229 ||
                  Date.now() - lastCompositionEndRef.current < 100)
              ) {
                e.preventDefault()
              }
            }}
          />
        </Field>
      </form>
    </Modal>
  )
}
