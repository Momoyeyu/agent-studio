import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatNodeState } from '../../src/kernel/chat-node-state.ts'
import { parseClaudeLine } from '../../src/kernel/chat-parser-claude.ts'
import { parseCodexLine } from '../../src/kernel/chat-parser-codex.ts'
import { parseGeminiLine } from '../../src/kernel/chat-parser-gemini.ts'
import {
  cleanUserText,
  createToolCall,
  parseOutgoingStudioCommand,
} from '../../src/kernel/chat-parser-utils.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { ensureNodeSessionSegment } from '../../src/kernel/db-session-segments.ts'
import type { StudioService } from '../../src/kernel/service.ts'

const TS = '2026-12-15T12:00:00.000Z'
const openDbs: StudioDb[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const db of openDbs.splice(0)) db.close()
})

const envelope = (from: string, fromId: string, kind: string, body: string) =>
  `<studio-message from="${from}" from_id="${fromId}" kind="${kind}">\n${body}\n</studio-message>\n[studio] Reply via studio send.`

describe('incoming node deliveries', () => {
  it('extracts sender metadata and preserves multi-line Markdown bodies', () => {
    const body = '## 构建失败\n\n- 检查 `src/kernel/db.ts`\n- **优先修复**'
    const cleaned = cleanUserText(envelope('Boss', 'n-boss01', 'report', body))
    expect(cleaned?.kind).toBe('system')
    expect(cleaned?.text).toContain('消息投递（Boss）：')
    expect(cleaned?.deliveries).toEqual([
      { from: 'Boss', from_id: 'n-boss01', kind: 'report', body },
    ])
  })

  it('handles multiple queued envelopes inside a single user turn', () => {
    const raw = `${envelope('Boss', 'n-boss01', 'send', '第一条')}\n${envelope('QA-Lead', 'n-qa0001', 'send', '第二条')}`
    const items = parseClaudeLine(
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: TS,
        message: { role: 'user', content: raw },
      })
    )
    expect(items).toHaveLength(1)
    expect(items[0]?.deliveries).toHaveLength(2)
    expect(items[0]?.deliveries?.map((d) => d.from)).toEqual(['Boss', 'QA-Lead'])
  })

  it('extracts deliveries from Codex response_item and event_msg user records', () => {
    const text = envelope('UI-Dev', 'n-ui0001', 'send', '已提交 PR')
    const parser = parseCodexLine()
    const responseItems = parser(
      JSON.stringify({
        type: 'response_item',
        timestamp: TS,
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      })
    )
    expect(responseItems[0]?.deliveries?.[0]).toMatchObject({ from: 'UI-Dev', kind: 'send' })

    const eventItems = parser(
      JSON.stringify({
        type: 'event_msg',
        timestamp: TS,
        payload: { type: 'user_message', message: envelope('Boss', 'n-boss01', 'send', '收到') },
      })
    )
    expect(eventItems[0]?.deliveries?.[0]).toMatchObject({ from: 'Boss', from_id: 'n-boss01' })
  })

  it('extracts deliveries from Gemini user records while leaving human input untouched', () => {
    const items = parseGeminiLine(
      JSON.stringify({
        type: 'user',
        id: 'g1',
        timestamp: TS,
        message: { role: 'user', content: envelope('Kernel-Dev', 'n-ker001', 'report', '完成') },
      })
    )
    expect(items[0]?.deliveries?.[0]).toMatchObject({ from: 'Kernel-Dev', kind: 'report' })

    const human = parseGeminiLine(
      JSON.stringify({
        type: 'user',
        id: 'g2',
        timestamp: TS,
        message: { role: 'user', content: '你好' },
      })
    )
    expect(human[0]?.kind).toBe('user')
    expect(human[0]?.deliveries).toBeUndefined()
  })
})

