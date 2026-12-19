import { describe, expect, it } from 'vitest'
import { createClaudeLineParser } from '../../src/kernel/chat-parser-claude.ts'
import type { ParsedChatItem } from '../../src/kernel/chat-parser-utils.ts'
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

describe('chat-echo reconciliation with parsed Claude <pasted_content>', () => {
  const toTimelineItem = (item: ParsedChatItem | undefined, seq: number): ChatTimelineItem => {
    if (!item) throw new Error('expected parsed chat item')
    return {
      id: item.sourceId,
      segment_id: 'seg-1',
      seq,
      kind: item.kind,
      created_at: item.created_at,
      text: item.text,
      truncated: item.truncated ?? false,
    }
  }

  const userLine = (uuid: string, content: unknown, timestamp: number) =>
    JSON.stringify({
      type: 'user',
      uuid,
      timestamp: new Date(timestamp).toISOString(),
      message: { role: 'user', content },
    })

  it('consumes single-send echoes in place from parsed string and array pasted blocks', () => {
    const parser = createClaudeLineParser()
    const original = 'BURST-4 code block:\n\nts\nconst x = 1\nexport default x'
    const echoes = [makeEcho('e1', original, BASE), makeEcho('e2', original, BASE + 10_000)]

    const stringParsed = parser(
      userLine(
        '11111111-1111-4111-8111-111111111111',
        `<pasted_content id="ad69">\n${original}\n</pasted_content id="ad69">`,
        BASE + 800
      )
    )
    expect(stringParsed).toHaveLength(1)
    const stringItem = toTimelineItem(stringParsed[0], 10)
    const step1 = reconcileChatEchoes(echoes, [stringItem], new Set(), BASE + 1_000)
    expect(step1.echoes.map((e) => e.local_id)).toEqual(['e2'])
    expect([...step1.matchedItemIds]).toEqual([stringItem.id])
    expect(step1.matchedKeys.get(stringItem.id)).toBe('e1')

    const arrayParsed = parser(
      userLine(
        '22222222-2222-4222-8222-222222222222',
        [
          {
            type: 'text',
            text: `<pasted_content id="ad70">\r\n${original.replace(/\n/g, '\r\n')}\r\n</pasted_content id="ad70">`,
          },
        ],
        BASE + 10_800
      )
    )
    expect(arrayParsed).toHaveLength(1)
    const arrayItem = toTimelineItem(arrayParsed[0], 12)
    const step2 = reconcileChatEchoes(
      step1.echoes,
      [stringItem, arrayItem],
      step1.matchedItemIds,
      BASE + 11_000,
      step1.matchedKeys
    )
    expect(step2.echoes).toEqual([])
    expect([...step2.matchedItemIds].sort()).toEqual([stringItem.id, arrayItem.id].sort())
    expect(step2.matchedKeys.get(arrayItem.id)).toBe('e2')
  })

  it('reconciles burst pasted echoes in FIFO order across queued and formal records with zero leftovers', () => {
    const parser = createClaudeLineParser()
    const m1 = 'BURST-1:\n\nconst a = 1'
    const m2 = '前缀\nconst b = 2\n后缀'
    const w1 = `<pasted_content id="b1">\n${m1}\n</pasted_content id="b1">`
    const w2 = `<pasted_content id="b2">\n${m2}\n</pasted_content id="b2">`
    const echoes = [
      makeEcho('e1', m1, BASE),
      makeEcho('e2', m2, BASE + 1_000),
      makeEcho('e3', m1, BASE + 2_000),
    ]

    const queued1 = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        id: 'q-burst-1',
        timestamp: new Date(BASE + 300).toISOString(),
        content: w1,
      })
    )
    const reply1 = parser(
      JSON.stringify({
        type: 'assistant',
        uuid: '33333333-3333-4333-8333-333333333333',
        timestamp: new Date(BASE + 700).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'QA-ACK: BURST-1:\n\nconst a = 1' }],
        },
      })
    )
    const batch1 = [toTimelineItem(queued1[0], 10), toTimelineItem(reply1[0], 11)]
    const step1 = reconcileChatEchoes(echoes, batch1, new Set(), BASE + 900)
    expect(step1.echoes.map((e) => e.local_id)).toEqual(['e2', 'e3'])
    expect(step1.matchedKeys.get('queue:q-burst-1')).toBe('e1')

    const step1b = reconcileChatEchoes(
      step1.echoes,
      batch1,
      step1.matchedItemIds,
      BASE + 1_100,
      step1.matchedKeys
    )
    expect(step1b.echoes.map((e) => e.local_id)).toEqual(['e2', 'e3'])

    expect(parser(userLine('44444444-4444-4444-8444-444444444444', w1, BASE + 1_200))).toEqual([])

    const queued2 = parser(
      JSON.stringify({
        type: 'attachment',
        uuid: '55555555-5555-4555-8555-555555555555',
        timestamp: new Date(BASE + 1_400).toISOString(),
        attachment: { type: 'queued_command', command: w2 },
      })
    )
    const batch2 = [...batch1, toTimelineItem(queued2[0], 12)]
    const step2 = reconcileChatEchoes(
      step1b.echoes,
      batch2,
      step1b.matchedItemIds,
      BASE + 1_600,
      step1b.matchedKeys
    )
    expect(step2.echoes.map((e) => e.local_id)).toEqual(['e3'])
    expect(step2.matchedKeys.get('queue:55555555-5555-4555-8555-555555555555')).toBe('e2')

    const formal3 = parser(userLine('66666666-6666-4666-8666-666666666666', w1, BASE + 2_400))
    expect(formal3).toHaveLength(1)
    const batch3 = [...batch2, toTimelineItem(formal3[0], 13)]
    const step3 = reconcileChatEchoes(
      step2.echoes,
      batch3,
      step2.matchedItemIds,
      BASE + 2_600,
      step2.matchedKeys
    )
    expect(step3.echoes).toEqual([])
    expect([...step3.matchedItemIds].sort()).toEqual(
      [
        'queue:q-burst-1',
        'queue:55555555-5555-4555-8555-555555555555',
        '66666666-6666-4666-8666-666666666666',
      ].sort()
    )
    expect(step3.matchedKeys.get('66666666-6666-4666-8666-666666666666')).toBe('e3')
  })
})
