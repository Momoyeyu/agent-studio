import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import type * as React from 'react'
import { useLayoutEffect, useRef, useState } from 'react'
import { ErrorAlert } from './Alert.tsx'
import { Button } from './Button.tsx'
import { cn } from './cn.ts'
import { formatErrorMessage } from './format-error.ts'
import { IconButton } from './IconButton.tsx'
import { useImeCompositionGuard } from './useImeCompositionGuard.ts'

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
  focusFormOnOpen?: boolean | string
}

const canRestoreFocus = (element: HTMLElement | null): element is HTMLElement =>
  Boolean(
    element?.isConnected &&
      !element.closest('[hidden], [inert], [aria-hidden="true"], [data-chat-takeover]') &&
      element.getClientRects().length
  )

const findFirstFormControl = (content: HTMLElement): HTMLElement | undefined =>
  Array.from(
    content.querySelectorAll<HTMLElement>(
      'form :is(input, textarea, select, button):not([tabindex="-1"]):not(:disabled)'
    )
  ).find(canRestoreFocus)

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
  focusFormOnOpen = false,
}: ModalProps) => {
  const contentRef = useRef<HTMLDivElement | null>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const ime = useImeCompositionGuard()

  useLayoutEffect(() => {
    if (!open) {
      ime.reset()
      return
    }
    const active = document.activeElement
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      !active.closest('[role="dialog"], [data-radix-popper-content-wrapper]')
    ) {
      restoreFocusRef.current = active
      // Radix's hideOthers() passive effect runs before FocusScope moves focus into the
      // portal, so blur the background element now (layout phase) to avoid Chromium
      // blocking aria-hidden on an ancestor of document.activeElement.
      active.blur()
    }
  }, [open, ime])

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-backdrop backdrop-blur-[3px] motion-safe:data-[state=open]:animate-fade-in" />
        <Dialog.Content
          ref={contentRef}
          className={cn(
            'fixed top-1/2 left-1/2 z-[60] flex max-h-[calc(100vh-40px)] w-[calc(100vw-40px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[var(--as-radius-lg)] border border-line bg-paper text-ink shadow-modal outline-none',
            'motion-safe:data-[state=open]:animate-modal-in',
            width,
            className
          )}
          onCompositionStartCapture={ime.onCompositionStart}
          onCompositionEndCapture={ime.onCompositionEnd}
          onOpenAutoFocus={(event) => {
            if (!focusFormOnOpen || !contentRef.current) return
            const preferred =
              typeof focusFormOnOpen === 'string'
                ? contentRef.current.querySelector<HTMLElement>(focusFormOnOpen)
                : null
            const target = canRestoreFocus(preferred)
              ? preferred
              : findFirstFormControl(contentRef.current)
            if (!target) return
            event.preventDefault()
            target.focus({ preventScroll: true })
          }}
          onEscapeKeyDown={(event) => {
            // Radix only checks isComposing/229; also honor the 100ms post-compositionend grace (WebKit).
            if (ime.isImeKey(event)) event.preventDefault()
          }}
          onCloseAutoFocus={(event) => {
            const previous = restoreFocusRef.current
            restoreFocusRef.current = null
            event.preventDefault()
            if (document.querySelector('[role="dialog"][data-state="open"]')) return
            const active = document.activeElement
            if (
              active instanceof HTMLElement &&
              active !== document.body &&
              canRestoreFocus(active)
            )
              return
            const target = canRestoreFocus(previous)
              ? previous
              : Array.from(document.querySelectorAll<HTMLElement>('.xterm-helper-textarea')).find(
                  canRestoreFocus
                )
            target?.focus({ preventScroll: true })
          }}
        >
          <div className="flex shrink-0 items-start justify-between gap-4 px-6 pt-5 pb-4">
            <div className="min-w-0 space-y-1.5">
              <Dialog.Title className="text-[18px] leading-snug font-semibold tracking-tight text-ink select-text">
                {title}
              </Dialog.Title>
              {description && (
                <Dialog.Description className="text-[13.5px] leading-relaxed text-muted select-text">
                  {description}
                </Dialog.Description>
              )}
            </div>
            {showClose && (
              <Dialog.Close asChild>
                <IconButton aria-label="关闭" size="sm" className="-mt-1 -mr-1.5 shrink-0">
                  <X />
                </IconButton>
              </Dialog.Close>
            )}
          </div>
          <div
            className={cn(
              'as-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 [scroll-padding-block:16px] select-text',
              footer ? 'pb-5' : 'pb-6'
            )}
          >
            {children}
          </div>
          {footer && (
            <div className="flex shrink-0 items-center flex-wrap justify-end gap-2.5 border-t border-line bg-fill-1 px-6 py-4">
              {footer}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export interface ConfirmDialogProps {
  open?: boolean
  title: React.ReactNode
  description: React.ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  onClose: () => void
  onConfirm: () => void | Promise<void>
  children?: React.ReactNode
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
  children,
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
      setError(formatErrorMessage(err))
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
      {children}
      <ErrorAlert message={error} />
    </Modal>
  )
}
