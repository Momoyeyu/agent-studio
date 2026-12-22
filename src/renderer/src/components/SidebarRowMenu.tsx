import { Ellipsis } from 'lucide-react'
import type { ReactNode } from 'react'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
} from '@/ui'

interface RowAction {
  label: string
  icon: ReactNode
  danger?: boolean
  onSelect: () => void
}

export const SidebarRowMenu = ({
  label,
  actions,
  quickAction,
  children,
}: {
  label: string
  actions: RowAction[]
  quickAction?: ReactNode
  children: ReactNode
}) =>
  actions.length === 0 ? (
    children
  ) : (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div className="flex min-w-0 flex-1 items-center">
          {children}
          {quickAction ?? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  size="xs"
                  tooltip={label}
                  tooltipSide="right"
                  className="opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 data-[state=open]:opacity-100"
                >
                  <Ellipsis />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {actions.map(({ label: title, ...action }) => (
                  <DropdownMenuItem key={title} {...action}>
                    {title}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        {actions.map(({ label: title, ...action }) => (
          <ContextMenuItem key={title} {...action}>
            {title}
          </ContextMenuItem>
        ))}
      </ContextMenuContent>
    </ContextMenu>
  )
