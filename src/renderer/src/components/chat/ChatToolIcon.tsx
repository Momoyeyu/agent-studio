import {
  Bot,
  Eye,
  Folder,
  Globe,
  ListChecks,
  Pencil,
  Plug,
  Search,
  SquareTerminal,
  Wrench,
} from 'lucide-react'
import { cn } from '@/ui'
import type { ChatToolIconName } from './chat-tool-meta.ts'

const ICONS = {
  eye: Eye,
  search: Search,
  folder: Folder,
  terminal: SquareTerminal,
  pencil: Pencil,
  globe: Globe,
  plug: Plug,
  bot: Bot,
  'list-checks': ListChecks,
  wrench: Wrench,
} as const

export const ChatToolIcon = ({
  name,
  size = 12,
  className,
}: {
  name: ChatToolIconName
  size?: number
  className?: string
}) => {
  const Icon = ICONS[name]
  return (
    <Icon size={size} strokeWidth={1.75} aria-hidden="true" className={cn('shrink-0', className)} />
  )
}
