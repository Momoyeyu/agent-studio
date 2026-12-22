import { Search, X } from 'lucide-react'
import { type RefObject, useEffect, useRef } from 'react'
import { IconButton, Input } from '@/ui'
import { useImeCompositionGuard } from './use-ime-composition-guard.ts'

interface SidebarSearchProps {
  query: string
  onQueryChange: (query: string) => void
  placeholder: string
  searchOpen?: boolean
  onSearchOpenChange?: (open: boolean) => void
  searchInputRef?: RefObject<HTMLInputElement | null>
}

export const SidebarSearch = ({
  query,
  onQueryChange,
  placeholder,
  searchOpen = true,
  onSearchOpenChange,
  searchInputRef,
}: SidebarSearchProps) => {
  const ime = useImeCompositionGuard()
  const localInputRef = useRef<HTMLInputElement>(null)
  const inputRef = searchInputRef ?? localInputRef
  useEffect(() => {
    if (searchOpen) searchInputRef?.current?.focus()
    if (!searchOpen) ime.reset()
  }, [searchOpen, searchInputRef, ime])

  if (!searchOpen) return null

  return (
    <div className="flex h-8 items-center gap-1.5 rounded-as-xs border border-line bg-app px-2 transition-colors focus-within:border-accent">
      <Search size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-faint" />
      <Input
        ref={inputRef}
        type="search"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || ime.isImeKey(event.nativeEvent)) return
          event.preventDefault()
          event.stopPropagation()
          if (query) {
            onQueryChange('')
          } else {
            onSearchOpenChange?.(false)
            event.currentTarget.blur()
          }
        }}
        placeholder={placeholder}
        aria-label={placeholder.replace(/…$/, '')}
        autoComplete="off"
        spellCheck={false}
        className="h-7 min-w-0 flex-1 border-0 bg-transparent px-0 text-[12.5px] hover:border-0 focus:border-0 focus:ring-0 [&::-webkit-search-cancel-button]:hidden"
      />
      {(query || onSearchOpenChange) && (
        <IconButton
          size="xs"
          tooltip={query ? '清空搜索' : '关闭搜索'}
          tooltipSide="bottom"
          onClick={() => {
            if (!query) return onSearchOpenChange?.(false)
            onQueryChange('')
            inputRef.current?.focus()
          }}
          className="h-5 w-5"
        >
          <X />
        </IconButton>
      )}
    </div>
  )
}
