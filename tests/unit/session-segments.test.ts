import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { recordHandoffSegment } from '../../src/kernel/db-handoff-segments.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import {
  ensureNodeSessionSegment,
  listSessionSegments,
  onSessionSegmentTransition,
  type SessionSegmentTransition,
} from '../../src/kernel/db-session-segments.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const openDbs: StudioDb[] = []
const tempDirs: string[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const createFixture = async (presetId = 'claude') => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-segments-'))
  tempDirs.push(rootDir)
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'segments', root_dir: rootDir })
  const { root } = await service.createTask({
    project_id: project.id,
    name: 'segments',
    preset_id: presetId,
  })
  return { db, root }
}

describe('node_session_segments', () => {
  it('creates an initial launch segment, backfills session_id idempotently, and closes on /clear', async () => {
    const { db, root } = await createFixture()
    const initial = listSessionSegments(db.db, root.id)
    expect(initial).toHaveLength(1)
    expect(initial[0]).toMatchObject({
      node_id: root.id,
      seq: 1,
      kind: 'launch',
      preset_id: 'claude',
      base_preset_id: null,
      session_id: null,
      ended_at: null,
    })

    const bound = ensureNodeSessionSegment(db.db, { ...root, session_id: 'sess-1' }, 2000)
    expect(bound.id).toBe(initial[0]?.id)
    expect(bound.session_id).toBe('sess-1')

    const transitions: SessionSegmentTransition[] = []
    const off = onSessionSegmentTransition((t) => transitions.push(t))
    try {
      db.db
        .prepare("UPDATE nodes SET session_id = 'sess-1', status = 'running' WHERE id = ?")
        .run(root.id)
      const claimed = claimNodeSession(db, root.id, 'sess-2')
      expect(claimed.ok).toBe(true)
    } finally {
      off()
    }

    const segments = listSessionSegments(db.db, root.id)
    expect(segments).toHaveLength(2)
    expect(segments[0]?.session_id).toBe('sess-1')
    expect(segments[0]?.ended_at).not.toBeNull()
    expect(segments[1]).toMatchObject({
      seq: 2,
      kind: 'clear',
      session_id: 'sess-2',
      ended_at: null,
    })
    expect(transitions).toHaveLength(1)
    expect(transitions[0]?.reason).toBe('clear')
    expect(transitions[0]?.next.id).toBe(segments[1]?.id)
  })

  it('records handoff transitions and cascades on node deletion', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(500)
    const { db, root } = await createFixture()
    ensureNodeSessionSegment(db.db, { ...root, session_id: 'sess-old' }, 1000)
    db.db
      .prepare("UPDATE nodes SET preset_id = 'codex', session_id = NULL WHERE id = ?")
      .run(root.id)

    const transitions: SessionSegmentTransition[] = []
    const off = onSessionSegmentTransition((t) => transitions.push(t))
    let nextId: string | undefined
    try {
      const next = recordHandoffSegment(
        db.db,
        root.id,
        {
          handoff: true,
          fromPresetId: 'claude',
          previousSessionId: 'sess-old',
          note: 'Claude → Codex',
        },
        3000
      )
      nextId = next?.id
    } finally {
      off()
    }

    const segments = listSessionSegments(db.db, root.id)
    expect(segments).toHaveLength(2)
    expect(segments[0]).toMatchObject({ session_id: 'sess-old', ended_at: 3000 })
    expect(segments[1]).toMatchObject({
      id: nextId,
      seq: 2,
      kind: 'handoff',
      preset_id: 'codex',
      from_preset_id: 'claude',
      note: 'Claude → Codex',
      ended_at: null,
    })
    expect(transitions[0]?.reason).toBe('handoff')

    db.deleteNode(root.id)
    expect(listSessionSegments(db.db, root.id)).toEqual([])
  })

  const addChild = (
    db: StudioDb,
    root: AgentNode,
    id: string,
    name: string,
    overrides: Partial<AgentNode> = {}
  ): AgentNode =>
    db.createNode({
      id,
      task_id: root.task_id,
      parent_id: root.id,
      name,
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd: root.cwd,
      status: 'idle',
      session_id: null,
      last_active_at: null,
      exit_code: null,
      ...overrides,
    }).node

  it('Case 1: stopped squatter open segment never blocks the pinned owner from reclaiming its session', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    const { db, root } = await createFixture()
    const sid = '11111111-1111-4111-8111-111111111111'

    vi.setSystemTime(3000)
    const squatter = addChild(db, root, 'n-squatter', 'SquatterB')
    ensureNodeSessionSegment(db.db, { ...squatter, session_id: sid }, 3000)

    vi.setSystemTime(4000)
    const owner = addChild(db, root, 'n-owner', 'OwnerA', {
      status: 'stopped',
      session_id: sid,
    })
    ensureNodeSessionSegment(db.db, { ...owner, session_id: sid }, 4000)
    expect(listSessionSegments(db.db, squatter.id)[0]).toMatchObject({
      session_id: sid,
      ended_at: null,
    })

    vi.setSystemTime(4500)
    db.updateNode(squatter.id, { status: 'stopped' })

    vi.setSystemTime(5000)
    expect(claimNodeSession(db, owner.id, sid)).toEqual({ ok: true, changed: false })

    expect(listSessionSegments(db.db, squatter.id)).toEqual([
      expect.objectContaining({ session_id: sid, started_at: 3000, ended_at: 5000 }),
    ])
    const ownerSegments = listSessionSegments(db.db, owner.id)
    expect(ownerSegments).toHaveLength(1)
    expect(ownerSegments[0]).toMatchObject({ session_id: sid, ended_at: null })
    expect(db.getNode(owner.id)?.session_id).toBe(sid)
  })

  it('Case 2: earliest owner reclaiming a session closes a stopped node stale open segment and keeps its own session_id', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(500)
    const { db, root } = await createFixture()
    const sid = '22222222-2222-4222-8222-222222222222'

    vi.setSystemTime(1000)
    const owner = addChild(db, root, 'n-earliest', 'OwnerA')
    ensureNodeSessionSegment(db.db, { ...owner, session_id: sid }, 1000)
    db.updateNode(owner.id, { session_id: sid, status: 'stopped' })

    vi.setSystemTime(1500)
    db.db
      .prepare(
        'UPDATE node_session_segments SET ended_at = 1500 WHERE node_id = ? AND ended_at IS NULL'
      )
      .run(owner.id)

    vi.setSystemTime(5000)
    const stale = addChild(db, root, 'n-stale', 'StoppedB', {
      status: 'stopped',
      session_id: sid,
    })
    expect(listSessionSegments(db.db, stale.id)[0]).toMatchObject({
      session_id: sid,
      started_at: 5000,
      ended_at: null,
    })

    vi.setSystemTime(6000)
    expect(claimNodeSession(db, owner.id, sid)).toEqual({ ok: true, changed: false })

    expect(listSessionSegments(db.db, stale.id)[0]).toMatchObject({
      session_id: sid,
      started_at: 5000,
      ended_at: 6000,
    })
    const ownerOpen = listSessionSegments(db.db, owner.id).filter((s) => s.ended_at === null)
    expect(ownerOpen).toHaveLength(1)
    expect(ownerOpen[0]).toMatchObject({ session_id: sid, ended_at: null })
  })

  it('recordHandoffSegment keeps the bound session_id over stopped stale segments and closes previous segments atomically', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    const { db, root } = await createFixture()
    const prevSid = '33333333-3333-4333-8333-333333333333'
    const nextSid = '44444444-4444-4444-8444-444444444444'

    const peer = addChild(db, root, 'n-peer', 'Peer', { session_id: prevSid })
    const stale = addChild(db, root, 'n-stale-ho', 'StaleHandoff', {
      status: 'stopped',
      session_id: nextSid,
    })
    const node = addChild(db, root, 'n-handoff', 'HandoffNode', { status: 'stopped' })
    db.db
      .prepare("UPDATE nodes SET preset_id = 'codex', session_id = ? WHERE id = ?")
      .run(nextSid, node.id)
    expect(listSessionSegments(db.db, peer.id)[0]?.session_id).toBe(prevSid)

    vi.setSystemTime(8000)
    const next = recordHandoffSegment(
      db.db,
      node.id,
      {
        handoff: true,
        fromPresetId: 'claude',
        previousSessionId: prevSid,
        note: 'Claude → Codex',
      },
      8000
    )
    expect(next).toMatchObject({ session_id: nextSid, ended_at: null })
    const segments = listSessionSegments(db.db, node.id)
    expect(segments[0]).toMatchObject({ session_id: prevSid, ended_at: 8000 })
    expect(listSessionSegments(db.db, stale.id)[0]).toMatchObject({
      session_id: nextSid,
      ended_at: 8000,
    })
    expect(listSessionSegments(db.db, peer.id)[0]).toMatchObject({
      session_id: prevSid,
      ended_at: null,
    })
  })

  it('active open-segment holders still block claims and passive segment sync never nulls bound history', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    const { db, root } = await createFixture()
    const sid = '55555555-5555-4555-8555-555555555555'
    const active = addChild(db, root, 'n-active', 'ActiveHolder', { session_id: sid })
    const stopped = addChild(db, root, 'n-conflict', 'ConflictedNode', {
      status: 'stopped',
      session_id: sid,
    })

    expect(claimNodeSession(db, stopped.id, sid)).toMatchObject({
      ok: false,
      reason: 'claimed',
      holder: { id: active.id, name: 'ActiveHolder' },
    })
    expect(claimNodeSession(db, root.id, sid, { autoCapture: true })).toMatchObject({
      ok: false,
      reason: 'claimed',
    })
    ensureNodeSessionSegment(db.db, { ...stopped, session_id: sid })
    expect(listSessionSegments(db.db, active.id)[0]).toMatchObject({
      session_id: sid,
      ended_at: null,
    })
  })
})
