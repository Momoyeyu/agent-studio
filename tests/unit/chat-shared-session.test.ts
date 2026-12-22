import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ParsedChatItem } from '../../src/kernel/chat-parsers.ts'
import {
  ownEntries,
  SessionWindows,
  sharedSessionWindows,
} from '../../src/kernel/chat-session-windows.ts'
import { ChatTimelineService } from '../../src/kernel/chat-timeline.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  discardReturnSegment,
  openReturnSegment,
  recordHandoffSegment,
} from '../../src/kernel/db-handoff-segments.ts'
import {
  ensureNodeSessionSegment,
  notifySessionSegmentTransition,
} from '../../src/kernel/db-session-segments.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type {
  ChatHistoryPage,
  ChatSessionSegment,
  ChatTimelineItem,
  StudioEvent,
} from '../../src/shared/types.ts'

const SESSION_C = '11111111-2222-4333-8444-555555555555'
const SESSION_D = '22222222-3333-4444-8555-666666666666'
const SESSION_K = '33333333-4444-4555-8666-777777777777'
const T0 = Date.parse('2026-12-22T10:00:00.000Z')
const at = (seconds: number) => T0 + seconds * 1000

const openDbs: StudioDb[] = []
const tempDirs: string[] = []
const services: ChatTimelineService[] = []

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})

afterEach(() => {
  for (const timeline of services.splice(0)) timeline.dispose()
  vi.useRealTimers()
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const userLine = (uuid: string, text: string, time: number | null) =>
  `${JSON.stringify({
    type: 'user',
    uuid,
    ...(time === null ? {} : { timestamp: new Date(time).toISOString() }),
    message: { role: 'user', content: text },
  })}\n`

const lines = (prefix: string, count: number, from: number, text = prefix) =>
  Array.from({ length: count }, (_, i) => userLine(`${prefix}-${i}`, `${text} ${i}`, at(from + i)))

const createHarness = async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-shared-session-'))
  tempDirs.push(rootDir)
  const claudeConfig = join(rootDir, 'sandbox-claude')
  const sandboxHome = join(rootDir, 'sandbox-home')
  mkdirSync(claudeConfig, { recursive: true })
  mkdirSync(sandboxHome, { recursive: true })
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  db.upsertPreset({
    id: 'test-claude',
    base_preset_id: 'claude',
    display_name: 'Test claude',
    command: 'echo',
    env: { HOME: sandboxHome, CLAUDE_CONFIG_DIR: claudeConfig },
  })
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'shared', root_dir: rootDir })
  const { root } = await service.createTask({
    project_id: project.id,
    name: 'shared',
    preset_id: 'test-claude',
  })
  const nodeId = root.id
  const events: StudioEvent[] = []
  const transcript = (sessionId: string) => {
    const slug = service.requireNode(nodeId).cwd.replace(/[^a-zA-Z0-9]/g, '-')
    return join(claudeConfig, 'projects', slug, `${sessionId}.jsonl`)
  }
  const write = (sessionId: string, entries: string[]) => {
    const file = transcript(sessionId)
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, entries.join(''))
  }
  const setSession = (sessionId: string) =>
    db.db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?').run(sessionId, nodeId)
  const timeline = () => {
    const created = new ChatTimelineService(service, (event) => events.push(structuredClone(event)))
    services.push(created)
    return created
  }
  /** Binds a session the way capture does; a `stopped` node opens a `resume` segment. */
  const bind = (sessionId: string, seconds: number, status?: 'stopped' | 'idle') => {
    vi.setSystemTime(at(seconds))
    setSession(sessionId)
    const node = service.requireNode(nodeId)
    return ensureNodeSessionSegment(db.db, { ...node, ...(status ? { status } : {}) }, at(seconds))
  }
  const handoff = (sessionId: string, previousSessionId: string, seconds: number) => {
    vi.setSystemTime(at(seconds))
    setSession(sessionId)
    const next = recordHandoffSegment(
      db.db,
      nodeId,
      { handoff: true, fromPresetId: 'test-claude', previousSessionId, note: 'C → D' },
      at(seconds)
    )
    if (!next) throw new Error('handoff segment was not recorded')
    return next
  }
  /** Opens a `return` segment on the predecessor session and announces it after commit. */
  const returnTo = (destination: ChatSessionSegment, sessionId: string, seconds: number) => {
    vi.setSystemTime(at(seconds))
    const opened = db.transaction(() => {
      setSession(sessionId)
      return openReturnSegment(
        db.db,
        nodeId,
        { destinationId: destination.id, sessionId, fromPresetId: 'test-claude' },
        at(seconds)
      )
    })
    notifySessionSegmentTransition({
      node_id: nodeId,
      task_id: root.task_id,
      previous: opened.destination,
      next: opened.segment,
      reason: 'return',
    })
    return opened.segment
  }
  /** Undoes an unstarted return exactly like revertHandoffReturn, then announces it. */
  const revert = (returned: ChatSessionSegment, destination: ChatSessionSegment) => {
    const reopened = db.transaction(() => {
      const segment = discardReturnSegment(db.db, nodeId, {
        returnSegmentId: returned.id,
        destinationId: destination.id,
      })
      setSession(destination.session_id ?? '')
      return segment
    })
    notifySessionSegmentTransition({
      node_id: nodeId,
      task_id: root.task_id,
      previous: returned,
      next: reopened,
      reason: 'return',
    })
    return reopened
  }
  return { db, nodeId, events, write, timeline, bind, handoff, returnTo, revert }
}

