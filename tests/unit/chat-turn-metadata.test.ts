import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ChatNodeState } from '../../src/kernel/chat-node-state.ts'
import { parseClaudeLine } from '../../src/kernel/chat-parser-claude.ts'
import { parseCodexLine } from '../../src/kernel/chat-parser-codex.ts'
import { parseGeminiDocument } from '../../src/kernel/chat-parser-gemini.ts'
import { parserForSegment } from '../../src/kernel/chat-parsers.ts'
import { TranscriptTailer } from '../../src/kernel/chat-tailer.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import type { StudioService } from '../../src/kernel/service.ts'
import type { ChatSessionSegment } from '../../src/shared/chat-types.ts'

const TS = '2026-12-15T14:00:00.000Z'
const openDbs: StudioDb[] = []
const tempDirs: string[] = []

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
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
          content: [{ type: 'text', text: '正在逐字生成结论…' }],
        },
      })
    )
    expect(streaming[0]?.turnRole).toBeUndefined()

    const finalText = '正在逐字生成结论…\n\n完整结论已输出。'
    const final = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        timestamp: TS,
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: finalText }],
        },
      })
    )
    expect(final[0]?.turnRole).toBe('final')

    const state = makeNodeState()
    const segment = makeSegment('seg-1', 1)
    state.appendParsed(segment, streaming)
    expect(state.items[0]?.text).toBe('正在逐字生成结论…')
    state.appendParsed(segment, final)
    expect(state.items).toHaveLength(1)
    expect(state.items[0]?.turn_role).toBe('final')
    expect(state.items[0]?.text).toBe(finalText)
    expect(state.pendingIds.size).toBe(1)
    expect(state.pending[0]?.text).toBe(finalText)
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

  it('re-emits Gemini whole-doc items when text grows while turn_role stays final', () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-gemini-tail-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'session.json')
    const writeDoc = (content: string) => {
      writeFileSync(
        filePath,
        JSON.stringify({
          messages: [
            { id: 'u1', type: 'user', content: '总结一下', timestamp: TS },
            { id: 'g1', type: 'gemini', content, timestamp: TS },
          ],
        })
      )
    }
    writeDoc('正在整理')
    const tailer = new TranscriptTailer(
      { path: filePath, realPath: filePath, stat: statSync(filePath) },
      parserForSegment('gemini', null),
      0
    )
    const state = makeNodeState()
    const segment = makeSegment('seg-1', 1)
    state.appendParsed(segment, tailer.readIncrement().items)
    expect(state.items.find((i) => i.id.endsWith(':g1'))?.turn_role).toBe('final')

    writeDoc('正在整理：完整总结已输出。')
    const second = tailer.readIncrement().items
    tailer.close()
    expect(second.map((i) => i.sourceId)).toEqual(['g1'])
    state.appendParsed(segment, second)
    const g1 = state.items.find((i) => i.id.endsWith(':g1'))
    expect(g1?.turn_role).toBe('final')
    expect(g1?.text).toBe('正在整理：完整总结已输出。')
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
