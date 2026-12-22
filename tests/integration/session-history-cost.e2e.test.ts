import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { StatementSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { sharedSessionWindows } from '../../src/kernel/chat-session-windows.ts'
import { listSessionHistory, SESSION_HISTORY_PAGE_SQL } from '../../src/kernel/db-handoff-links.ts'
import { latestSegment, listSessionSegments } from '../../src/kernel/db-session-segments.ts'
import { getPendingHandoff } from '../../src/kernel/handoff-recovery.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'

type Kernel = Awaited<ReturnType<typeof bootstrapKernel>>

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
// Set to write the raw measurements, e.g. for the 0.8.13 kernel evidence.
const EVIDENCE_DIR = process.env.STUDIO_KERNEL_EVIDENCE_DIR?.trim() || null
const tempDirs: string[] = []
const kernels: Kernel[] = []
const savedEnv = new Map<string, string | undefined>()

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

const waitFor = async (predicate: () => boolean, what: string, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${what}`)
}

const setEnv = (key: string, value: string) => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  process.env[key] = value
}

afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.shutdown()
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Executed {
  sql: string
  ms: number
}

/** Records every statement execution, cached statements included, with its duration. */
const recordStatements = () => {
  const executed: Executed[] = []
  const proto = StatementSync.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >
  const originals = (['run', 'get', 'all', 'iterate'] as const).map(
    (name) => [name, proto[name]] as const
  )
  for (const [name, original] of originals) {
    proto[name] = function (this: StatementSync, ...args: unknown[]) {
      const started = performance.now()
      try {
        return original?.apply(this, args)
      } finally {
        executed.push({ sql: this.sourceSQL, ms: performance.now() - started })
      }
    }
  }
  return {
    take: () => executed.splice(0),
    stop: () => {
      for (const [name, original] of originals) if (original) proto[name] = original
    },
  }
}

const verbOf = (sql: string) => /^\s*(\w+)/.exec(sql)?.[1]?.toUpperCase() ?? '?'

const linkWork = (executed: Executed[]) => {
  const link = executed.filter((entry) => /\bnode_handoff_links\b/.test(entry.sql))
  const count = (verb: string) => link.filter((entry) => verbOf(entry.sql) === verb).length
  return {
    statements: executed.length,
    link_statements: link.length,
    link_insert: count('INSERT'),
    link_update: count('UPDATE'),
    link_select: count('SELECT'),
    link_delete: count('DELETE'),
    link_ms: Number(link.reduce((sum, entry) => sum + entry.ms, 0).toFixed(3)),
  }
}

const boot = async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'studio-history-cost-home-')))
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-history-cost-root-')))
  tempDirs.push(home, rootDir)
  for (const key of ['HOME', 'USERPROFILE', 'AGENT_STUDIO_HOME']) setEnv(key, home)
  const kernel = await bootstrapKernel({
    dbPath: join(home, 'studio.db'),
    masterToken: 'history-cost-token',
    autoRestore: false,
  })
  kernels.push(kernel)
  for (const id of ['fake-cli', 'fake-cli-b']) {
    kernel.service.upsertPreset({
      id,
      display_name: id,
      command: process.execPath,
      args: [fixturePath],
    })
  }
  const project = kernel.service.createProject({ name: 'history-cost', root_dir: rootDir })
  return { kernel, project }
}

const median = (samples: number[]) => {
  const sorted = [...samples].sort((a, b) => a - b)
  return Number((sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(3))
}

const timeIt = (runs: number, fn: () => unknown) => {
  fn()
  const samples: number[] = []
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now()
    fn()
    samples.push(performance.now() - started)
  }
  return { median_ms: median(samples), max_ms: Number(Math.max(...samples).toFixed(3)), runs }
}

const writeEvidence = (name: string, data: unknown) => {
  if (!EVIDENCE_DIR) return
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  writeFileSync(join(EVIDENCE_DIR, name), `${JSON.stringify(data, null, 2)}\n`)
}

describe('handoff history cost on real SQLite and PTYs', () => {
  it('keeps ordinary launches free of link work; a context handoff adds one INSERT and one UPDATE', async () => {
    const { kernel, project } = await boot()
    const recorder = recordStatements()
    const phases: Record<string, ReturnType<typeof linkWork>> = {}
    try {
      const { task, root } = await kernel.service.createTask({
        project_id: project.id,
        name: 'cost',
        root_name: 'boss',
        preset_id: 'fake-cli',
      })
      await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'), 'root launch')
      phases.task_root_launch = linkWork(recorder.take())

      const worker = await kernel.service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'worker', preset_id: 'fake-cli' },
        root.id
      )
      await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker'), 'recruit')
      phases.recruit_launch = linkWork(recorder.take())

      await kernel.service.restartNode(task.id, worker.id)
      await waitFor(() => kernel.db.getNode(worker.id)?.status !== 'starting', 'restart')
      phases.restart = linkWork(recorder.take())

      await kernel.service.handoffNode({
        task_id: task.id,
        target: worker.id,
        handoff: false,
        preset_id: 'fake-cli-b',
      })
      await waitFor(() => kernel.pty.isLive(worker.id), 'plain switch')
      phases.plain_switch = linkWork(recorder.take())

      const handed = await kernel.service.handoffNode({
        task_id: task.id,
        target: worker.id,
        handoff: true,
        preset_id: 'fake-cli',
        handoff_note: 'cost probe',
      })
      expect(handed.handoff_queued).toBe(true)
      await waitFor(() => !getPendingHandoff(kernel.db, worker.id), 'prompt delivery')
      phases.context_handoff = linkWork(recorder.take())
    } finally {
      recorder.stop()
    }

    for (const phase of ['task_root_launch', 'recruit_launch', 'restart'] as const) {
      expect(phases[phase]?.link_statements, phase).toBe(0)
    }
    // A plain switch writes and reads no link; today it still settles one by key (0 rows).
    expect(phases.plain_switch).toMatchObject({ link_insert: 0, link_select: 0, link_delete: 0 })
    expect(phases.plain_switch?.link_update).toBeLessThanOrEqual(1)
    expect(phases.context_handoff).toMatchObject({
      link_statements: 2,
      link_insert: 1,
      link_update: 1,
      link_select: 0,
      link_delete: 0,
    })
    writeEvidence('launch-handoff-cost.json', phases)
  }, 60_000)

  it('pages a 2,500-segment history from the (node_id, seq) index with keyed link joins', async () => {
    const { kernel, project } = await boot()
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'history',
      root_name: 'boss',
      preset_id: 'fake-cli',
    })
    const nodes = [root.id]
    for (let i = 0; i < 20; i += 1) {
      const peer = await kernel.service.recruit(
        {
          task_id: task.id,
          parent_id: root.id,
          name: `peer-${i}`,
          preset_id: 'fake-cli',
          start: false,
        },
        root.id
      )
      nodes.push(peer.id)
    }
    const db = kernel.db.db
    db.prepare('DELETE FROM node_session_segments').run()
    const insertSegment = db.prepare(
      `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd,
         started_at, ended_at, materialized) VALUES (?, ?, ?, ?, ?, 'fake-cli', ?, ?, ?, ?, 1)`
    )
    const insertLink = db.prepare(
      `INSERT INTO node_handoff_links (segment_id, node_id, previous_segment_id, previous_session_id,
         handoff_file, source_launch, outcome, return_status, returned_segment_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'switched', ?, ?, ?, ?)`
    )
    const source = JSON.stringify({ preset_id: 'fake-cli', cwd: root.cwd, mode: 'default' })
    const KINDS = ['handoff', 'return', 'resume', 'clear', 'handoff', 'launch'] as const
    const seed = (nodeId: string, count: number) => {
      for (let seq = 1; seq <= count; seq += 1) {
        const kind = seq === 1 ? 'launch' : (KINDS[seq % KINDS.length] ?? 'launch')
        const id = `${nodeId}-seg-${seq}`
        // A return reuses the session two segments back, like a real one-step return.
        const session = kind === 'return' ? `${nodeId}-s-${seq - 2}` : `${nodeId}-s-${seq}`
        insertSegment.run(
          id,
          nodeId,
          task.id,
          seq,
          kind,
          session,
          root.cwd,
          seq * 1000,
          seq === count ? null : seq * 1000 + 999
        )
        if (kind !== 'handoff') continue
        const returned = KINDS[(seq + 1) % KINDS.length] === 'return' && seq < count
        insertLink.run(
          id,
          nodeId,
          `${nodeId}-seg-${seq - 1}`,
          `${nodeId}-s-${seq - 1}`,
          source,
          returned ? 'returned' : null,
          returned ? `${nodeId}-seg-${seq + 1}` : null,
          seq * 1000,
          seq * 1000
        )
      }
    }
    db.exec('BEGIN IMMEDIATE')
    seed(root.id, 2500)
    for (const peer of nodes.slice(1)) seed(peer, 100)
    db.exec('COMMIT')

    const plan = (sql: string, ...params: Array<string | number>) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map(
        (row) => row.detail
      )
    const queries = {
      history_first_page: [SESSION_HISTORY_PAGE_SQL, root.id, Number.MAX_SAFE_INTEGER, 21],
      history_deep_page: [SESSION_HISTORY_PAGE_SQL, root.id, 120, 21],
      timeline_segments: [
        'SELECT * FROM node_session_segments WHERE node_id = ? ORDER BY seq ASC',
        root.id,
      ],
      latest_segment: [
        'SELECT * FROM node_session_segments WHERE node_id = ? ORDER BY seq DESC LIMIT 1',
        root.id,
      ],
      next_seq: [
        'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM node_session_segments WHERE node_id = ?',
        root.id,
      ],
      link_by_segment: [
        'SELECT * FROM node_handoff_links WHERE segment_id = ?',
        `${root.id}-seg-10`,
      ],
      open_session_elsewhere: [
        'SELECT 1 FROM node_session_segments WHERE session_id = ? AND ended_at IS NULL AND node_id != ? LIMIT 1',
        `${root.id}-s-2500`,
        nodes[1] ?? '',
      ],
    } satisfies Record<string, [string, ...Array<string | number>]>
    const plans = () =>
      Object.fromEntries(
        Object.entries(queries).map(([name, [sql, ...params]]) => [name, plan(sql, ...params)])
      ) as Record<keyof typeof queries, string[]>
    const cold = plans()
    db.exec('ANALYZE')
    const analyzed = plans()

    for (const current of [cold, analyzed]) {
      for (const [name, details] of Object.entries(current)) {
        expect(
          details.some((detail) => /^SCAN /.test(detail)),
          `${name}: ${details}`
        ).toBe(false)
        expect(
          details.some((detail) => /TEMP B-TREE/.test(detail)),
          `${name}: ${details}`
        ).toBe(false)
      }
      expect(current.history_first_page[0]).toMatch(
        /SEARCH s USING INDEX idx_node_session_segments \(node_id=\? AND seq<\?\)/
      )
    }

    const first = listSessionHistory(db, root.id, { limit: 20 })
    expect(first.entries.map((entry) => entry.seq)).toEqual(
      Array.from({ length: 20 }, (_, i) => 2500 - i)
    )
    let pages = 1
    let cursor = first.nextBeforeSeq
    while (cursor !== null) {
      cursor = listSessionHistory(db, root.id, { beforeSeq: cursor, limit: 50 }).nextBeforeSeq
      pages += 1
    }
    expect(pages).toBe(1 + Math.ceil(2480 / 50))
    const linked = first.entries.find((entry) => entry.handoff?.return_status === 'returned')
    expect(linked?.handoff?.returned_segment_id).toBeTruthy()

    const segments = listSessionSegments(db, root.id)
    const timings = {
      history_first_page: timeIt(200, () => listSessionHistory(db, root.id, { limit: 20 })),
      history_deep_page: timeIt(200, () =>
        listSessionHistory(db, root.id, { beforeSeq: 120, limit: 20 })
      ),
      history_max_page: timeIt(200, () => listSessionHistory(db, root.id, { limit: 50 })),
      latest_segment: timeIt(200, () => latestSegment(db, root.id)),
      // The chat timeline re-reads the full list on every 500 ms poll of a subscribed node.
      timeline_segments_2500: timeIt(100, () => listSessionSegments(db, root.id)),
      shared_session_windows_2500: timeIt(100, () => sharedSessionWindows(segments)),
    }
    writeEvidence('history-plans.json', {
      dataset: {
        segments_total: Number(
          (db.prepare('SELECT COUNT(*) AS n FROM node_session_segments').get() as { n: number }).n
        ),
        links_total: Number(
          (db.prepare('SELECT COUNT(*) AS n FROM node_handoff_links').get() as { n: number }).n
        ),
        main_node_segments: segments.length,
        nodes: nodes.length,
      },
      plans: { without_analyze: cold, with_analyze: analyzed },
      timings,
      sqlite: (db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
    })
  }, 60_000)
})
