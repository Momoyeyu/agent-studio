import { createElement, type ReactNode } from 'react'

export const NODE_VIEW_SWITCHER_ROW_CLASS = 'flex shrink-0 items-center gap-1.5'

export const renderNodeViewSwitcherRow = ({
  diffButton,
  switcher,
}: {
  diffButton: ReactNode
  switcher: ReactNode
}) => createElement('div', { className: NODE_VIEW_SWITCHER_ROW_CLASS }, diffButton, switcher)
