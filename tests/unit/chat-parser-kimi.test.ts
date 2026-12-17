import { describe, expect, it } from 'vitest'
import { BranchInvalidationTracker } from '../../src/kernel/chat-invalidation.ts'
import { createKimiLineParser } from '../../src/kernel/chat-parser-kimi.ts'
import type { ParsedChatItem } from '../../src/kernel/chat-parser-utils.ts'
import type { ChatSessionSegment, ChatTimelineItem } from '../../src/shared/types.ts'

const T0 = 1_765_900_000_000

const runLines = (lines: unknown[]): ParsedChatItem[] => {
  const parse = createKimiLineParser()
  return lines.flatMap((line) => parse(JSON.stringify(line)))
}

const segment: ChatSessionSegment = {
  id: 'seg-1',
  node_id: 'n-test01',
  task_id: 't-test01',
  seq: 1,
  kind: 'launch',
  preset_id: 'kimi',
  base_preset_id: null,
  session_id: '11111111-2222-4333-8444-555555555555',
  cwd: '/tmp/proj',
  from_preset_id: null,
  note: null,
  started_at: T0,
  ended_at: null,
}

describe('Kimi Code 2.x wire.jsonl parser', () => {
  it('classifies prompt, thinking, text, tool calls/results, compaction and turn completion', () => {
    const items = runLines([
      { type: 'metadata', version: 2 },
      { type: 'llm.request', messages: ['secret'] },
      {
        type: 'turn.prompt',
        time: T0,
        turnId: 'turn-1',
        agentId: 'main',
        input: [{ type: 'text', text: '请检查构建' }],
        origin: { kind: 'user' },
      },
      {
        type: 'context.append_loop_event',
        time: T0 + 1,
        event: { type: 'content.part', part: { type: 'think', think: '先看脚本' } },
      },
      {
        type: 'context.append_loop_event',
        time: T0 + 2,
        event: {
          type: 'tool.call',
          toolCallId: 'call-1',
          name: 'Bash',
          args: { command: 'pnpm build' },
        },
      },
      {
        type: 'context.append_loop_event',
        time: T0 + 3,
        event: {
          type: 'tool.result',
          toolCallId: 'call-1',
          result: { output: 'ok', isError: false },
        },
      },
      {
        type: 'context.append_loop_event',
        time: T0 + 4,
        event: { type: 'content.part', part: { type: 'text', text: '构建通过' } },
      },
      { type: 'turn.ended', time: T0 + 5 },
    ])

    expect(items.map((i) => i.kind)).toEqual([
      'user',
      'thinking',
      'tool_call',
      'tool_call',
      'assistant',
      'assistant',
    ])
    expect(items[0]).toMatchObject({ text: '请检查构建', turnId: 'turn-1' })
    expect(items[2]?.tool).toMatchObject({ name: 'Bash', status: 'running' })
    expect(items[3]).toMatchObject({ isToolResult: true, toolUseId: 'call-1' })
    expect(items[3]?.tool).toMatchObject({ status: 'done', output_tail: 'ok' })
    expect(items[4]).toMatchObject({ turnRole: 'process' })
    expect(items[5]).toMatchObject({ text: '构建通过', turnRole: 'final' })
  })

  it('skips non-human origins, dedupes timestamped append_message, and redacts image data', () => {
    const base64 = 'data:image/png;base64,SECRET_KIMI_BLOB'
    const items = runLines([
      {
        type: 'turn.prompt',
        time: T0,
        turnId: 't-img',
        input: [
          { type: 'text', text: `看图 ${base64}` },
          { type: 'image', blob: 'SECRET_RAW' },
        ],
        origin: { kind: 'user' },
      },
      {
        type: 'turn.prompt',
        time: T0 + 1,
        input: [{ type: 'text', text: 'hidden injection' }],
        origin: { kind: 'injection' },
      },
      {
        type: 'turn.prompt',
        time: T0 + 1,
        input: [{ type: 'text', text: 'hidden skill body' }],
        origin: { kind: 'skill_activation', trigger: 'auto' },
      },
      {
        type: 'context.append_message',
        time: T0 + 2,
        message: { role: 'user', content: 'dup', origin: { kind: 'user' } },
      },
      {
        type: 'context.append_message',
        time: 0,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '迁移历史回复' }],
        },
      },
    ])
    expect(items).toHaveLength(2)
    expect(items[0]?.text).toBe('看图 [图片]\n\n[图片]')
    expect(items[1]?.text).toBe('迁移历史回复')
    expect(JSON.stringify(items)).not.toContain('SECRET_KIMI_BLOB')
    expect(JSON.stringify(items)).not.toContain('SECRET_RAW')
  })

  it('folds imported_conversation into a compact summary divider and preserves trailing prompt', () => {
    const items = runLines([
      {
        type: 'turn.prompt',
        time: T0,
        turnId: 't-import',
        input: [
          {
            type: 'text',
            text: '<imported_conversation>\n<system-reminder>internal</system-reminder>\nSummary:\n- 已完成内核扩展\n</imported_conversation>\n继续完成测试',
          },
        ],
        origin: { kind: 'user' },
      },
    ])
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      kind: 'system',
      divider: { kind: 'compact' },
      text: '- 已完成内核扩展',
    })
    expect(items[1]).toMatchObject({ kind: 'user', text: '继续完成测试' })
  })

  it('pairs interaction request/resolved, marks aborted turns, and emits undo/switch invalidations', () => {
    const items = runLines([
      {
        type: 'turn.prompt',
        time: T0,
        turnId: 't-a',
        agentId: 'main',
        input: [{ type: 'text', text: '第一问' }],
        origin: { kind: 'user' },
      },
      {
        type: 'interaction.request',
        time: T0 + 1,
        payload: { id: 'req-1', action: 'run_command', description: '允许执行 pnpm build' },
      },
      {
        type: 'interaction.resolved',
        time: T0 + 2,
        payload: { request_id: 'req-1', response: 'approve' },
      },
      {
        type: 'context.apply_compaction',
        time: T0 + 3,
        payload: { summary: 'Summary:\n- 前序摘要' },
      },
      { type: 'turn.aborted', time: T0 + 4 },
      { type: 'context.undone', time: T0 + 5, payload: { turnIds: ['t-a'] } },
      {
        type: 'turn.prompt',
        time: T0 + 6,
        turnId: 't-b',
        agentId: 'planner',
        input: [{ type: 'text', text: '子代理任务' }],
        origin: { kind: 'user' },
      },
      {
        type: 'agent.switched',
        time: T0 + 7,
        payload: { from: 'planner', to: 'coder' },
      },
    ])
    const approval = items.find((i) => i.tool?.name === 'Approval')
    expect(approval?.tool?.status).toBe('running')
    const resolved = items.find((i) => i.isToolResult && i.toolUseId === 'req-1')
    expect(resolved?.tool?.status).toBe('done')
    expect(items.some((i) => i.divider?.kind === 'compact' && i.text === '- 前序摘要')).toBe(true)
    expect(items.some((i) => i.text === '本轮已中断')).toBe(true)
    expect(items.find((i) => i.invalidate?.reason === 'undo')?.invalidate?.turnIds).toEqual(['t-a'])
    const sw = items.find((i) => i.invalidate?.reason === 'switch')
    expect(sw).toMatchObject({ text: '已切换 Agent：coder', invalidate: { turnIds: ['t-b'] } })
  })
})

