import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { runAtomic } from '../../src/kernel/db-atomic.ts'
import {
  getHandoffLink,
  listSessionHistory,
  SESSION_HISTORY_PAGE_SQL,
  settleHandoffLink,
  toHandoffSourceLaunch,
} from '../../src/kernel/db-handoff-links.ts'
import { recordHandoffSegment } from '../../src/kernel/db-handoff-segments.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import {
  ensureNodeSessionSegment,
  listSessionSegments,
} from '../../src/kernel/db-session-segments.ts'
import { SESSION_HISTORY_MAX_LIMIT } from '../../src/shared/session-history.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const dbs: StudioDb[] = []
const dirs: string[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-handoff-links-')))
  dirs.push(dir)
  return dir
}

const openDb = (path = ':memory:') => {
  const db = new StudioDb(path)
  dbs.push(db)
  return db
}

const seedNode = (db: StudioDb, cwd: string, overrides: Partial<AgentNode> = {}): AgentNode => {
  const project = db.createProject({ name: 'p', root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id: 'n-root',
    task_id: 't-1',
    parent_id: null,
    name: 'root',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'stopped',
    session_id: null,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  }
  const task = { id: 't-1', project_id: project.id, name: 't-1', root_node_id: root.id }
  db.insertTaskWithRoot({ ...task, created_at: now, updated_at: now }, root, 'auth')
  return db.getNode(root.id) as AgentNode
}

/** Simulates a coordinator handoff: predecessor snapshot, successor launch, linked destination. */
const handoff = (db: StudioDb, nodeId: string, next: { model: string; sessionId: string }) => {
  const before = db.getNode(nodeId) as AgentNode
  db.updateNode(nodeId, { model: next.model, session_id: null })
  const destination = recordHandoffSegment(db.db, nodeId, {
    handoff: true,
    fromPresetId: before.preset_id,
    previousSessionId: before.session_id,
    note: `${before.model ?? 'default'} → ${next.model}`,
    link: {
      handoffFile: `/brief/${next.sessionId}.md`,
      sourceLaunch: toHandoffSourceLaunch(before),
    },
  })
  if (!destination) throw new Error('destination missing')
  settleHandoffLink(db.db, destination.id, 'switched')
  expect(claimNodeSession(db, nodeId, next.sessionId).ok).toBe(true)
  return destination
}

const seedChain = (db: StudioDb, cwd: string) => {
  const root = seedNode(db, cwd, { model: 'a-model' })
  expect(claimNodeSession(db, root.id, 'sess-a').ok).toBe(true)
  const b = handoff(db, root.id, { model: 'b-model', sessionId: 'sess-b' })
  const c = handoff(db, root.id, { model: 'c-model', sessionId: 'sess-c' })
  const d = handoff(db, root.id, { model: 'd-model', sessionId: 'sess-d' })
  return { root, b, c, d }
}

describe('node_handoff_links', () => {
  it('migrates additively and idempotently without guessing links for legacy handoff rows', () => {
    const path = join(makeDir(), 'studio.db')
    const first = openDb(path)
    const root = seedNode(first, makeDir())
    ensureNodeSessionSegment(first.db, { ...root, session_id: 'legacy-a' }, 1000)
    first.db.exec('DROP TABLE node_handoff_links')
    first.db
      .prepare(
        `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at)
         VALUES ('seg-legacy', ?, 't-1', 2, 'handoff', 'claude', 'legacy-b', ?, 2000)`
      )
      .run(root.id, root.cwd)
    first.close()
    dbs.splice(dbs.indexOf(first), 1)

    const reopened = openDb(path)
    const again = openDb(path)
    const count = (db: StudioDb) =>
      (db.db.prepare('SELECT COUNT(*) AS n FROM node_handoff_links').get() as { n: number }).n
    expect(count(reopened)).toBe(0)
    expect(count(again)).toBe(0)
    again.db
      .prepare("UPDATE node_session_segments SET note = ? WHERE id = 'seg-legacy'")
      .run('Claude (SECRET_TOKEN=abc claude) → Claude')
    const { entries } = listSessionHistory(again.db, root.id)
    expect(entries.map((entry) => [entry.seq, entry.kind, entry.handoff, entry.note])).toEqual([
      [2, 'handoff', null, null],
      [1, 'launch', null, null],
    ])
  })

  it('links each destination to its predecessor and never stores the custom command', () => {
    const db = openDb()
    const { root, b, c, d } = seedChain(db, makeDir())
    const linkC = getHandoffLink(db.db, c.id)
    expect(linkC).toMatchObject({
      node_id: root.id,
      previous_segment_id: b.id,
      previous_session_id: 'sess-b',
      handoff_file: '/brief/sess-c.md',
      outcome: 'switched',
      return_status: null,
    })
    expect(linkC?.source_launch).toMatchObject({ model: 'b-model', custom_command: false })
    expect(getHandoffLink(db.db, d.id)?.previous_session_id).toBe('sess-c')

    db.updateNode(root.id, { startup_command: 'SECRET_TOKEN=abc claude --resume x' })
    const custom = handoff(db, root.id, { model: 'e-model', sessionId: 'sess-e' })
    const raw = db.db
      .prepare('SELECT source_launch FROM node_handoff_links WHERE segment_id = ?')
      .get(custom.id) as { source_launch: string }
    expect(raw.source_launch).not.toContain('SECRET_TOKEN')
    expect(JSON.parse(raw.source_launch)).toMatchObject({ custom_command: true })
    expect(JSON.parse(raw.source_launch)).not.toHaveProperty('startup_command')
  })

  it('settles a switching link once and leaves plain switches unlinked', () => {
    const db = openDb()
    const root = seedNode(db, makeDir())
    expect(claimNodeSession(db, root.id, 'sess-a').ok).toBe(true)
    const linked = recordHandoffSegment(db.db, root.id, {
      handoff: true,
      fromPresetId: 'claude',
      previousSessionId: 'sess-a',
      note: null,
      link: { handoffFile: null, sourceLaunch: toHandoffSourceLaunch(root) },
    })
    expect(getHandoffLink(db.db, linked?.id ?? '')?.outcome).toBe('switching')
    expect(settleHandoffLink(db.db, linked?.id ?? '', 'failed')).toBe(true)
    expect(settleHandoffLink(db.db, linked?.id ?? '', 'switched')).toBe(false)
    expect(getHandoffLink(db.db, linked?.id ?? '')?.outcome).toBe('failed')

    const plain = recordHandoffSegment(db.db, root.id, {
      handoff: false,
      fromPresetId: 'claude',
      previousSessionId: null,
      note: null,
      link: { handoffFile: null, sourceLaunch: toHandoffSourceLaunch(root) },
    })
    expect(plain?.kind).toBe('launch')
    expect(getHandoffLink(db.db, plain?.id ?? '')).toBeNull()
  })

  it('pages A/B/C/D newest first with keyset cursors and bounded limits', () => {
    const db = openDb()
    const { root, b, c, d } = seedChain(db, makeDir())
    const first = listSessionHistory(db.db, root.id, { limit: 2 })
    expect(first.entries.map((entry) => entry.segment_id)).toEqual([d.id, c.id])
    expect(first.entries[0]?.handoff).toMatchObject({
      previous_segment_id: c.id,
      previous_seq: c.seq,
      previous_session_id: 'sess-c',
      outcome: 'switched',
      has_brief: true,
      source: { preset_id: 'claude', model: 'c-model', custom_command: false },
    })
    expect(first.entries[0]?.handoff).not.toHaveProperty('startup_command')
    expect(first.entries[0]?.note).toBe('c-model → d-model')
    expect(first.nextBeforeSeq).toBe(c.seq)
    const second = listSessionHistory(db.db, root.id, { beforeSeq: first.nextBeforeSeq, limit: 2 })
    expect(second.entries.map((entry) => entry.segment_id)).toEqual([
      b.id,
      listSessionSegments(db.db, root.id)[0]?.id,
    ])
    expect(second.nextBeforeSeq).toBeNull()
    expect(listSessionHistory(db.db, root.id, { limit: 10_000 }).entries).toHaveLength(4)
    expect(SESSION_HISTORY_MAX_LIMIT).toBe(50)
  })

  it('serves a long history page from the (node_id, seq) index without scanning links', () => {
    const db = openDb()
    const root = seedNode(db, makeDir())
    const insert = db.db.prepare(
      `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at, ended_at)
       VALUES (?, ?, 't-1', ?, 'resume', 'claude', ?, ?, ?, ?)`
    )
    runAtomic(db.db, () => {
      for (let seq = 2; seq <= 2001; seq += 1) {
        insert.run(`seg-${seq}`, root.id, seq, `s-${seq}`, root.cwd, seq, seq + 1)
      }
    })
    db.db.exec('ANALYZE')
    const plan = (
      db.db
        .prepare(`EXPLAIN QUERY PLAN ${SESSION_HISTORY_PAGE_SQL}`)
        .all(root.id, 1500, 21) as Array<{
        detail: string
      }>
    ).map((row) => row.detail)
    expect(
      plan.some((detail) => /SEARCH s USING INDEX idx_node_session_segments/.test(detail))
    ).toBe(true)
    expect(plan.some((detail) => /^SCAN (l|r|p|rs)\b/.test(detail))).toBe(false)
    const page = listSessionHistory(db.db, root.id, { beforeSeq: 1500, limit: 20 })
    expect(page.entries.map((entry) => entry.seq)).toEqual(
      Array.from({ length: 20 }, (_, index) => 1499 - index)
    )
  })
})

describe('runAtomic', () => {
  it('nests as savepoints so an inner failure rolls back only its own writes', () => {
    const db = openDb()
    db.db.exec('CREATE TABLE atomic_probe (v TEXT)')
    const insert = (value: string) =>
      db.db.prepare('INSERT INTO atomic_probe (v) VALUES (?)').run(value)
    db.transaction(() => {
      insert('outer')
      expect(() =>
        db.transaction(() => {
          insert('inner')
          throw new Error('inner failure')
        })
      ).toThrow('inner failure')
      insert('after')
    })
    expect(() =>
      db.transaction(() => {
        insert('doomed')
        db.transaction(() => insert('doomed-inner'))
        throw new Error('outer failure')
      })
    ).toThrow('outer failure')
    const values = (db.db.prepare('SELECT v FROM atomic_probe').all() as Array<{ v: string }>).map(
      (row) => row.v
    )
    expect(values).toEqual(['outer', 'after'])
    expect(db.db.isTransaction).toBe(false)
  })
})
