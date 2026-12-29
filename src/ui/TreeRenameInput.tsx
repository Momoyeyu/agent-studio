import type * as React from 'react'
import { useCallback, useEffect, useRef } from 'react'

interface TreeRenameInputProps {
  value: string
  onChange?: (value: string) => void
  onCommit?: () => void
  onCancel?: () => void
}

export const TreeRenameInput = ({ value, onChange, onCommit, onCancel }: TreeRenameInputProps) => {
  const inputRef = useRef<HTMLInputElement>(null)
  const isComposingRef = useRef(false)
  const lastCompositionEndRef = useRef(0)
  const settledRef = useRef(false)
  const openedAtRef = useRef(0)

  const focusInput = useCallback(() => {
    const el = inputRef.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.select()
  }, [])

  useEffect(() => {
    settledRef.current = false
    isComposingRef.current = false
    lastCompositionEndRef.current = 0
    openedAtRef.current = Date.now()
    focusInput()
    const raf = requestAnimationFrame(focusInput)
    const timer = setTimeout(() => {
      if (document.activeElement !== inputRef.current) focusInput()
    }, 60)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
    }
  }, [focusInput])

  const commitOnce = () => {
    if (settledRef.current) return
    settledRef.current = true
    onCommit?.()
  }

  const cancelOnce = () => {
    if (settledRef.current) return
    settledRef.current = true
    onCancel?.()
  }

  const isImeKey = (e: React.KeyboardEvent<HTMLInputElement>) =>
    e.nativeEvent.isComposing ||
    isComposingRef.current ||
    e.keyCode === 229 ||
    Date.now() - lastCompositionEndRef.current < 100

  return (
    <input
      ref={inputRef}
      // biome-ignore lint/a11y/noAutofocus: inline tree rename requires immediate focus
      autoFocus
      draggable={false}
      aria-label="重命名"
      data-tree-rename=""
      value={value}
      onChange={(e) => onChange?.(e.target.value)}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onCompositionStart={() => {
        isComposingRef.current = true
      }}
      onCompositionEnd={() => {
        isComposingRef.current = false
        lastCompositionEndRef.current = Date.now()
      }}
      onBlur={() => {
        if (settledRef.current || isComposingRef.current) return
        if (Date.now() - openedAtRef.current < 180) {
          requestAnimationFrame(focusInput)
          return
        }
        commitOnce()
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (isImeKey(e)) return
        if (e.key === 'Enter') {
          e.preventDefault()
          commitOnce()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          cancelOnce()
        }
      }}
      className="h-7 min-w-0 flex-1 rounded-[var(--as-radius-xs)] border border-accent bg-app px-2 text-[13.5px] text-ink outline-none select-text"
    />
  )
}