describe('outgoing studio commands', () => {
  it('detects studio send/report commands and ignores --user or unrelated text', () => {
    expect(parseOutgoingStudioCommand("studio send n-boss01 --stdin <<'EOF'\nhi\nEOF")).toEqual({
      kind: 'send',
      target: 'n-boss01',
    })
    expect(parseOutgoingStudioCommand('cd /tmp && studio send Boss -m "hello"')).toEqual({
      kind: 'send',
      target: 'Boss',
    })
    expect(parseOutgoingStudioCommand('export FOO=1\nstudio report --stdin')).toEqual({
      kind: 'report',
      target: null,
    })
    expect(parseOutgoingStudioCommand('studio report "普通正文"')).toEqual({
      kind: 'report',
      target: null,
    })
    expect(parseOutgoingStudioCommand('studio report "a | b" --to "QA Lead"')).toEqual({
      kind: 'report',
      target: 'QA Lead',
    })
    expect(parseOutgoingStudioCommand('studio report --to=@Boss --stdin')).toEqual({
      kind: 'report',
      target: '@Boss',
    })
    expect(parseOutgoingStudioCommand('studio report --user --stdin')).toBeNull()
    expect(parseOutgoingStudioCommand('echo "studio send Boss -m hi"')).toBeNull()
    expect(parseOutgoingStudioCommand('pnpm test')).toBeNull()
  })

  it('attaches outgoing hints to tool calls for string and argv-array commands', () => {
    const strItem = createToolCall(
      't1',
      'Bash',
      { command: 'studio send Boss --stdin' },
      Date.parse(TS)
    )
    expect(strItem.outgoingHint).toEqual({ kind: 'send', target: 'Boss' })

    const argvItem = createToolCall(
      't2',
      'shell',
      { command: ['bash', '-lc', 'studio report --stdin'] },
      Date.parse(TS)
    )
    expect(argvItem.outgoingHint).toEqual({ kind: 'report', target: null })
  })
})

const createOutgoingHarness = () => {
  vi.setSystemTime(Date.parse(TS))
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  const project = db.createProject({ name: 'p', root_dir: '/tmp' })
  db.db
    .prepare(
      "INSERT INTO tasks (id, project_id, name, root_node_id, created_at, updated_at) VALUES ('t-1', ?, 't', 'n-boss01', 1, 1)"
    )
    .run(project.id)
  const baseNode = {
    task_id: 't-1',
    parent_id: null,
    name: 'Boss',
    role: 'leader' as const,
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'bypassPermissions' as const,
    startup_command: null,
    status: 'idle' as const,
    last_active_at: Date.parse(TS),
    session_id: null,
    exit_code: null,
    cwd: '/tmp',
    worktree_path: null,
    worktree_branch: null,
    worktree_base: null,
    worktree_managed: false,
  }
  db.createNode({ ...baseNode, id: 'n-boss01' })
  db.createNode({
    ...baseNode,
    id: 'n-dev001',
    parent_id: 'n-boss01',
    name: 'Dev-Lead',
    role: 'worker',
  })

  const service = { db } as unknown as StudioService
  const state = new ChatNodeState('n-dev001', 't-1', service)
  const segment = ensureNodeSessionSegment(db.db, db.getNode('n-dev001')!)

  const toolTime = Date.parse(TS)
  const addNode = (id: string, name: string) =>
    db.createNode({ ...baseNode, id, name, parent_id: 'n-boss01', role: 'worker' })
  const send = (to: string, kind: 'send' | 'report', body: string, offset = 0) => {
    const message = db.insertMessage({
      task_id: 't-1',
      from_node_id: 'n-dev001',
      to_node_id: to,
      kind,
      body,
    })
    db.db
      .prepare('UPDATE messages SET created_at = ? WHERE id = ?')
      .run(toolTime + offset, message.id)
    return message
  }
  const tool = (id: string, command: string) => {
    state.appendParsed(segment, [createToolCall(id, 'Bash', { command }, toolTime)])
    return state.items.at(-1)!
  }
  return { db, state, segment, toolTime, addNode, send, tool }
}

