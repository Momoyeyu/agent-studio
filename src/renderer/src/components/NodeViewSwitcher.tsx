import { GitCompareArrows } from 'lucide-react'
import { memo, useEffect, useRef } from 'react'
import { Button, cn, SegmentedControl } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { nodeViewShortcutLabel, useNodeView, useNodeViewShortcut } from '../node-view-store.ts'
import { renderNodeViewSwitcherRow } from '../node-view-switcher-layout.ts'
import { ensureDiffSummary, toggleDiffDrawer, useDiffStore } from '../store-diff.ts'
import {
  isPointerSwitchIntent,
  requestNodeViewFocus,
  type SwitcherInputIntent,
} from '../view-focus.ts'

const VIEW_OPTIONS = [
  { value: 'chat', label: '对话' },
  { value: 'terminal', label: '终端' },
]

export const NodeViewSwitcher = memo(function NodeViewSwitcher({ node }: { node: AgentNode }) {
  const { view, setView, toggleView } = useNodeView()
  const { open, summary } = useDiffStore(node.id)
  useNodeViewShortcut(Boolean(node.id), toggleView)
  const intentRef = useRef<SwitcherInputIntent>({ pointerDown: false, keyNavigated: false })

  useEffect(() => {
    ensureDiffSummary(node.id)
  }, [node.id])

  const hasChanges = summary ? summary.total_added + summary.total_deleted > 0 : false

  const diffButton = summary?.is_git_repo ? (
    <Button
      size="sm"
      variant="ghost"
      onClick={() => toggleDiffDrawer(node.id)}
      className={cn(
        'h-8 px-2 text-[12px] @max-[440px]:w-8 @max-[440px]:px-0',
        open && 'bg-fill-2 text-ink'
      )}
      aria-label="查看代码变更与批注"
      title="查看代码变更与批注"
    >
      <GitCompareArrows />
      <span className="@max-[720px]:hidden">变更</span>
      {summary.files.length > 0 && (
        <span className="@max-[440px]:hidden">{summary.files.length}</span>
      )}
      {hasChanges && (
        <span className="hidden font-mono text-[10.5px] @[700px]:inline">
          <span className="text-success">+{summary.total_added}</span>{' '}
          <span className="text-danger">-{summary.total_deleted}</span>
        </span>
      )}
    </Button>
  ) : null

  const switcher = (
    <div
      data-testid="view-mode-switcher"
      title={`切换对话 / 终端（${nodeViewShortcutLabel(api.platform)}）`}
      onPointerDownCapture={() => {
        intentRef.current = { pointerDown: true, keyNavigated: false }
      }}
      onKeyDownCapture={() => {
        intentRef.current = { pointerDown: false, keyNavigated: true }
      }}
    >
      <SegmentedControl
        size="sm"
        aria-label="节点视图"
        value={view}
        onChange={(value) => {
          const next = value === 'chat' ? 'chat' : 'terminal'
          const focusTargetView = isPointerSwitchIntent(intentRef.current)
          intentRef.current = { pointerDown: false, keyNavigated: false }
          void setView(next).catch(() => undefined)
          if (focusTargetView) requestNodeViewFocus(next)
        }}
        options={VIEW_OPTIONS}
      />
    </div>
  )

  return renderNodeViewSwitcherRow({ diffButton, switcher })
})
