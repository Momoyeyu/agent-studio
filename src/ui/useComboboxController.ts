import type * as React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ComboboxOption, ResolvedItem } from './ComboboxListbox.tsx'
import { nextComboboxActiveIndex } from './combobox-navigation.ts'
import type { ImeKeyEventLike } from './ime-guard.ts'
import { useImeCompositionGuard } from './useImeCompositionGuard.ts'

const resolveComboboxItems = (
  options: ComboboxOption[],
  filter: string | null,
  value: string,
  allowCustom: boolean,
  customTag: string
): ResolvedItem[] => {
  const query = (filter ?? '').trim().toLowerCase()
  const filtered = query
    ? options.filter((opt) =>
        [opt.value, opt.label, opt.description].some((text) => text?.toLowerCase().includes(query))
      )
    : options
  const resolved: ResolvedItem[] = filtered.map((opt) => ({
    key: `opt:${opt.value}`,
    value: opt.value,
    label: opt.label,
    description: opt.description,
    tag: opt.tag,
    custom: false,
  }))
  const candidate = (filter ?? value).trim()
  if (
    allowCustom &&
    candidate &&
    !options.some((opt) => opt.value.toLowerCase() === candidate.toLowerCase())
  ) {
    resolved.push({
      key: `custom:${candidate}`,
      value: candidate,
      description: filter !== null ? 'Use custom model ID' : undefined,
      tag: customTag,
      custom: true,
    })
  }
  return resolved
}

const useComboboxDismiss = (
  rootRef: React.RefObject<HTMLDivElement | null>,
  inputRef: React.RefObject<HTMLInputElement | null>,
  open: boolean,
  closeList: () => void,
  isImeKey: (event: ImeKeyEventLike) => boolean
) => {
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) closeList()
    }
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !isImeKey(event) &&
        rootRef.current?.contains(event.target as Node)
      ) {
        event.preventDefault()
        event.stopPropagation()
        closeList()
        inputRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDownCapture, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDownCapture, true)
    }
  }, [open, closeList, rootRef, inputRef, isImeKey])
}

const handleComboboxKeyDown = (
  e: React.KeyboardEvent<HTMLInputElement>,
  {
    open,
    items,
    activeIndex,
    browseAndOpen,
    setActiveIndex,
    pick,
    closeList,
    isImeKey,
  }: {
    open: boolean
    items: ResolvedItem[]
    activeIndex: number
    browseAndOpen: () => void
    setActiveIndex: React.Dispatch<React.SetStateAction<number>>
    pick: (value: string) => void
    closeList: () => void
    isImeKey: (event: ImeKeyEventLike) => boolean
  }
) => {
  if (e.key === 'Tab') {
    closeList()
    return
  }
  if (isImeKey(e.nativeEvent)) return
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    if (!open) {
      browseAndOpen()
      return
    }
    if (items.length === 0) return
    const delta = e.key === 'ArrowDown' ? 1 : -1
    setActiveIndex((prev) => nextComboboxActiveIndex(prev, delta, items.length))
  } else if (e.key === 'Enter' && open && activeIndex >= 0) {
    const item = items[activeIndex]
    if (item) {
      e.preventDefault()
      pick(item.value)
    }
  } else if (e.key === 'Escape' && open) {
    e.preventDefault()
    e.stopPropagation()
    closeList()
  }
}

export const useComboboxController = ({
  value,
  onChange,
  options,
  disabled,
  allowCustom,
  customTag,
}: {
  value: string
  onChange: (value: string) => void
  options: ComboboxOption[]
  disabled: boolean
  allowCustom: boolean
  customTag: string
}) => {
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<string | null>(null)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [dropUp, setDropUp] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listId = useId()
  const ime = useImeCompositionGuard()

  const items = useMemo(
    () => resolveComboboxItems(options, filter, value, allowCustom, customTag),
    [options, filter, value, allowCustom, customTag]
  )

  const openList = () => {
    if (disabled) return
    const rect = rootRef.current?.getBoundingClientRect()
    if (rect) {
      const spaceBelow = window.innerHeight - rect.bottom
      setDropUp(spaceBelow < 280 && rect.top > spaceBelow)
    }
    setOpen(true)
  }

  const browseAndOpen = () => {
    setFilter(null)
    setActiveIndex(options.findIndex((opt) => opt.value === value.trim()))
    openList()
  }

  const closeList = useCallback(() => {
    setOpen(false)
    setFilter(null)
    setActiveIndex(-1)
  }, [])

  const pick = (next: string) => {
    onChange(next)
    closeList()
    inputRef.current?.focus()
  }

  const clearValue = () => {
    onChange('')
    browseAndOpen()
    inputRef.current?.focus()
  }

  useComboboxDismiss(rootRef, inputRef, open, closeList, ime.isImeKey)

  useEffect(() => {
    if (!open || activeIndex < 0) return
    document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex, listId])

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value
    onChange(next)
    setFilter(next)
    setActiveIndex(-1)
    openList()
  }

  const handleTrigger = () => {
    if (!open) browseAndOpen()
  }

  const handleToggleClick = () => {
    inputRef.current?.focus()
    if (open) closeList()
    else browseAndOpen()
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) =>
    handleComboboxKeyDown(e, {
      open,
      items,
      activeIndex,
      browseAndOpen,
      setActiveIndex,
      pick,
      closeList,
      isImeKey: ime.isImeKey,
    })

  return {
    open,
    items,
    activeIndex,
    dropUp,
    rootRef,
    inputRef,
    listId,
    isFiltering: Boolean(filter?.trim()),
    pick,
    clearValue,
    setActiveIndex,
    handleInputChange,
    handleTrigger,
    handleToggleClick,
    handleKeyDown,
    handleCompositionStart: ime.onCompositionStart,
    handleCompositionEnd: ime.onCompositionEnd,
  }
}