describe('ChatNodeState outgoing delivery matching', () => {
  it('resolves message rows inserted shortly after tool_use and tracks delivery updates', () => {
    const { db, state, segment, toolTime, send } = createOutgoingHarness()
    const parsed = createToolCall('call-1', 'Bash', { command: 'studio report --stdin' }, toolTime)
    state.appendParsed(segment, [parsed])
    const item = state.items[0]
    expect(item?.outgoing).toMatchObject({
      message_id: null,
      to: '上级',
      kind: 'report',
      delivery: null,
    })

    const msg = send('n-boss01', 'report', '## 进展\n\n全部通过。')
    expect(state.refreshOutgoingDeliveries()).toBe(true)
    expect(item?.outgoing).toEqual({
      message_id: msg.id,
      to: 'Boss',
      to_id: 'n-boss01',
      kind: 'report',
      body: '## 进展\n\n全部通过。',
      delivery: 'pending',
    })
    expect(state.pendingIds.has(item!.id)).toBe(true)

    db.setMessageDelivery(msg.id, 'delivered')
    expect(state.refreshOutgoingDeliveries()).toBe(true)
    expect(item?.outgoing?.delivery).toBe('delivered')
    expect(state.refreshOutgoingDeliveries()).toBe(false)
  })

  it('constrains send and report hints to the unique target ID or parent', () => {
    const { db, state, addNode, send, tool } = createOutgoingHarness()
    addNode('n-aa0001', 'A')
    addNode('n-bb0001', 'B')
    const wrong = send('n-aa0001', 'send', 'wrong recipient', -2000)
    db.setMessageDelivery(wrong.id, 'failed')
    const right = send('n-bb0001', 'send', 'right recipient')
    db.setMessageDelivery(right.id, 'delivered')
    const sent = tool('b', 'studio send @B --stdin')
    expect(state.refreshOutgoingDeliveries()).toBe(true)
    expect(sent.outgoing).toMatchObject({
      message_id: right.id,
      to_id: 'n-bb0001',
      body: 'right recipient',
      delivery: 'delivered',
    })

    const explicit = send('n-aa0001', 'report', 'explicit report', -1000)
    const parent = send('n-boss01', 'report', 'parent report')
    const parentTool = tool('parent', 'studio report "report body"')
    const explicitTool = tool('explicit', 'studio report --to n-aa0001 --stdin')
    state.refreshOutgoingDeliveries()
    expect(parentTool.outgoing?.message_id).toBe(parent.id)
    expect(explicitTool.outgoing?.message_id).toBe(explicit.id)
  })

  it.each([
    'send',
    'report',
  ] as const)('recovers a preserved %s by explicit deleted node ID on cold replay', (kind) => {
    const { db, state, addNode, send, tool } = createOutgoingHarness()
    const target = 'n-acab1234'
    addNode(target, 'Departed')
    const msg = send(target, kind, 'kept in task history')
    db.setMessageDelivery(msg.id, 'delivered')
    db.deleteNode(target)
    const item = tool(
      'history',
      kind === 'send' ? `studio send @${target} --stdin` : `studio report --to ${target} --stdin`
    )
    expect(state.refreshOutgoingDeliveries()).toBe(true)
    expect(item.outgoing).toMatchObject({
      message_id: msg.id,
      to_id: target,
      body: 'kept in task history',
      delivery: 'delivered',
    })
  })

  it('does not attach a later namesake’s message to the deleted recipient’s tool call', () => {
    const { db, state, addNode, send, tool, toolTime } = createOutgoingHarness()
    addNode('n-dead0001', 'Review')
    send('n-dead0001', 'send', 'original')
    db.deleteNode('n-dead0001')
    addNode('n-dead0002', 'Review')
    db.db
      .prepare('UPDATE nodes SET created_at = ? WHERE id = ?')
      .run(toolTime + 60000, 'n-dead0002')
    send('n-dead0002', 'send', 'later message', 61000)
    const item = tool('old-name', 'studio send @Review --stdin')
    state.refreshOutgoingDeliveries()
    expect(item.outgoing).toMatchObject({ message_id: null, body: '', delivery: null })
  })

  it('tracks an already matched pending ID after it falls out of the recent candidate window', () => {
    const { db, state, addNode, send, tool } = createOutgoingHarness()
    addNode('n-aa0001', 'A')
    const pending = send('n-aa0001', 'send', 'pending')
    const item = tool('pending', 'studio send n-aa0001 --stdin')
    state.refreshOutgoingDeliveries()
    expect(item.outgoing?.message_id).toBe(pending.id)
    for (let i = 1; i <= 60; i += 1) send('n-aa0001', 'send', `later-${i}`, i)
    db.setMessageDelivery(pending.id, 'delivered')
    expect(state.refreshOutgoingDeliveries()).toBe(true)
    expect(item.outgoing?.delivery).toBe('delivered')
  })

  it('leaves ambiguous aggregate targets, names, and candidate bodies unmatched', () => {
    const { state, addNode, send, tool } = createOutgoingHarness()
    addNode('n-aa0001', 'A')
    addNode('n-bb0001', 'B')
    addNode('n-cc0001', 'a')
    send('n-aa0001', 'send', 'one')
    send('n-bb0001', 'send', 'two')
    send('n-bb0001', 'send', 'another B')
    const aggregate = tool('all', 'studio send all --stdin')
    const ambiguous = tool('name', 'studio send @A --stdin')
    const sameRecipient = tool('same-target', 'studio send n-bb0001 --stdin')
    state.refreshOutgoingDeliveries()
    for (const item of [aggregate, ambiguous, sameRecipient]) {
      expect(item.outgoing).toMatchObject({ message_id: null, body: '', delivery: null })
    }
  })
})