describe('legacy kimi-cli envelopes and context.jsonl', () => {
  it('parses PascalCase wire envelopes and role-based context lines', () => {
    const items = runLines([
      {
        timestamp: 1765900000,
        message: { type: 'TurnBegin', payload: { user_input: '旧版提问' } },
      },
      {
        timestamp: 1765900001,
        message: { type: 'ContentPart', payload: { type: 'think', think: '旧版思考' } },
      },
      {
        timestamp: 1765900002,
        message: {
          type: 'ToolCall',
          payload: { id: 'legacy-1', function: { name: 'Read', arguments: '{"path":"/tmp/a"}' } },
        },
      },
      {
        timestamp: 1765900003,
        message: {
          type: 'ToolResult',
          payload: { tool_call_id: 'legacy-1', return_value: { is_error: true, output: 'boom' } },
        },
      },
      {
        timestamp: 1765900004,
        message: { type: 'ContentPart', payload: { type: 'text', text: '读取失败' } },
      },
      { timestamp: 1765900005, message: { type: 'TurnEnd', payload: {} } },
      { role: 'user', content: '来自 context.jsonl 的用户输入' },
      { role: 'tool', tool_call_id: 'legacy-2', content: [{ type: 'text', text: 'ctx tool out' }] },
    ])
    expect(items[0]).toMatchObject({ kind: 'user', text: '旧版提问' })
    expect(items[1]).toMatchObject({ kind: 'thinking', text: '旧版思考' })
    expect(items[3]).toMatchObject({ isToolResult: true, toolUseId: 'legacy-1' })
    expect(items[3]?.tool).toMatchObject({ status: 'error', output_tail: 'boom' })
    expect(items[5]).toMatchObject({ kind: 'assistant', text: '读取失败', turnRole: 'final' })
    expect(items[6]).toMatchObject({ kind: 'user', text: '来自 context.jsonl 的用户输入' })
    expect(items[7]).toMatchObject({ isToolResult: true, toolUseId: 'legacy-2' })
  })
})

