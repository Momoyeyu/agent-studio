import type { ChatSessionSegmentKind, ChatTimelineItem } from '../../../../shared/chat-types.ts'

export type SegmentDividerKind = ChatSessionSegmentKind | 'summary'

export interface SegmentDividerData {
  kind: SegmentDividerKind
  preset_id?: string
  from_preset_id?: string | null
  note?: string | null
}

const withRoute = (title: string, ...presets: (string | null | undefined)[]): string => {
  const route = presets.filter(Boolean).join(' → ')
  return route ? `${title} · ${route}` : title
}

export const segmentDividerTitle = (segment: SegmentDividerData): string => {
  if (segment.kind === 'handoff') {
    const from = segment.from_preset_id ?? '上一会话'
    return `接力 · ${from} → ${segment.preset_id ?? ''}`
  }
  if (segment.kind === 'compact') return '上下文已压缩'
  if (segment.kind === 'summary') return '会话摘要'
  if (segment.kind === 'clear') return '会话已清空，开始新对话'
  if (segment.kind === 'resume') return `已恢复会话 · ${segment.preset_id ?? ''}`
  // A return leaves the later session (`from_preset_id`) for the one before the handoff.
  if (segment.kind === 'return') {
    return withRoute('已返回接力前的会话', segment.from_preset_id, segment.preset_id)
  }
  return `会话开始 · ${segment.preset_id ?? ''}`
}

export const timelineDividerData = (item: ChatTimelineItem): SegmentDividerData | null => {
  if (!item.divider) return null
  return { kind: item.divider.kind, note: item.text.trim() ? item.text : null }
}
