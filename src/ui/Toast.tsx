import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react'
import type * as React from 'react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { cn } from './cn.ts'
import { IconButton } from './IconButton.tsx'

export type ToastVariant = 'info' | 'success' | 'error'

export interface ToastOptions {
  duration?: number
}

export interface ToastApi {
  info: (message: string, options?: ToastOptions) => string
  success: (message: string, options?: ToastOptions) => string
  error: (message: string, options?: ToastOptions) => string
  dismiss: (id: string) => void
}

interface ToastRecord {
  id: string
  variant: ToastVariant
  message: string
}

const ToastContext = createContext<ToastApi | null>(null)

const variantIcon: Record<ToastVariant, React.ReactNode> = {
  info: <Info size={16} strokeWidth={1.75} className="text-accent" />,
  success: <CheckCircle2 size={16} strokeWidth={1.75} className="text-success" />,
  error: <AlertCircle size={16} strokeWidth={1.75} className="text-danger" />,
}

export const ToastProvider = ({ children }: { children: React.ReactNode }) => {
  const [toasts, setToasts] = useState<ToastRecord[]>([])
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const counterRef = useRef(0)

  const dismiss = useCallback((id: string) => {
    const timer = timersRef.current.get(id)
    if (timer) {
      clearTimeout(timer)
      timersRef.current.delete(id)
    }
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  useEffect(() => {
    const timers = timersRef.current
    return () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const push = useCallback(
    (variant: ToastVariant, message: string, options?: ToastOptions) => {
      counterRef.current += 1
      const id = `toast-${counterRef.current}`
      setToasts((prev) => [...prev.slice(-4), { id, variant, message }])
      const duration = options?.duration ?? (variant === 'error' ? 6000 : 4000)
      if (duration > 0) {
        const timer = setTimeout(() => dismiss(id), duration)
        timersRef.current.set(id, timer)
      }
      return id
    },
    [dismiss]
  )

  const api = useMemo<ToastApi>(
    () => ({
      info: (message, options) => push('info', message, options),
      success: (message, options) => push('success', message, options),
      error: (message, options) => push('error', message, options),
      dismiss,
    }),
    [push, dismiss]
  )

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed right-5 bottom-5 z-[150] flex w-[340px] max-w-[calc(100vw-40px)] flex-col items-end gap-2.5"
      >
        {toasts.map((item) => (
          <div
            key={item.id}
            role={item.variant === 'error' ? 'alert' : 'status'}
            className={cn(
              'pointer-events-auto flex min-w-[280px] max-w-[400px] items-start gap-3 rounded-[var(--as-radius-md)] border border-line bg-elevated px-4 py-3 text-ink shadow-popover',
              'motion-safe:animate-toast-in'
            )}
          >
            <span className="mt-0.5 shrink-0">{variantIcon[item.variant]}</span>
            <p className="min-w-0 flex-1 cursor-text py-0.5 text-[13.5px] leading-snug break-words select-text">
              {item.message}
            </p>
            <IconButton
              size="sm"
              aria-label="Dismiss notification"
              onClick={() => dismiss(item.id)}
              className="-mt-1 -mr-2 h-7 w-7"
            >
              <X />
            </IconButton>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export const useToast = (): ToastApi => {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used within <ToastProvider>')
  return ctx
}
