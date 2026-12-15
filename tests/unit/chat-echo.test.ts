import { describe, expect, it } from 'vitest'
import {
  ECHO_SYNC_TIMEOUT_MS,
  hashEchoText,
  type LocalChatEcho,
  normalizeEchoText,
  reconcileChatEchoes,
} from '../../src/renderer/src/components/chat/chat-echo.ts'
import type { ChatTimelineItem } from '../../src/shared/chat-types.ts'

const BASE = 1_800_000_000_000

const makeEcho = (localId: string, text: string, sentAt: number): LocalChatEcho => ({
  local_id: localId,
  text,
  sent_at: sentAt,
  status: 'sending',
})

const makeUserItem = (
  id: string,
  seq: number,
  text: string,
  createdAt: number | null,
  truncated = false
): ChatTimelineItem => ({
  id,
  segment_id: 'seg-1',
  seq,
  kind: 'user',
  created_at: createdAt,
  text,
  truncated,
})

describe('chat-echo FIFO reconciliation', () => {
  it('normalizes CRLF and hashes consistently', () => {
    expect(normalizeEchoText('  hello\r\nworld \n')).toBe('hello\nworld')
    expect(hashEchoText('hello\r\n')).toBe(hashEchoText('hello\n'))
    expect(hashEchoText('hello')).not.toBe(hashEchoText('world'))
  })

  it('replaces echoes in FIFO order without duplicating official items', () => {
    const echoes = [makeEcho('e1', '先改 A', BASE), makeEcho('e2', '再改 B', BASE + 1_000)]
    const items = [
      makeUserItem('u1', 10, '先改 A', BASE + 300),
      makeUserItem('u2', 12, '再改 B', BASE + 1_400),
    ]
    const result = reconcileChatEchoes(echoes, items, new Set(), BASE + 2_000)
    expect(result.echoes).toEqual([])
    expect([...result.matchedItemIds].sort()).toEqual(['u1', 'u2'])
  })

  it('never swallows the second of two identical consecutive messages', () => {
    const echoes = [makeEcho('e1', '继续', BASE), makeEcho('e2', '继续', BASE + 400)]
    const firstBatch = [
      makeUserItem('u1', 10, '继续', BASE + 500),
      {
        ...makeUserItem('a1', 11, '好的，继续处理', BASE + 900),
        kind: 'assistant' as const,
      },
    ]
    const step1 = reconcileChatEchoes(echoes, firstBatch, new Set(), BASE + 1_000)
    expect(step1.echoes.map((e) => e.local_id)).toEqual(['e2'])
    expect([...step1.matchedItemIds]).toEqual(['u1'])

    // Before u2 lands on disk, e2 must stay visible even if reconcile runs again.
    const step1b = reconcileChatEchoes(step1.echoes, firstBatch, step1.matchedItemIds, BASE + 1_200)
    expect(step1b.echoes.map((e) => e.local_id)).toEqual(['e2'])

    const secondBatch = [...firstBatch, makeUserItem('u2', 12, '继续', BASE + 1_500)]
    const step2 = reconcileChatEchoes(
      step1b.echoes,
      secondBatch,
      step1b.matchedItemIds,
      BASE + 2_000
    )
    expect(step2.echoes).toEqual([])
    expect([...step2.matchedItemIds].sort()).toEqual(['u1', 'u2'])
  })

  it('does not let an older already-matched item steal a newly sent identical echo', () => {
    const first = reconcileChatEchoes(
      [makeEcho('e1', '继续', BASE)],
      [makeUserItem('u1', 10, '继续', BASE + 200)],
      new Set(),
      BASE + 300
    )
    expect(first.echoes).toEqual([])

    // User sends a second "继续" within the 5s clock tolerance of u1.
    const second = reconcileChatEchoes(
      [makeEcho('e2', '继续', BASE + 600)],
      [makeUserItem('u1', 10, '继续', BASE + 200)],
      first.matchedItemIds,
      BASE + 700
    )
    expect(second.echoes.map((e) => e.local_id)).toEqual(['e2'])
    expect([...second.matchedItemIds]).toEqual(['u1'])
  })

  it('marks echoes as pending_sync after 15s and still merges them when disk catches up', () => {
    const echoes = [makeEcho('e1', '帮我跑一下测试', BASE)]
    const beforeTimeout = reconcileChatEchoes(
      echoes,
      [],
      new Set(),
      BASE + ECHO_SYNC_TIMEOUT_MS - 1
    )
    expect(beforeTimeout.echoes[0]?.status).toBe('sending')

    const afterTimeout = reconcileChatEchoes(
      beforeTimeout.echoes,
      [],
      beforeTimeout.matchedItemIds,
      BASE + ECHO_SYNC_TIMEOUT_MS
    )
    expect(afterTimeout.echoes[0]?.status).toBe('pending_sync')

    const lateItems = [makeUserItem('u1', 20, '帮我跑一下测试', BASE + 24_000)]
    const merged = reconcileChatEchoes(
      afterTimeout.echoes,
      lateItems,
      afterTimeout.matchedItemIds,
      BASE + 25_000
    )
    expect(merged.echoes).toEqual([])
    expect([...merged.matchedItemIds]).toEqual(['u1'])
  })

  it('respects timestamp tolerance, null timestamps, truncation, and unrelated text', () => {
    const echoes = [makeEcho('e1', 'Alpha', BASE), makeEcho('e2', 'Bravo', BASE + 1_000)]
    const tooOld = makeUserItem('u-old', 1, 'Alpha', BASE - 30_000)
    const unrelated = makeUserItem('u-other', 2, 'Charlie', BASE + 200)
    const nullTs = makeUserItem('u-null', 3, 'Bravo', null)

    const result = reconcileChatEchoes(echoes, [tooOld, unrelated, nullTs], new Set(), BASE + 2_000)
    expect(result.echoes.map((e) => e.local_id)).toEqual(['e1'])
    expect([...result.matchedItemIds]).toEqual(['u-null'])

    const longText = `${'x'.repeat(900)}-tail-marker`
    const truncatedEcho = [makeEcho('e3', longText, BASE + 5_000)]
    const truncatedItem = makeUserItem('u-trunc', 4, 'x'.repeat(900), BASE + 5_500, true)
    const truncResult = reconcileChatEchoes(truncatedEcho, [truncatedItem], new Set(), BASE + 6_000)
    expect(truncResult.echoes).toEqual([])
    expect([...truncResult.matchedItemIds]).toEqual(['u-trunc'])
  })
})
