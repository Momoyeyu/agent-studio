import { afterEach, describe, expect, it } from 'vitest'
import { ChatNodeState } from '../../src/kernel/chat-node-state.ts'
import { parseClaudeLine } from '../../src/kernel/chat-parser-claude.ts'
import { parseCodexLine } from '../../src/kernel/chat-parser-codex.ts'
import { parseGeminiDocument } from '../../src/kernel/chat-parser-gemini.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import type { StudioService } from '../../src/kernel/service.ts'
import type { ChatSessionSegment } from '../../src/shared/chat-types.ts'

const TS = '2026-12-15T14:00:00.000Z'
const openDbs: StudioDb[] = []

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
})

const makeNodeState = (): ChatNodeState => {
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  return new ChatNodeState('n-1', 't-1', { db } as unknown as StudioService)
}

const makeSegment = (id: string, seq: number): ChatSessionSegment => ({
  id,
  node_id: 'n-1',
  task_id: 't-1',
  seq,
  kind: seq === 1 ? 'launch' : 'handoff',
  preset_id: 'claude',
  base_preset_id: null,
  session_id: `s-${seq}`,
  cwd: '/tmp',
  from_preset_id: null,
  note: null,
  started_at: Date.parse(TS),
  ended_at: null,
})

describe('CLI turn metadata', () => {
  it('marks Claude assistant text from stop_reason and upgrades late metadata', () => {
    const commentary = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: TS,
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'text', text: '我先看一下代码' }],
        },
      })
    )
    expect(commentary[0]).toMatchObject({ kind: 'assistant', turnRole: 'process' })

    const streaming = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        timestamp: TS,
        message: {
          role: 'assistant',
          stop_reason: null,
          content: [{ type: 'text', text: '最终结论' }],
        },
      })
    )
    expect(streaming[0]?.turnRole).toBeUndefined()

    const final = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        timestamp: TS,
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '最终结论' }],
        },
      })
    )
    expect(final[0]?.turnRole).toBe('final')

    const state = makeNodeState()
    const segment = makeSegment('seg-1', 1)
    state.appendParsed(segment, [...streaming, ...final])
    expect(state.items).toHaveLength(1)
    expect(state.items[0]?.turn_role).toBe('final')
  })

  it('marks Codex phase and promotes the preceding assistant message on task_complete', () => {
    const parse = parseCodexLine()
    const line = (type: string, payload: unknown) =>
      JSON.stringify({ timestamp: TS, type, payload })

    const commentary = parse(
      line('response_item', {
        type: 'message',
        id: 'm1',
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'output_text', text: '先跑一下测试' }],
      })
    )
    expect(commentary[0]?.turnRole).toBe('process')

    const final = parse(
      line('response_item', {
        type: 'message',
        id: 'm2',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: '测试通过' }],
      })
    )
    expect(final[0]?.turnRole).toBe('final')

    const legacy = parse(
      line('response_item', {
        type: 'message',
        id: 'm3',
        role: 'assistant',
        content: [{ type: 'output_text', text: '旧版 Codex 结论' }],
      })
    )
    expect(legacy[0]?.turnRole).toBeUndefined()
    const complete = parse(
      line('event_msg', { type: 'task_complete', last_agent_message: '旧版 Codex 结论' })
    )
    expect(complete[0]).toMatchObject({ sourceId: 'm3', turnRole: 'final' })

    parse(
      line('response_item', {
        type: 'message',
        id: 'm4',
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'output_text', text: '被中断的中间话' }],
      })
    )
    expect(parse(line('event_msg', { type: 'turn_aborted' }))).toEqual([])
    expect(parse(line('event_msg', { type: 'task_complete' }))).toEqual([])
  })

  it('marks the last text-bearing model message of each Gemini turn as final', () => {
    const parsed = parseGeminiDocument(
      JSON.stringify({
        messages: [
          { id: 'u1', type: 'user', content: '查一下并总结', timestamp: TS },
          {
            id: 'g1',
            type: 'gemini',
            content: '先搜索',
            timestamp: TS,
            toolCalls: [{ id: 'c1', name: 'grep', args: { pattern: 'foo' } }],
          },
          { id: 'g2', type: 'gemini', content: '第一轮结论', timestamp: TS },
          { id: 'u2', type: 'user', content: '再展开说说', timestamp: TS },
          { id: 'g3', type: 'gemini', content: '第二轮结论', timestamp: TS },
        ],
      })
    )
    const assistants = parsed.filter((p) => p.kind === 'assistant')
    expect(assistants.map((p) => [p.sourceId, p.turnRole])).toEqual([
      ['g1', 'process'],
      ['g2', 'final'],
      ['g3', 'final'],
    ])
  })

  it('converges Gemini roles across incremental document polls without stale final flags', () => {
    const state = makeNodeState()
    const segment = makeSegment('seg-1', 1)
    const midTurn = [
      { id: 'u1', type: 'user', content: '帮我改下配置', timestamp: TS },
      { id: 'g1', type: 'gemini', content: '我先看看当前配置', timestamp: TS },
      {
        id: 'g2',
        type: 'gemini',
        content: '',
        timestamp: TS,
        toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.json' } }],
      },
    ]
    state.appendParsed(segment, parseGeminiDocument(JSON.stringify({ messages: midTurn })))
    const g1 = state.items.find((i) => i.id.endsWith(':g1'))
    expect(g1?.turn_role).toBe('process')

    const completed = [
      ...midTurn,
      { id: 'g3', type: 'gemini', content: '已改好，改动如下', timestamp: TS },
    ]
    state.appendParsed(segment, parseGeminiDocument(JSON.stringify({ messages: completed })))
    const roles = state.items
      .filter((i) => i.kind === 'assistant')
      .map((i) => [i.id.split(':').pop(), i.turn_role])
    expect(roles).toEqual([
      ['g1', 'process'],
      ['g3', 'final'],
    ])
  })

  it('never carries step group ids across session segments', () => {
    const state = makeNodeState()
    const seg1 = makeSegment('seg-1', 1)
    const seg2 = makeSegment('seg-2', 2)
    state.appendParsed(seg1, [
      { sourceId: 't1', kind: 'tool_call', created_at: null, text: '', stepGroup: true },
    ])
    state.appendParsed(seg2, [
      { sourceId: 't2', kind: 'tool_call', created_at: null, text: '', stepGroup: true },
    ])
    expect(state.items[0]?.group_id).toBeTruthy()
    expect(state.items[1]?.group_id).toBeTruthy()
    expect(state.items[0]?.group_id).not.toBe(state.items[1]?.group_id)
    expect(state.items[1]?.group_id?.startsWith('seg-2:')).toBe(true)
  })
})