type Timeline = ChatTimelineService

/** Subscribes, then pages back to the start the way the renderer does; dedupes by item id. */
const readAll = async (timeline: Timeline, nodeId: string, limit: number) => {
  const first = await timeline.subscribe(nodeId)
  const pages: ChatHistoryPage[] = [first.page]
  let page = first.page
  while (page.has_more && pages.length < 200) {
    page = await timeline.history(nodeId, page.oldest_seq ?? undefined, limit)
    pages.push(page)
  }
  const byId = new Map<string, ChatTimelineItem>()
  for (const item of pages.flatMap((p) => p.items)) byId.set(item.id, item)
  const items = [...byId.values()].sort((a, b) => a.seq - b.seq)
  return { items, pages, segments: first.segments }
}

const userItems = (items: readonly ChatTimelineItem[]) =>
  items.filter((item) => item.kind === 'user')

/** Every transcript entry must render exactly once, under the expected segment. */
const expectOwners = (
  items: readonly ChatTimelineItem[],
  expected: ReadonlyArray<readonly [string, ChatSessionSegment]>
) => {
  const users = userItems(items)
  expect(users.map((item) => item.text)).toEqual(expected.map(([text]) => text))
  for (const [text, segment] of expected) {
    expect(users.find((item) => item.text === text)?.segment_id, text).toBe(segment.id)
  }
}

describe('shared-session ownership rule', () => {
  const segment = (id: string, seq: number, started: number, session: string | null) =>
    ({
      id,
      seq,
      started_at: started,
      session_id: session,
      preset_id: 'claude',
      base_preset_id: null,
    }) as ChatSessionSegment
  const entry = (id: string, time: number | null) =>
    ({ sourceId: id, kind: 'user', created_at: time, text: id }) as ParsedChatItem

  it('windows only segments that share a session, as a partition even if the clock stepped back', () => {
    const windows = sharedSessionWindows([
      segment('c', 1, 100, 'sc'),
      segment('d', 2, 200, 'sd'),
      segment('r', 3, 300, 'sc'),
      segment('k', 4, 400, null),
      segment('r2', 5, 250, 'sc'),
    ])
    expect(windows.has('d')).toBe(false)
    expect(windows.has('k')).toBe(false)
    expect(windows.get('c')).toEqual({ from: null, until: 300 })
    expect(windows.get('r')).toEqual({ from: 300, until: 300 })
    expect(windows.get('r2')).toEqual({ from: 300, until: null })
  })

  it('lets untimed entries follow their closest timed neighbour and places an untimed batch', () => {
    const window = { from: 100, until: 200 }
    const owned = ownEntries(
      [entry('lead', null), entry('a', 150), entry('result', null), entry('b', 250)],
      window
    )
    expect(owned.items.map((item) => item.sourceId)).toEqual(['lead', 'a', 'result'])
    expect(owned).toMatchObject({ older: false, newer: true })
    const before = ownEntries([entry('old', 50), entry('tail', null), entry('in', 120)], window)
    expect(before.items.map((item) => item.sourceId)).toEqual(['in'])
    expect(before.older).toBe(true)
    const untimed = [entry('x', null), entry('y', null)]
    expect(ownEntries(untimed, window)).toMatchObject({ items: [], older: false, newer: true })
    expect(ownEntries(untimed, { from: null, until: 200 }).items).toHaveLength(2)
    expect(ownEntries(untimed, window, true).items).toHaveLength(2)
  })
})

