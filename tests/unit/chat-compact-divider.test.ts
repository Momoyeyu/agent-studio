import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildChatEntries } from '../../src/renderer/src/components/chat/chat-node-messages.ts'
import {
  segmentDividerTitle,
  timelineDividerData,
} from '../../src/renderer/src/components/chat/chat-segment-divider.ts'
import type { ChatTimelineItem } from '../../src/shared/chat-types.ts'

const makeItem = (id: string, patch: Partial<ChatTimelineItem>): ChatTimelineItem => ({
  id,
  segment_id: 'seg-1',
  seq: 1,
  kind: 'system',
  created_at: null,
  text: '',
  ...patch,
})

describe('chat segment divider model', () => {
  it('maps compact, summary and lifecycle segments to their pill titles', () => {
    expect(segmentDividerTitle({ kind: 'compact' })).toBe('上下文已压缩')
    expect(segmentDividerTitle({ kind: 'summary' })).toBe('会话摘要')
    expect(segmentDividerTitle({ kind: 'clear' })).toBe('会话已清空，开始新对话')
    expect(
      segmentDividerTitle({ kind: 'handoff', preset_id: 'codex', from_preset_id: 'claude' })
    ).toBe('接力 · claude → codex')
    expect(segmentDividerTitle({ kind: 'resume', preset_id: 'claude' })).toBe('已恢复会话 · claude')
    expect(segmentDividerTitle({ kind: 'launch', preset_id: 'claude' })).toBe('会话开始 · claude')
  })

  it('exposes a note only when divider text is non-empty', () => {
    const pending = makeItem('d1', { divider: { kind: 'compact' }, text: '   ' })
    expect(timelineDividerData(pending)).toEqual({ kind: 'compact', note: null })

    const ready = makeItem('d2', { divider: { kind: 'compact' }, text: '1. Recap\n- item' })
    expect(timelineDividerData(ready)).toEqual({ kind: 'compact', note: '1. Recap\n- item' })

    const plain = makeItem('u1', { kind: 'user', text: 'hello' })
    expect(timelineDividerData(plain)).toBeNull()
  })

  it('keeps empty compact dividers as standalone entries that break process groups', () => {
    const entries = buildChatEntries([
      makeItem('t1', { kind: 'thinking', text: 'thinking', group_id: 'g1' }),
      makeItem('c1', { divider: { kind: 'compact' }, text: '' }),
      makeItem('t2', { kind: 'thinking', text: 'after', group_id: 'g2' }),
    ])
    expect(entries.map((e) => e.kind)).toEqual(['process', 'item', 'process'])
    const middle = entries[1]
    expect(middle?.kind === 'item' && middle.item.id).toBe('c1')
  })
})

describe('compact divider & light terminal surface contract', () => {
  const dividerSource = readFileSync(
    new URL('../../src/renderer/src/components/chat/ChatSegmentDivider.tsx', import.meta.url),
    'utf8'
  )
  const timelineSource = readFileSync(
    new URL('../../src/renderer/src/components/chat/ChatTimeline.tsx', import.meta.url),
    'utf8'
  )
  const cssSource = readFileSync(
    new URL('../../src/renderer/src/index.css', import.meta.url),
    'utf8'
  )

  it('renders the shared SegmentDivider with a disabled pill without note and a scrollable light card', () => {
    expect(dividerSource).toContain('disabled={!note}')
    expect(dividerSource).toContain('max-w-[720px]')
    expect(dividerSource).toContain('max-h-[320px]')
    expect(dividerSource).toContain('overflow-y-auto')
    expect(dividerSource).toContain('bg-fill-1')
    expect(dividerSource).toContain('text-[12.5px]')
    expect(dividerSource).toContain('text-muted')
    expect(timelineSource).toContain('timelineDividerData(item)')
  })

  it('overrides xterm viewport background with --as-bg-terminal in both themes', () => {
    expect(cssSource).toMatch(
      /\.xterm,\s*\.xterm:not\(\.allow-transparency\) \.xterm-viewport,\s*\.xterm \.xterm-viewport,\s*\.xterm \.xterm-screen\s*\{\s*background-color: var\(--as-bg-terminal\);\s*\}/
    )
    expect(cssSource).not.toContain('!important')
  })
})
