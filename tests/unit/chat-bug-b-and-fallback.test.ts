import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatNodeState } from '../../src/kernel/chat-node-state.ts'
import { createClaudeLineParser } from '../../src/kernel/chat-parser-claude.ts'
import {
  createToolCall,
  extractOversizedLineHint,
  hashId,
  MAX_DELIVERY_BODY_BYTES,
} from '../../src/kernel/chat-parser-utils.ts'
import { ChatTimelineService } from '../../src/kernel/chat-timeline.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { ensureNodeSessionSegment } from '../../src/kernel/db-session-segments.ts'
import { HeadlessScreenManager } from '../../src/kernel/headless-screen.ts'
import { createLiveNode } from '../../src/kernel/pty-live-node.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { StudioEvent } from '../../src/shared/types.ts'

const TS = '2026-12-17T08:00:00.000Z'
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[a-zA-Z]`)

const openDbs: StudioDb[] = []
const tempDirs: string[] = []
const timelines: ChatTimelineService[] = []

const cleanSandbox = (dir: string): void => {
  const real = realpathSync(dir)
  if (!real.startsWith(join(realpathSync(tmpdir()), 'as-v079-')))
    throw new Error(`Unsafe rm: ${real}`)
  rmSync(real, { recursive: true, force: true })
}

afterEach(() => {
  for (const timeline of timelines.splice(0)) timeline.dispose()
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) cleanSandbox(dir)
})

const userLine = (uuid: string, content: unknown) =>
  JSON.stringify({ type: 'user', uuid, timestamp: TS, message: { role: 'user', content } })

describe('Bug B: Claude attachment, queue-operation, oversized lines, outgoing body cap', () => {
  it('emits [图片] placeholders for attachments in either order without leaking base64 or dates', () => {
    const parser = createClaudeLineParser()
    const attFirst = parser(
      JSON.stringify({
        type: 'attachment',
        uuid: 'att-1',
        timestamp: TS,
        attachment: {
          type: 'image',
          filePath: '/tmp/sandbox/shot.png',
          media_type: 'image/png',
          data: 'SECRET_BASE64_IMAGE_PAYLOAD',
        },
      })
    )
    const userAfter = parser(userLine('u-1', '[Image #1] 请描述这张图'))
    const dateIgnored = parser(
      JSON.stringify({
        type: 'attachment',
        uuid: 'att-date',
        timestamp: TS,
        attachment: { type: 'date', date: '2026-12-17' },
      })
    )
    expect(attFirst).toEqual([expect.objectContaining({ kind: 'user', text: '[图片] shot.png' })])
    expect(userAfter).toEqual([expect.objectContaining({ kind: 'user', text: '请描述这张图' })])
    expect(dateIgnored).toEqual([])

    const reverse = createClaudeLineParser()
    const userFirst = reverse(userLine('u-2', '[Image #1] 看这张'))
    const attAfter = reverse(
      JSON.stringify({
        type: 'attachment',
        uuid: 'att-2',
        timestamp: TS,
        attachment: {
          type: 'image',
          media_type: 'image/png',
          data: 'SECRET_BASE64_IMAGE_PAYLOAD_2',
        },
      })
    )
    expect(userFirst[0]?.text).toBe('[图片] 看这张')
    expect(attAfter).toEqual([])
    const serialized = JSON.stringify([attFirst, userAfter, userFirst, attAfter])
    expect(serialized).not.toContain('SECRET_BASE64')
    expect(serialized).not.toContain('[Image #')
  })

  it('shows queue-operation enqueue/remove/absorbed_mid_turn in order and dedupes formal user records', () => {
    const parser = createClaudeLineParser()
    const enq = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        id: 'q-1',
        timestamp: TS,
        content: '先排队第一条',
      })
    )
    expect(enq).toEqual([expect.objectContaining({ kind: 'user', text: '先排队第一条' })])

    const absorbedSame = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'absorbed_mid_turn',
        uuid: 'q-diff',
        timestamp: TS,
        content: '先排队第一条',
      })
    )
    expect(absorbedSame[0]?.sourceId).toBe(enq[0]?.sourceId)
    expect(parser(userLine('u-formal', '先排队第一条'))).toEqual([])

    const enq2 = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        id: 'q-2',
        timestamp: TS,
        content: '第二条等待正式消费',
      })
    )
    expect(enq2[0]?.kind).toBe('user')
    expect(parser(userLine('u-formal-2', '第二条等待正式消费'))).toEqual([])

    const removed = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'remove',
        id: 'q-3',
        timestamp: TS,
        content: '被撤回的排队项',
      })
    )
    expect(removed[0]).toMatchObject({ kind: 'system', text: '已取消排队消息：被撤回的排队项' })

    const directAbsorb = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'absorbed_mid_turn',
        id: 'q-4',
        timestamp: TS,
        content: '直接插入当前轮次',
      })
    )
    expect(directAbsorb[0]).toMatchObject({ kind: 'user', text: '直接插入当前轮次' })
    expect(parser(userLine('u-formal-4', '直接插入当前轮次'))).toEqual([])
  })

  it('aligns <pasted_content> queue keys across queued_command, remove/cancel, and absorbed_mid_turn', () => {
    const parser = createClaudeLineParser()
    const originalA = 'BURST-4 code block:\n\nts\nconst x = 1\nexport default x'
    const wrappedA = `<pasted_content id="ad69">\n${originalA}\n</pasted_content id="ad69">`
    const excerptA = originalA.replace(/\s+/g, ' ')

    const queued = parser(
      JSON.stringify({
        type: 'attachment',
        uuid: '11111111-1111-4111-8111-111111111111',
        timestamp: TS,
        attachment: { type: 'queued_command', command: wrappedA },
      })
    )
    expect(queued).toEqual([
      expect.objectContaining({
        sourceId: 'queue:11111111-1111-4111-8111-111111111111',
        kind: 'user',
        text: originalA,
      }),
    ])

    const removed = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'remove',
        uuid: '22222222-2222-4222-8222-222222222222',
        timestamp: TS,
        content: wrappedA,
      })
    )
    expect(removed).toEqual([
      expect.objectContaining({
        sourceId: 'queue-op:22222222-2222-4222-8222-222222222222',
        kind: 'system',
        text: `已取消排队消息：${excerptA}`,
      }),
    ])

    // Re-enqueue after remove must not reuse the removed queued_command sourceId.
    const requeued = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        id: 'q-retry',
        timestamp: TS,
        content: wrappedA,
      })
    )
    expect(requeued).toEqual([
      expect.objectContaining({ sourceId: 'queue:q-retry', kind: 'user', text: originalA }),
    ])

    // Cancel without an explicit id derives opId from the unwrapped clean key.
    const cancelled = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'cancel',
        timestamp: TS,
        content: wrappedA,
      })
    )
    expect(cancelled[0]).toMatchObject({
      sourceId: `queue-op:${hashId(excerptA)}`,
      kind: 'system',
      text: `已取消排队消息：${excerptA}`,
    })

    // Empty text with an explicit id still cancels with an excerpt-free system row.
    const emptyCancel = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'remove',
        id: 'q-empty',
        timestamp: TS,
        content: '',
      })
    )
    expect(emptyCancel[0]).toMatchObject({
      sourceId: 'queue-op:q-empty',
      kind: 'system',
      text: '已取消排队消息',
    })

    const originalB = '前缀说明\nconst b = 2\n后缀'
    const wrappedB = `<pasted_content id="p2">\n${originalB}\n</pasted_content id="p2">`
    const absorbed = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'absorbed_mid_turn',
        id: 'q-abs',
        timestamp: TS,
        content: wrappedB,
      })
    )
    expect(absorbed).toEqual([
      expect.objectContaining({ sourceId: 'queue:q-abs', kind: 'user', text: originalB }),
    ])
    expect(parser(userLine('33333333-3333-4333-8333-333333333333', wrappedB))).toEqual([])

    // queued_command landing directly as a formal user record dedupes by the same clean key.
    const originalC = '直接落座\nconst c = 3'
    const wrappedC = `<pasted_content id="p3">\n${originalC}\n</pasted_content>`
    const queuedC = parser(
      JSON.stringify({
        type: 'attachment',
        uuid: '44444444-4444-4444-8444-444444444444',
        timestamp: TS,
        attachment: { type: 'queued_command', command: wrappedC },
      })
    )
    expect(queuedC[0]).toMatchObject({ kind: 'user', text: originalC })
    expect(parser(userLine('55555555-5555-4555-8555-555555555555', wrappedC))).toEqual([])
  })

  it('replays Claude Esc queue drain with byte-identical content-less dequeues and zero cancellation rows', () => {
    const parser = createClaudeLineParser()
    const sessionId = '66666666-6666-4666-8666-666666666666'
    const cwd = '/tmp/synthetic-claude-queue'
    const prompts = [
      {
        content: 'C1Q_A',
        uuid: '77777777-7777-4777-8777-777777777771',
        promptId: '88888888-8888-4888-8888-888888888881',
      },
      {
        content: 'C1Q_B',
        uuid: '77777777-7777-4777-8777-777777777772',
        promptId: '88888888-8888-4888-8888-888888888882',
      },
      {
        content: 'C1Q_C',
        uuid: '77777777-7777-4777-8777-777777777773',
        promptId: '88888888-8888-4888-8888-888888888883',
      },
    ]
    const emitted: ReturnType<typeof parser> = []
    const collect = (line: string) => {
      const items = parser(line)
      emitted.push(...items)
      return items
    }

    for (const p of prompts) {
      const enq = collect(
        JSON.stringify({
          type: 'queue-operation',
          operation: 'enqueue',
          timestamp: TS,
          sessionId,
          content: p.content,
        })
      )
      expect(enq).toEqual([expect.objectContaining({ kind: 'user', text: p.content })])
    }

    collect(
      JSON.stringify({
        type: 'user',
        uuid: '99999999-9999-4999-8999-999999999999',
        timestamp: TS,
        sessionId,
        cwd,
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[Request interrupted by user]' }],
        },
      })
    )

    const dequeueLine = JSON.stringify({
      type: 'queue-operation',
      operation: 'dequeue',
      timestamp: TS,
      sessionId,
    })
    const dequeueLines = [dequeueLine, dequeueLine, dequeueLine]
    expect(new Set(dequeueLines).size).toBe(1)
    for (const line of dequeueLines) expect(collect(line)).toEqual([])

    for (const [index, p] of prompts.entries()) {
      const formal = collect(
        JSON.stringify({
          type: 'user',
          uuid: p.uuid,
          promptId: p.promptId,
          timestamp: TS,
          sessionId,
          cwd,
          origin: { kind: 'human' },
          promptSource: 'queued',
          turnPosition: { promptIndex: index, turnIndex: index },
          message: { role: 'user', content: p.content },
        })
      )
      expect(formal).toEqual([])
    }

    expect(emitted.filter((item) => item.kind === 'system')).toEqual([])
    expect(emitted.filter((item) => item.text.includes('已取消排队消息'))).toEqual([])
    for (const p of prompts) {
      const matches = emitted.filter((item) => item.kind === 'user' && item.text === p.content)
      expect(matches).toHaveLength(1)
    }
  })

  it('returns no items for content-bearing dequeue and keeps one user row with the enqueue sourceId', () => {
    const parser = createClaudeLineParser()
    const enqueued = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        id: 'q-with-content',
        timestamp: TS,
        content: 'C1Q_WITH_CONTENT',
      })
    )
    expect(enqueued).toEqual([
      expect.objectContaining({
        sourceId: 'queue:q-with-content',
        kind: 'user',
        text: 'C1Q_WITH_CONTENT',
      }),
    ])

    const dequeued = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'dequeue',
        timestamp: TS,
        content: 'C1Q_WITH_CONTENT',
      })
    )
    expect(dequeued).toEqual([])

    const formal = parser(
      JSON.stringify({
        type: 'user',
        uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        timestamp: TS,
        origin: { kind: 'human' },
        promptSource: 'queued',
        turnPosition: { promptIndex: 1, turnIndex: 1 },
        message: { role: 'user', content: 'C1Q_WITH_CONTENT' },
      })
    )
    expect(formal).toEqual([])
    expect([...enqueued, ...dequeued, ...formal]).toEqual([
      expect.objectContaining({
        sourceId: 'queue:q-with-content',
        kind: 'user',
        text: 'C1Q_WITH_CONTENT',
      }),
    ])

    // Content-bearing dequeue without a prior enqueue also stays silent; the formal user lands once.
    const orphanDequeue = parser(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'dequeue',
        timestamp: TS,
        content: 'C1Q_ORPHAN',
      })
    )
    const orphanFormal = parser(userLine('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'C1Q_ORPHAN'))
    expect(orphanDequeue).toEqual([])
    expect(orphanFormal).toEqual([
      expect.objectContaining({
        sourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        kind: 'user',
        text: 'C1Q_ORPHAN',
      }),
    ])
  })

  it('extracts a redacted hint for >512KB user lines without emitting base64', () => {
    const base64 = `data:image/png;base64,${'A'.repeat(600 * 1024)}`
    const line = JSON.stringify({
      type: 'user',
      uuid: 'u-huge',
      timestamp: TS,
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '超长消息正文' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: base64 },
          },
        ],
      },
    })
    expect(Buffer.byteLength(line, 'utf8')).toBeGreaterThan(512 * 1024)
    const hints = extractOversizedLineHint(line)
    expect(hints).toHaveLength(1)
    expect(hints[0]).toMatchObject({ kind: 'user', truncated: true })
    expect(hints[0]?.text).toContain('超长消息正文')
    expect(hints[0]?.text).toContain('[图片]')
    expect(hints[0]?.text).toContain('单行记录过大')
    expect(hints[0]?.text).not.toContain('AAAA')
    expect(hints[0]?.original_bytes).toBe(Buffer.byteLength(line, 'utf8'))
  })

  it('caps outgoing message row.body at MAX_DELIVERY_BODY_BYTES', () => {
    const db = new StudioDb(':memory:')
    openDbs.push(db)
    const project = db.createProject({ name: 'p', root_dir: '/tmp' })
    db.db
      .prepare(
        "INSERT INTO tasks (id, project_id, name, root_node_id, created_at, updated_at) VALUES ('t-cap', ?, 't', 'n-root01', 1, 1)"
      )
      .run(project.id)
    const base = {
      task_id: 't-cap',
      parent_id: null,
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
    db.createNode({ ...base, id: 'n-root01', name: 'Root' })
    db.createNode({
      ...base,
      id: 'n-work01',
      parent_id: 'n-root01',
      name: 'Worker',
      role: 'worker',
    })
    const rootNode = db.getNode('n-work01')
    if (!rootNode) throw new Error('missing synthetic worker node')
    const service = { db } as unknown as StudioService
    const state = new ChatNodeState('n-work01', 't-cap', service)
    const segment = ensureNodeSessionSegment(db.db, rootNode)
    state.appendParsed(segment, [
      createToolCall('call-cap', 'Bash', { command: 'studio report --stdin' }, Date.parse(TS)),
    ])
    const hugeBody = '进度'.repeat(20 * 1024)
    db.insertMessage({
      task_id: 't-cap',
      from_node_id: 'n-work01',
      to_node_id: 'n-root01',
      kind: 'report',
      body: hugeBody,
    })
    expect(state.refreshOutgoingDeliveries()).toBe(true)
    const outgoing = state.items[0]?.outgoing
    expect(Buffer.byteLength(outgoing?.body ?? '', 'utf8')).toBeLessThanOrEqual(
      MAX_DELIVERY_BODY_BYTES
    )
    expect(Buffer.byteLength(hugeBody, 'utf8')).toBeGreaterThan(MAX_DELIVERY_BODY_BYTES)
  })
})

describe('Headless real-time fallback_screen projection', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const createFallbackHarness = async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'as-v079-fallback-'))
    tempDirs.push(rootDir)
    const sandboxHome = join(rootDir, 'home')
    mkdirSync(sandboxHome, { recursive: true })
    const db = new StudioDb(':memory:')
    openDbs.push(db)
    db.upsertPreset({
      id: 'unknown-tui',
      display_name: 'Unknown TUI',
      command: 'echo',
      env: { HOME: sandboxHome },
    })
    db.upsertPreset({
      id: 'test-custom-tui',
      base_preset_id: 'unknown-tui',
      display_name: 'Custom TUI',
      command: 'echo',
      env: { HOME: sandboxHome },
    })
    const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
    pty.start = async () => {}
    vi.spyOn(pty, 'getSnapshotWithOffset').mockReturnValue({ data: '', total_chars: 42 })
    const service = new StudioService(db, pty, {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    })
    const project = service.createProject({ name: 'fb', root_dir: rootDir })
    const { root } = await service.createTask({
      project_id: project.id,
      name: 'fb',
      preset_id: 'test-custom-tui',
    })

    let output = ''
    const proc = {
      write: (data: string) => {
        output += data
      },
    } as unknown as IPty
    const screen = new HeadlessScreenManager(
      pty.liveNodes,
      () => output,
      (t) => t
    )
    const liveNode = createLiveNode(screen, {
      node: { ...root, status: 'running' },
      incarnation: 1,
      capabilities: null,
      freshSessionId: null,
      proc,
      initialSize: { cols: 100, rows: 30 },
      initialOffset: 0,
      logPath: join(rootDir, 'node.log'),
      startedAt: Date.now(),
      abortCapture: new AbortController(),
      sessionCapture: null,
      initialSessionId: null,
    })
    pty.liveNodes.set(root.id, liveNode)
    const events: StudioEvent[] = []
    const timeline = new ChatTimelineService(service, (event) => events.push(event))
    timelines.push(timeline)
    const render = async (text: string) => {
      liveNode.headless.write(text)
      screen.flushWrite(liveNode)
      await vi.advanceTimersByTimeAsync(0)
    }
    return { db, pty, root, timeline, events, render }
  }

  it('returns ANSI-free fallback_screen on subscribe and pushes throttled deltas when pending is empty', async () => {
    const { pty, root, timeline, events, render } = await createFallbackHarness()
    await render('\x1b[1;32mCustom Agent TUI\x1b[0m\r\n\x1b[36m❯ Ready\x1b[0m')
    const spy = vi.spyOn(pty, 'getRenderedScreen')

    const sub = await timeline.subscribe(root.id)
    expect(sub.capability).toBe('terminal_fallback')
    expect(sub.fallback_screen).toContain('Custom Agent TUI')
    expect(sub.fallback_screen).toContain('❯ Ready')
    expect(ANSI_RE.test(sub.fallback_screen ?? '')).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    events.length = 0

    await render('\x1b[2J\x1b[H\x1b[33mWorking step 1…\x1b[0m\r\n')
    await vi.advanceTimersByTimeAsync(490)
    expect(events.filter((e) => e.type === 'chat_delta')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(10)
    expect(events.filter((e) => e.type === 'chat_delta')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(100)

    const deltas = events.filter((e) => e.type === 'chat_delta')
    expect(deltas).toHaveLength(1)
    expect(deltas[0]).toMatchObject({ type: 'chat_delta', node_id: root.id, items: [] })
    const screenText = deltas[0]?.type === 'chat_delta' ? deltas[0].fallback_screen : undefined
    expect(screenText).toBe('Working step 1…')
    expect(ANSI_RE.test(screenText ?? '')).toBe(false)

    events.length = 0
    await vi.advanceTimersByTimeAsync(1500)
    expect(events.filter((e) => e.type === 'chat_delta')).toHaveLength(0)

    await render('\x1b[2J\x1b[H\x1b[35mDone!\x1b[0m\r\n')
    await render('\x1b[2J\x1b[H\x1b[35mDone + summary\x1b[0m\r\n')
    await vi.advanceTimersByTimeAsync(600)
    const burst = events.filter((e) => e.type === 'chat_delta')
    expect(burst).toHaveLength(1)
    expect(burst[0]?.type === 'chat_delta' ? burst[0].fallback_screen : '').toBe('Done + summary')
    spy.mockRestore()
  })

  it('never computes headless screens when unsubscribed or reading history', async () => {
    const { pty, root, timeline, render } = await createFallbackHarness()
    await render('\x1b[31mOffline output\x1b[0m\r\n')
    const spy = vi.spyOn(pty, 'getRenderedScreen')

    await timeline.history(root.id, undefined, 20)
    expect(spy).not.toHaveBeenCalled()

    await timeline.subscribe(root.id)
    const callsWhileSubscribed = spy.mock.calls.length
    expect(callsWhileSubscribed).toBeGreaterThan(0)

    await timeline.unsubscribe(root.id)
    spy.mockClear()
    await render('\x1b[32mAfter unsubscribe\x1b[0m\r\n')
    await vi.advanceTimersByTimeAsync(2000)
    await timeline.history(root.id, undefined, 20)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})