describe('BranchInvalidationTracker', () => {
  it('prunes undone turns within a window and across older history windows', () => {
    const tracker = new BranchInvalidationTracker()
    const items = runLines([
      { type: 'turn.prompt', time: T0, turnId: 't1', input: [{ type: 'text', text: 'keep-1' }] },
      {
        type: 'turn.prompt',
        time: T0 + 1,
        turnId: 't2',
        input: [{ type: 'text', text: 'drop-2' }],
      },
      {
        type: 'context.append_loop_event',
        time: T0 + 2,
        event: { type: 'content.part', part: { type: 'text', text: 'drop-2-reply' } },
      },
      {
        type: 'turn.prompt',
        time: T0 + 3,
        turnId: 't3',
        input: [{ type: 'text', text: 'drop-3' }],
      },
      { type: 'context.undo', time: T0 + 4, payload: { turnIds: ['t2', 't3'] } },
      {
        type: 'turn.prompt',
        time: T0 + 5,
        turnId: 't4',
        input: [{ type: 'text', text: 'keep-4' }],
      },
    ])
    const newer = tracker.pruneWindow(segment.id, items.slice(2))
    expect(newer.map((i) => i.text)).toEqual(['已撤回失效分支的对话', 'keep-4'])
    const older = tracker.pruneWindow(segment.id, items.slice(0, 2))
    expect(older.map((i) => i.text)).toEqual(['keep-1'])
  })

  it('collapses live stale items into one notice plus cleared tombstones and drops late lines', () => {
    const tracker = new BranchInvalidationTracker()
    const parsed = runLines([
      {
        type: 'turn.prompt',
        time: T0,
        turnId: 'live-1',
        input: [{ type: 'text', text: '撤回我' }],
      },
      {
        type: 'context.append_loop_event',
        time: T0 + 1,
        event: { type: 'tool.call', toolCallId: 'c-live', name: 'Bash', args: { command: 'ls' } },
      },
    ])
    const materialized: ChatTimelineItem[] = parsed.map((p, i) => {
      const item: ChatTimelineItem = {
        id: `seg-1:${p.sourceId}`,
        segment_id: segment.id,
        seq: 10 + i,
        kind: p.kind,
        created_at: p.created_at,
        text: p.text,
        ...(p.tool ? { tool: { ...p.tool } } : {}),
      }
      tracker.noteMaterialized(segment.id, item, p)
      return item
    })
    const toolMap = new Map<string, ChatTimelineItem>()
    const toolItem = materialized[1] ?? materialized[0]
    if (toolItem) toolMap.set('c-live', toolItem)
    const enqueued: ChatTimelineItem[] = []
    const [notice, late] = runLines([
      { type: 'context.undone', time: T0 + 2, payload: { count: 1 } },
      {
        type: 'context.append_loop_event',
        time: T0 + 3,
        turnId: 'live-1',
        event: { type: 'content.part', part: { type: 'text', text: '迟到内容' } },
      },
    ])
    const handled =
      notice !== undefined &&
      tracker.applyLive(segment, notice, materialized, toolMap, (it) => enqueued.push(it))
    expect(handled).toBe(true)
    expect(materialized[0]).toMatchObject({ kind: 'system', text: '已撤回失效分支的对话' })
    expect(materialized[1]).toMatchObject({ kind: 'system', text: '' })
    expect(materialized[1]?.tool).toBeUndefined()
    expect(toolMap.size).toBe(0)
    expect(enqueued).toHaveLength(2)
    expect(late && tracker.isInvalidated(segment.id, { ...late, turnId: 'live-1' })).toBe(true)
  })
})
