import { ArrowLeftRight, Eraser, FoldVertical, Play, RotateCw, Undo2 } from 'lucide-react'
import type { ChatSessionSegmentKind } from '../../../shared/chat-types.ts'

export const SESSION_KIND_ICONS: Record<ChatSessionSegmentKind, typeof Play> = {
  launch: Play,
  handoff: ArrowLeftRight,
  clear: Eraser,
  resume: RotateCw,
  return: Undo2,
  compact: FoldVertical,
}
