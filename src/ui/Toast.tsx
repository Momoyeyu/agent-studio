import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react'
import type * as React from 'react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from './Button.tsx'
import { cn } from './cn.ts'
import { IconButton } from './IconButton.tsx'

export type ToastVariant = 'info' | 'success' | 'error'

export interface ToastOptions {
  duration?: number
  actions?: readonly { label: string; onClick: () => void }[]
  replaceKey?: string
}

export interface ToastApi {
  info: (message: string, options?: ToastOptions) => string
  success: (message: string, options?: ToastOptions) => string
  error: (message: string, options?: ToastOptions) => string
  dismiss: (id: string) => void
}

interface ToastRecord extends ToastOptions {
  id: string
  variant: ToastVariant
  message: string
}

const ToastContext = createContext<ToastApi | null>(null)

// Split the outlet from the stable API so dispatching a toast never rerenders
// every consumer. The workspace places cards and messages in a single stack.
const NoticeOutlet = createContext<readonly React.ReactNode[]>([])

export const ToastViewport = ({
  placement = 'top-right',
  children,
  whenIdle,
}: {
  placement?: 'top-right' | 'bottom-left'
  children?: React.ReactNode
  whenIdle?: React.ReactNode
}) => {
  const messages = useContext(NoticeOutlet)
  return (
    <div
      aria-live="polite"
      className={cn(
        'pointer-events-none fixed z-[150] flex max-h-[calc(100vh-140px)] w-fit max-w-[calc(100vw-32px)] flex-col gap-2.5 overflow-y-auto overscroll-contain p-2 empty:hidden',
        placement === 'bottom-left' ? 'bottom-14 left-2 items-start' : 'top-14 right-4 items-end'
      )}
    >
      {messages}
      {children}
      {!messages.length && !children && whenIdle}
    </div>
  )
}

const variantIcon: Record<ToastVariant, React.ReactNode> = {
  info: <Info size={16} strokeWidth={1.75} className="text-accent" />,
  success: <CheckCircle2 size={16} strokeWidth={1.75} className="text-success" />,
  error: <AlertCircle size={16} strokeWidth={1.75} className="text-danger" />,
}

const ToastMessage = ({ item, dismiss }: { item: ToastRecord; dismiss: ToastApi['dismiss'] }) => {
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const paused = item.actions && (hovered || focused)
  useEffect(() => {
    const duration = item.duration ?? (item.variant === 'error' ? 6000 : 4000)
    if (paused || duration <= 0) return
    const timer = setTimeout(() => dismiss(item.id), duration)
    return () => clearTimeout(timer)
  }, [item, dismiss, paused])

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: hover and focus within the toast pause expiry for its buttons.
    <div
      role={item.variant === 'error' ? 'alert' : 'status'}
      className={cn(
        'pointer-events-auto flex min-w-[280px] shrink-0 max-w-[400px] items-start gap-3 rounded-[var(--as-radius-md)] border border-line bg-elevated px-4 py-3 text-ink shadow-popover',
        'motion-safe:animate-toast-in'
      )}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
    >
      <span className="mt-0.5 shrink-0">{variantIcon[item.variant]}</span>
      <div className="min-w-0 flex-1">
        <p
          className={cn(
            'cursor-text py-0.5 text-[13.5px] leading-snug break-words select-text',
            item.actions && 'line-clamp-2'
          )}
        >
          {item.message}
        </p>
        {item.actions && (
          <div className="mt-1 -ml-2 flex flex-wrap gap-1">
            {item.actions.map(({ label, onClick }) => (
              <Button
                key={label}
                size="sm"
                variant="ghost"
                className="px-2 text-accent"
                onClick={() => {
                  dismiss(item.id)
                  onClick()
                }}
              >
                {label}
              </Button>
            ))}
          </div>
        )}
      </div>
      <IconButton
        size="sm"
        aria-label="关闭通知"
        onClick={() => dismiss(item.id)}
        className="-mt-1 -mr-2 h-7 w-7"
      >
        <X />
      </IconButton>
    </div>
  )
}

export const ToastProvider = ({ children }: { children: React.ReactNode }) => {
  const [toasts, setToasts] = useState<ToastRecord[]>([])
  const counterRef = useRef(0)

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const push = useCallback((variant: ToastVariant, message: string, options?: ToastOptions) => {
    counterRef.current += 1
    const id = `toast-${counterRef.current}`
    const item = { id, variant, message, ...options }
    setToasts((prev) => {
      const rest = item.replaceKey ? prev.filter((t) => t.replaceKey !== item.replaceKey) : prev
      return [...rest.slice(-4), item]
    })
    return id
  }, [])

  const api = useMemo<ToastApi>(
    () => ({
      info: (message, options) => push('info', message, options),
      success: (message, options) => push('success', message, options),
      error: (message, options) => push('error', message, options),
      dismiss,
    }),
    [push, dismiss]
  )

  const messages = toasts.map((item) => (
    <ToastMessage key={item.id} item={item} dismiss={dismiss} />
  ))
  return (
    <ToastContext.Provider value={api}>
      <NoticeOutlet.Provider value={messages}>{children}</NoticeOutlet.Provider>
    </ToastContext.Provider>
  )
}

export const useToast = (): ToastApi => {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used within <ToastProvider>')
  return ctx
}
