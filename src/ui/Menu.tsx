import * as RadixContextMenu from '@radix-ui/react-context-menu'
import * as RadixDropdownMenu from '@radix-ui/react-dropdown-menu'
import type * as React from 'react'
import { cn } from './cn.ts'

const contentClasses =
  'z-[110] min-w-[196px] overflow-hidden rounded-[var(--as-radius-md)] border border-line bg-elevated p-1.5 text-ink shadow-popover outline-none motion-safe:data-[state=open]:animate-fade-in'

interface MenuItemExtraProps {
  danger?: boolean
  icon?: React.ReactNode
}

const itemClasses = (danger?: boolean, className?: string) =>
  cn(
    'group flex min-h-[34px] cursor-default items-center gap-2.5 rounded-[var(--as-radius-xs)] px-3 py-1.5 text-[13.5px] transition-colors outline-none select-none',
    'data-[disabled]:pointer-events-none data-[disabled]:opacity-45',
    danger
      ? 'text-danger data-[highlighted]:bg-danger-soft data-[highlighted]:text-danger'
      : 'text-ink data-[highlighted]:bg-selected data-[highlighted]:text-ink',
    className
  )

const MenuIcon = ({ icon, danger }: { icon?: React.ReactNode; danger?: boolean }) => {
  if (!icon) return null
  return (
    <span
      className={cn(
        'flex h-4 w-4 shrink-0 items-center justify-center [&_svg]:h-4 [&_svg]:w-4 [&_svg]:[stroke-width:1.75]',
        danger ? 'text-danger' : 'text-muted group-data-[highlighted]:text-ink'
      )}
    >
      {icon}
    </span>
  )
}

export const ContextMenu = RadixContextMenu.Root
export const ContextMenuTrigger = RadixContextMenu.Trigger

export interface ContextMenuContentProps extends RadixContextMenu.ContextMenuContentProps {
  ref?: React.Ref<HTMLDivElement>
}

export const ContextMenuContent = ({
  className,
  children,
  sideOffset = 4,
  ref,
  ...props
}: ContextMenuContentProps) => (
  <RadixContextMenu.Portal>
    <RadixContextMenu.Content
      {...props}
      ref={ref}
      sideOffset={sideOffset}
      className={cn(contentClasses, className)}
    >
      {children}
    </RadixContextMenu.Content>
  </RadixContextMenu.Portal>
)

export interface ContextMenuItemProps
  extends RadixContextMenu.ContextMenuItemProps,
    MenuItemExtraProps {
  ref?: React.Ref<HTMLDivElement>
}

export const ContextMenuItem = ({
  className,
  danger,
  icon,
  children,
  ref,
  ...props
}: ContextMenuItemProps) => (
  <RadixContextMenu.Item {...props} ref={ref} className={itemClasses(danger, className)}>
    <MenuIcon icon={icon} danger={danger} />
    <span className="truncate">{children}</span>
  </RadixContextMenu.Item>
)

export const ContextMenuSeparator = ({
  className,
  ...props
}: RadixContextMenu.ContextMenuSeparatorProps) => (
  <RadixContextMenu.Separator {...props} className={cn('my-1 h-px bg-line', className)} />
)

export const DropdownMenu = RadixDropdownMenu.Root
export const DropdownMenuTrigger = RadixDropdownMenu.Trigger

export interface DropdownMenuContentProps extends RadixDropdownMenu.DropdownMenuContentProps {
  ref?: React.Ref<HTMLDivElement>
}

export const DropdownMenuContent = ({
  className,
  children,
  sideOffset = 6,
  align = 'start',
  ref,
  ...props
}: DropdownMenuContentProps) => (
  <RadixDropdownMenu.Portal>
    <RadixDropdownMenu.Content
      {...props}
      ref={ref}
      align={align}
      sideOffset={sideOffset}
      className={cn(contentClasses, className)}
    >
      {children}
    </RadixDropdownMenu.Content>
  </RadixDropdownMenu.Portal>
)

export interface DropdownMenuItemProps
  extends RadixDropdownMenu.DropdownMenuItemProps,
    MenuItemExtraProps {
  ref?: React.Ref<HTMLDivElement>
}

export const DropdownMenuItem = ({
  className,
  danger,
  icon,
  children,
  ref,
  ...props
}: DropdownMenuItemProps) => (
  <RadixDropdownMenu.Item {...props} ref={ref} className={itemClasses(danger, className)}>
    <MenuIcon icon={icon} danger={danger} />
    <span className="truncate">{children}</span>
  </RadixDropdownMenu.Item>
)

export const DropdownMenuSeparator = ({
  className,
  ...props
}: RadixDropdownMenu.DropdownMenuSeparatorProps) => (
  <RadixDropdownMenu.Separator {...props} className={cn('my-1.5 h-px bg-line', className)} />
)

export const DropdownMenuLabel = ({
  className,
  ...props
}: RadixDropdownMenu.DropdownMenuLabelProps) => (
  <RadixDropdownMenu.Label
    {...props}
    className={cn('px-3 py-1.5 text-[12px] font-medium text-faint select-none', className)}
  />
)
