import { afterEach, describe, expect, it } from 'vitest'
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

describe('ChatNodeState outgoing delivery matching', () => {
  it('resolves message rows inserted shortly after tool_use and tracks delivery updates', () => {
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
    const parsed = createToolCall('call-1', 'Bash', { command: 'studio report --stdin' }, toolTime)
    state.appendParsed(segment, [parsed])
    const item = state.items[0]
    expect(item?.outgoing).toMatchObject({
      message_id: null,
      to: '上级',
      kind: 'report',
      delivery: null,
    })

    const msg = db.insertMessage({
      task_id: 't-1',
      from_node_id: 'n-dev001',
      to_node_id: 'n-boss01',
      kind: 'report',
      body: '## 进展\n\n全部通过。',
    })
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
})
