import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import {
  ensureNodeSessionSegment,
  listSessionSegments,
  onSessionSegmentTransition,
  recordHandoffSegment,
  type SessionSegmentTransition,
} from '../../src/kernel/db-session-segments.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'

const openDbs: StudioDb[] = []
const tempDirs: string[] = []

afterEach(() => {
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
})
