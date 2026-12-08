import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import type * as React from 'react'
import { useState } from 'react'
import { Button } from './Button.tsx'
import { cn } from './cn.ts'
import { IconButton } from './IconButton.tsx'

export interface ModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: React.ReactNode
  description?: React.ReactNode
  children?: React.ReactNode
  footer?: React.ReactNode
  width?: string
  showClose?: boolean
  className?: string
}

export const Modal = ({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  width = 'max-w-[520px]',
  showClose = true,
  className,
}: ModalProps) => (
  <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className="titlebar-no-drag fixed inset-0 z-50 bg-backdrop backdrop-blur-[3px] motion-safe:data-[state=open]:animate-fade-in" />
      <Dialog.Content
        className={cn(
          'as-scroll titlebar-no-drag fixed top-1/2 left-1/2 z-[60] max-h-[calc(100vh-48px)] w-[calc(100vw-40px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[var(--as-radius-lg)] border border-line bg-panel p-6 text-ink shadow-modal outline-none',
          'motion-safe:data-[state=open]:animate-modal-in',
          width,
          className
        )}
      >
        <div className="mb-5 flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <Dialog.Title className="text-[17px] leading-snug font-semibold tracking-tight text-ink">
              {title}
            </Dialog.Title>
            {description && (
              <Dialog.Description className="text-[13.5px] leading-relaxed text-muted">
                {description}
              </Dialog.Description>
            )}
          </div>
          {showClose && (
            <Dialog.Close asChild>
              <IconButton aria-label="Close" size="sm" className="-mt-1 -mr-1.5 shrink-0">
                <X />
              </IconButton>
            </Dialog.Close>
          )}
        </div>
        {children}
        {footer && <div className="mt-6 flex items-center justify-end gap-2.5">{footer}</div>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
)

export interface ConfirmDialogProps {
  open?: boolean
  title: React.ReactNode
  description: React.ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  onClose: () => void
  onConfirm: () => void | Promise<void>
}

export const ConfirmDialog = ({
  open = true,
  title,
  description,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  danger = true,
  onClose,
  onConfirm,
}: ConfirmDialogProps) => {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const handleConfirm = async () => {
    setBusy(true)
    setError('')
    try {
      await onConfirm()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose()
      }}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button
            variant={danger ? 'danger' : 'primary'}
            loading={busy}
            onClick={() => void handleConfirm()}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {error && (
        <p
          role="alert"
          className="rounded-as-sm bg-danger-soft px-3.5 py-2.5 text-[13px] text-danger"
        >
          {error}
        </p>
      )}
    </Modal>
  )
}
