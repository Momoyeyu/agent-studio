import { createElement, type ReactNode } from 'react'

export const NODE_VIEW_SWITCHER_ROW_CLASS = 'flex shrink-0 items-center gap-1.5'

// The header action cluster is right-anchored, so the async git-diff button sits left of the view
// switcher: its arrival never shifts 对话/终端, 重启, or the node menu. Flex gap only applies
// between rendered children, so a null diffButton adds no extra spacing.
export const renderNodeViewSwitcherRow = ({
  diffButton,
  switcher,
}: {
  diffButton: ReactNode
  switcher: ReactNode
}) => createElement('div', { className: NODE_VIEW_SWITCHER_ROW_CLASS }, diffButton, switcher)