describe('SessionWindows untimed identity', () => {
  const entry = (id: string, time: number | null) =>
    ({ sourceId: id, kind: 'user', created_at: time, text: id }) as ParsedChatItem

  it('merges an untimed record only within one shared native session', () => {
    const at = (id: string, sessionId: string, seq: number) =>
      ({
        id,
        node_id: 'n',
        task_id: 't',
        seq,
        kind: seq === 1 ? 'launch' : 'return',
        preset_id: 'claude',
        base_preset_id: null,
        session_id: sessionId,
        cwd: '/w',
        from_preset_id: null,
        note: null,
        started_at: seq * 100,
        ended_at: null,
      }) satisfies ChatSessionSegment
    const c = at('c', 's1', 1)
    const r = at('r', 's1', 3)
    const other = at('o', 's2', 2)
    const windows = new SessionWindows(() => [c, other, r])
    windows.noteRendered(r, entry('u1', null), 'r:u1')
    expect(windows.renderedUntimed(c, entry('u1', null))).toBe('r:u1')
    expect(windows.renderedUntimed(c, entry('u2', null))).toBeUndefined()
    expect(windows.renderedUntimed(other, entry('u1', null))).toBeUndefined()
    windows.noteRendered(r, entry('t1', 150), 'r:t1')
    expect(windows.renderedUntimed(c, entry('t1', 150))).toBeUndefined()
  })
})

