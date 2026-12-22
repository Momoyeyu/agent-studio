import type { ChatSessionSegment } from '../shared/types.ts'

/** System line announcing a segment that starts while the timeline is live. */
export const segmentStartText = (segment: ChatSessionSegment): string => {
  if (segment.kind === 'handoff') {
    const from = segment.from_preset_id ? `从 ${segment.from_preset_id} ` : ''
    return `${from}接力至 ${segment.preset_id}${segment.note ? `（${segment.note}）` : ''}`
  }
  if (segment.kind === 'clear') return '已开启新会话（/clear）'
  if (segment.kind === 'resume') return '已恢复会话'
  if (segment.kind === 'return') return '已返回接力前的会话'
  return `已启动 ${segment.preset_id}`
}
