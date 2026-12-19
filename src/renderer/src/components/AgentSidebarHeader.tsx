import {
  ChevronsDownUp,
  ChevronsUpDown,
  ListFilter,
  Network,
  PanelLeftClose,
  Plus,
  Search,
  X,
} from 'lucide-react'
import { memo, type RefObject, useEffect } from 'react'
import { Badge, IconButton, Input } from '@/ui'
import { useImeCompositionGuard } from './use-ime-composition-guard.ts'

interface AgentSidebarHeaderProps {
  totalCount: number
  matchCount: number
  filterActive: boolean
  query: string
  onQueryChange: (query: string) => void
  searchOpen: boolean
  onSearchOpenChange: (open: boolean) => void
  searchInputRef: RefObject<HTMLInputElement | null>
  attentionOnly: boolean
  onToggleAttention: () => void
  allCollapsed: boolean
  hasParents: boolean
  onToggleAllCollapse: () => void
  onCollapseSidebar: () => void
  onRecruitTopLevel: () => void
  isMac: boolean
}

export const AgentSidebarHeader = memo(function AgentSidebarHeader({
  totalCount,
  matchCount,
  filterActive,
  query,
  onQueryChange,
  searchOpen,
  onSearchOpenChange,
  searchInputRef,
  attentionOnly,
  onToggleAttention,
  allCollapsed,
  hasParents,
  onToggleAllCollapse,
  onCollapseSidebar,
  onRecruitTopLevel,
  isMac,
}: AgentSidebarHeaderProps) {
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus()
  }, [searchOpen, searchInputRef])
  const ime = useImeCompositionGuard()
  useEffect(() => {
    if (!searchOpen) ime.reset()
  }, [searchOpen, ime])

  const searchShortcut = isMac ? '⌘⇧F' : 'Ctrl+Shift+F'
  const sidebarShortcut = isMac ? '⌘B' : 'Ctrl+Shift+B'

  return (
    <div className="sticky top-0 z-10 shrink-0 border-b border-line/60 bg-panel">
      <div className="flex items-center justify-between gap-1 px-2 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <IconButton
            size="xs"
            tooltip={`收起侧栏（${sidebarShortcut}）`}
            tooltipSide="bottom"
            onClick={onCollapseSidebar}
            className="-ml-0.5"
          >
            <PanelLeftClose />
          </IconButton>
          <span className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-muted select-none">
            <Network size={14} strokeWidth={1.75} className="text-faint" />
            Agents
            <Badge size="xs" mono>
              {filterActive ? `${matchCount}/${totalCount}` : totalCount}
            </Badge>
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton
            size="xs"
            tooltip="新建顶层 Agent"
            tooltipSide="bottom"
            onClick={onRecruitTopLevel}
          >
            <Plus />
          </IconButton>
          <IconButton
            size="xs"
            active={searchOpen}
            tooltip={`搜索 Agent（/ 或 ${searchShortcut}）`}
            tooltipSide="bottom"
            onClick={() => onSearchOpenChange(!searchOpen)}
          >
            <Search />
          </IconButton>
          <IconButton
            size="xs"
            active={attentionOnly}
            tooltip={attentionOnly ? '显示全部 Agent' : '仅看待处理（需决策 / 未读）'}
            tooltipSide="bottom"
            onClick={onToggleAttention}
          >
            <ListFilter />
          </IconButton>
          <IconButton
            size="xs"
            disabled={!hasParents}
            tooltip={allCollapsed ? '全部展开' : '全部折叠'}
            tooltipSide="bottom"
            onClick={onToggleAllCollapse}
          >
            {allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
          </IconButton>
        </div>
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
              placeholder="搜索名称 / 角色 / CLI…"
              aria-label="搜索 Agent"
              autoComplete="off"
              spellCheck={false}
              className="h-6 flex-1 border-0 bg-transparent px-0 text-[12.5px] hover:border-0 focus:border-0 focus:ring-0 [&::-webkit-search-cancel-button]:hidden"
            />
            {query && (
              <IconButton
                size="xs"
                tooltip="清空搜索"
                tooltipSide="bottom"
                onClick={() => {
                  onQueryChange('')
                  searchInputRef.current?.focus()
                }}
                className="h-5 w-5"
              >
                <X />
              </IconButton>
            )}
          </div>
        </div>
      )}
    </div>
  )
})