describe('ChatTimelineService with a session shared across segments', () => {
  it('renders a returned session once: earlier entries under C, later ones under the return', async () => {
    const h = await createHarness()
    const c = h.bind(SESSION_C, 0)
    h.write(SESSION_C, lines('c', 60, 1, 'c turn'))
    // A segment without siblings still owns entries older than itself.
    const d = h.handoff(SESSION_D, SESSION_C, 100)
    h.write(SESSION_D, [userLine('d-early', 'd early', at(99)), ...lines('d', 30, 101, 'd turn')])
    const r = h.returnTo(d, SESSION_C, 200)
    h.write(SESSION_C, lines('r', 40, 201, 'r turn'))
    const expected = [
      ...Array.from({ length: 60 }, (_, i) => [`c turn ${i}`, c] as const),
      ['d early', d] as const,
      ...Array.from({ length: 30 }, (_, i) => [`d turn ${i}`, d] as const),
      ...Array.from({ length: 40 }, (_, i) => [`r turn ${i}`, r] as const),
    ]

    // A fresh service is the view after a kernel restart; pages are small to cross every boundary.
    const restarted = await readAll(h.timeline(), h.nodeId, 7)
    expect(restarted.segments.map((s) => s.kind)).toEqual(['launch', 'handoff', 'return'])
    expectOwners(restarted.items, expected)
    expect(restarted.pages.slice(0, -1).every((page) => page.items.length > 0)).toBe(true)

    // A refresh (unsubscribe + subscribe) and a second subscriber see the same ids.
    const timeline = h.timeline()
    const first = await readAll(timeline, h.nodeId, 50)
    await timeline.unsubscribe(h.nodeId)
    const refreshed = await readAll(timeline, h.nodeId, 13)
    expectOwners(refreshed.items, expected)
    expect(userItems(refreshed.items).map((item) => item.id)).toEqual(
      userItems(first.items).map((item) => item.id)
    )
  })

  it('does not duplicate native records without timestamps after a return', async () => {
    const h = await createHarness()
    h.bind(SESSION_C, 0)
    h.write(SESSION_C, [userLine('u1', 'legacy', null), userLine('u2', 'legacy', null)])
    const d = h.handoff(SESSION_D, SESSION_C, 100)
    h.write(SESSION_D, [userLine('u1', 'different session', null)])
    h.returnTo(d, SESSION_C, 200)
    const page = await readAll(h.timeline(), h.nodeId, 5)
    const users = userItems(page.items)
    expect(users.filter((item) => item.text === 'legacy')).toHaveLength(2)
    expect(users.filter((item) => item.text === 'different session')).toHaveLength(1)
  })

  it('streams untimed live appends under the return and renders each once after a reload', async () => {
    const h = await createHarness()
    h.bind(SESSION_C, 0)
    h.write(SESSION_C, [userLine('u1', 'legacy', null)])
    const timeline = h.timeline()
    await timeline.subscribe(h.nodeId)
    const d = h.handoff(SESSION_D, SESSION_C, 100)
    await vi.advanceTimersByTimeAsync(1200)
    const r = h.returnTo(d, SESSION_C, 200)
    await vi.advanceTimersByTimeAsync(1200)
    h.write(SESSION_C, [userLine('u9', 'after return', null)])
    await vi.advanceTimersByTimeAsync(1200)

    const streamed = userItems(
      h.events.flatMap((event) => (event.type === 'chat_delta' ? event.items : []))
    )
    expect(
      streamed.filter((item) => item.text === 'after return').map((item) => item.segment_id)
    ).toEqual([r.id])
    await timeline.unsubscribe(h.nodeId)
    const reloaded = userItems((await readAll(timeline, h.nodeId, 5)).items)
    expect(reloaded.filter((item) => item.text === 'legacy')).toHaveLength(1)
    expect(reloaded.filter((item) => item.text === 'after return')).toHaveLength(1)
  })

  it('never replays the predecessor under a live return and tails only later entries', async () => {
    const h = await createHarness()
    const c = h.bind(SESSION_C, 0)
    h.write(SESSION_C, lines('c', 5, 1, 'c turn'))
    const timeline = h.timeline()
    await timeline.subscribe(h.nodeId)
    const d = h.handoff(SESSION_D, SESSION_C, 100)
    h.write(SESSION_D, lines('d', 3, 101, 'd turn'))
    await vi.advanceTimersByTimeAsync(1200)
    const r = h.returnTo(d, SESSION_C, 200)
    await vi.advanceTimersByTimeAsync(1200)
    h.write(SESSION_C, lines('r', 2, 201, 'r turn'))
    await vi.advanceTimersByTimeAsync(1200)

    const streamed = h.events.flatMap((event) => (event.type === 'chat_delta' ? event.items : []))
    const owners = new Map<string, Set<string>>()
    for (const item of userItems(streamed)) {
      owners.set(item.text, (owners.get(item.text) ?? new Set()).add(item.segment_id))
    }
    for (let i = 0; i < 5; i += 1) expect(owners.get(`c turn ${i}`)).toBeUndefined()
    expect(owners.get('d turn 0')).toEqual(new Set([d.id]))
    expect(owners.get('r turn 0')).toEqual(new Set([r.id]))
    expect(owners.get('r turn 1')).toEqual(new Set([r.id]))
    expect(h.events.some((e) => e.type === 'chat_reset' && e.reason === 'return')).toBe(true)

    const page = await timeline.history(h.nodeId, undefined, 50)
    expectOwners(page.items, [
      ...Array.from({ length: 5 }, (_, i) => [`c turn ${i}`, c] as const),
      ...Array.from({ length: 3 }, (_, i) => [`d turn ${i}`, d] as const),
      ['r turn 0', r],
      ['r turn 1', r],
    ])
  })

  it('pages past a long return without empty pages', async () => {
    const h = await createHarness()
    const c = h.bind(SESSION_C, 0)
    h.write(SESSION_C, lines('c', 3, 1, 'c turn'))
    const d = h.handoff(SESSION_D, SESSION_C, 100)
    h.write(SESSION_D, lines('d', 2, 101, 'd turn'))
    const r = h.returnTo(d, SESSION_C, 200)
    // More than three 2 MiB read windows of return entries lie between the end and C's entries.
    const big = 'x'.repeat(90 * 1024)
    h.write(
      SESSION_C,
      Array.from({ length: 80 }, (_, i) => userLine(`r-${i}`, `r turn ${i} ${big}`, at(201 + i)))
    )
    const all = await readAll(h.timeline(), h.nodeId, 50)
    expect(all.pages.slice(0, -1).every((page) => page.items.length > 0)).toBe(true)
    const users = userItems(all.items)
    expect(users).toHaveLength(85)
    expect(users.slice(0, 3).map((item) => [item.text, item.segment_id])).toEqual([
      ['c turn 0', c.id],
      ['c turn 1', c.id],
      ['c turn 2', c.id],
    ])
    expect(users.slice(5).every((item) => item.segment_id === r.id)).toBe(true)
  })

  it('rebuilds the view when a failed return is reverted and allows a clean retry', async () => {
    const h = await createHarness()
    const c = h.bind(SESSION_C, 0)
    h.write(SESSION_C, lines('c', 4, 1, 'c turn'))
    const d = h.handoff(SESSION_D, SESSION_C, 100)
    h.write(SESSION_D, lines('d', 2, 101, 'd turn'))
    // Subscribed after the handoff: D is active and has no live divider of its own.
    const timeline = h.timeline()
    await timeline.subscribe(h.nodeId)
    const failed = h.returnTo(d, SESSION_C, 200)
    await vi.advanceTimersByTimeAsync(1200)
    // The predecessor wrote one entry before it died.
    h.write(SESSION_C, [userLine('crash', 'written before exit', at(201))])
    await vi.advanceTimersByTimeAsync(1200)
    h.events.length = 0
    const reopened = h.revert(failed, d)
    await vi.advanceTimersByTimeAsync(1200)

    expect(reopened).toMatchObject({ id: d.id, ended_at: null })
    const reset = h.events.find((event) => event.type === 'chat_reset')
    expect(reset).toMatchObject({ reason: 'return', segment: { id: d.id } })
    const after = h.events.flatMap((event) => (event.type === 'chat_delta' ? event.items : []))
    expect(after.some((item) => item.segment_id === failed.id)).toBe(false)
    expect(after.some((item) => item.kind === 'system' && item.text.includes('接力'))).toBe(false)
    for (const event of h.events) {
      if (event.type === 'chat_delta' && event.segments) {
        expect(event.segments.map((s) => s.id)).toEqual([c.id, d.id])
      }
    }

    // The renderer re-subscribes on the reset: it gets the same view a kernel restart builds.
    const live = await readAll(timeline, h.nodeId, 3)
    const restarted = await readAll(h.timeline(), h.nodeId, 3)
    expect(live.segments.map((s) => s.id)).toEqual([c.id, d.id])
    const expected = [
      ...Array.from({ length: 4 }, (_, i) => [`c turn ${i}`, c] as const),
      ['written before exit', c] as const,
      ...Array.from({ length: 2 }, (_, i) => [`d turn ${i}`, d] as const),
    ]
    expectOwners(live.items, expected)
    expectOwners(restarted.items, expected)
    expect(live.items.some((item) => item.segment_id === failed.id)).toBe(false)

    // D keeps tailing, and a retry partitions the shared session again.
    h.write(SESSION_D, [userLine('d-late', 'd after revert', at(300))])
    await vi.advanceTimersByTimeAsync(1200)
    const retried = h.returnTo(d, SESSION_C, 400)
    h.write(SESSION_C, [userLine('r-ok', 'after retry', at(401))])
    await vi.advanceTimersByTimeAsync(1200)
    const final = await readAll(h.timeline(), h.nodeId, 4)
    expectOwners(final.items, [
      ...expected.slice(0, 5),
      ...expected.slice(5),
      ['d after revert', d],
      ['after retry', retried],
    ])
  })

  it('splits an older resumed session between its launch and the later resume', async () => {
    const h = await createHarness()
    const launch = h.bind(SESSION_C, 0)
    h.write(SESSION_C, lines('l', 3, 1, 'first run'))
    const cleared = h.bind(SESSION_K, 50, 'idle')
    h.write(SESSION_K, lines('k', 2, 51, 'cleared run'))
    const resumed = h.bind(SESSION_C, 100, 'stopped')
    h.write(SESSION_C, lines('x', 2, 101, 'resumed run'))
    expect([launch.kind, cleared.kind, resumed.kind]).toEqual(['launch', 'clear', 'resume'])
    const all = await readAll(h.timeline(), h.nodeId, 2)
    expectOwners(all.items, [
      ...Array.from({ length: 3 }, (_, i) => [`first run ${i}`, launch] as const),
      ...Array.from({ length: 2 }, (_, i) => [`cleared run ${i}`, cleared] as const),
      ...Array.from({ length: 2 }, (_, i) => [`resumed run ${i}`, resumed] as const),
    ])
  })
})
