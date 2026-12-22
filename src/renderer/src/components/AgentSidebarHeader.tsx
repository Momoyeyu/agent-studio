import { FolderPlus, Plus, Search, X } from 'lucide-react'
import { memo, type RefObject, useEffect } from 'react'
import { Button, IconButton, Input } from '@/ui'
import { useImeCompositionGuard } from './use-ime-composition-guard.ts'

interface AgentSidebarHeaderProps {
  query: string
  onQueryChange: (query: string) => void
  searchOpen: boolean
  onSearchOpenChange: (open: boolean) => void
  searchInputRef: RefObject<HTMLInputElement | null>
  onNewTask: () => void
  onNewProject: () => void
}

export const AgentSidebarHeader = memo(function AgentSidebarHeader({
  query,
  onQueryChange,
  searchOpen,
  onSearchOpenChange,
  searchInputRef,
  onNewTask,
  onNewProject,
}: AgentSidebarHeaderProps) {
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus()
  }, [searchOpen, searchInputRef])
  const ime = useImeCompositionGuard()
  useEffect(() => {
    if (!searchOpen) ime.reset()
  }, [searchOpen, ime])

  return (
    <div className="shrink-0">
      <div className="flex items-center gap-1 px-2 pt-2 pb-1.5">
        <Button
          variant="ghost"
          size="sm"
          onClick={onNewTask}
          className="h-9 min-w-0 flex-1 justify-start gap-2 px-2.5 text-[13.5px] text-ink"
        >
          <Plus /> 新建任务
        </Button>
        <IconButton size="sm" tooltip="新建项目" tooltipSide="bottom" onClick={onNewProject}>
          <FolderPlus />
        </IconButton>
      </div>
      {searchOpen && (
        <div className="px-2 pb-2">
          <div className="flex h-7 items-center gap-1.5 rounded-[var(--as-radius-xs)] border border-line bg-app px-2 transition-colors focus-within:border-accent">
            <Search
              size={13}
              strokeWidth={1.75}
              aria-hidden="true"
              className="shrink-0 text-faint"
            />
            <Input
              ref={searchInputRef}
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
                  onSearchOpenChange(false)
                  event.currentTarget.blur()
                }
              }}
              placeholder="搜索项目、任务或 Agent…"
              aria-label="搜索项目、任务或 Agent"
              autoComplete="off"
              spellCheck={false}
              className="h-6 min-w-0 flex-1 border-0 bg-transparent px-0 text-[12.5px] hover:border-0 focus:border-0 focus:ring-0 [&::-webkit-search-cancel-button]:hidden"
            />
            <IconButton
              size="xs"
              tooltip={query ? '清空搜索' : '关闭搜索'}
              tooltipSide="bottom"
              onClick={() => {
                if (!query) return onSearchOpenChange(false)
                onQueryChange('')
                searchInputRef.current?.focus()
              }}
              className="h-5 w-5"
            >
              <X />
            </IconButton>
          </div>
        </div>
      )}
    </div>
  )
})
