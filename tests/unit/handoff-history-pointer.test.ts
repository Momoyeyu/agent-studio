import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { toHandoffSourceLaunch } from '../../src/kernel/db-handoff-links.ts'
import { recordHandoffSegment } from '../../src/kernel/db-handoff-segments.ts'
import { ensureNodeSessionSegment } from '../../src/kernel/db-session-segments.ts'
import {
  buildHandoffPrompt,
  HANDOFF_PROMPT_BYTES,
  type HandoffContext,
  type HandoffPromptContext,
} from '../../src/kernel/handoff-brief.ts'
import { hasOlderHandoff, OLDER_HANDOFF_SQL } from '../../src/kernel/handoff-plan.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const POINTER = 'Older handoffs if needed: studio history.'

const input: HandoffPromptContext = {
  nodeId: 'n-test',
  nodeName: 'Engineering',
  nodeRole: 'worker',
  taskName: 'Desktop',
  isTeamTask: true,
  previousCliLabel: 'Codex',
  previousBrand: 'codex',
  previousSessionId: '617cb362-5db2-4824-a326-aba06d888bec',
  transcriptPaths: ['/private/native/conversation.jsonl'],
  terminalLogPath: null,
  terminalLogBytes: 0,
  handoffNote: 'Scope: finish the parser tests. Report to the lead.',
  handoffFilePath: '.agent-studio/tasks/t-1/handoffs/20261222T143521Z-n-test-abc/handoff.md',
}

const evidence: HandoffContext = {
  status: 'running',
  turns: [
    { kind: 'user', text: 'Publish a report without changing the fixtures.' },
    { kind: 'final', text: 'Baseline is green. Final packaging still needs approval.' },
    { kind: 'user', text: 'Check the desktop build. Wait before publishing.' },
    { kind: 'progress', text: 'I am checking the build.' },
  ],
  studio: [{ kind: 'report', from: 'QA', text: 'Test result' }],
}

const checkBudget = (prompt: string) => {
  expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(HANDOFF_PROMPT_BYTES)
  expect(prompt).not.toContain('�')
}

describe('older handoff pointer in the handoff prompt', () => {
  it('adds exactly one 42-byte source line after the brief, and only when asked', () => {
    const base = buildHandoffPrompt(input)
    expect(buildHandoffPrompt({ ...input, hasOlderHandoffs: false })).toBe(base)
    expect(base).not.toContain('studio history')

    const prompt = buildHandoffPrompt({ ...input, hasOlderHandoffs: true })
    checkBudget(prompt)
    const lines = prompt.split('\n')
    const brief = lines.findIndex((line) => line.startsWith('Brief if needed: '))
    expect(lines[brief + 1]).toBe(POINTER)
    expect(lines.filter((line) => line.includes('studio history'))).toHaveLength(1)
    expect(Buffer.byteLength(prompt) - Buffer.byteLength(base)).toBe(42)
    expect(prompt.replace(`${POINTER}\n`, '')).toBe(base)
  })

  it.each([
    'continue',
    'request failed (400): request body too large',
    null,
  ])('keeps the latest request and result inside the budget with a long path (%s)', (handoffNote) => {
    const prompt = buildHandoffPrompt({
      ...input,
      handoffNote,
      context: evidence,
      hasOlderHandoffs: true,
      handoffFilePath: `/repo/${'nested/'.repeat(70)}handoffs/switch-id/handoff.md`,
    })
    checkBudget(prompt)
    expect(prompt).toContain('Check the desktop build')
    expect(prompt).toContain('Baseline is green')
    if (handoffNote) expect(prompt).toContain(handoffNote)
  })

  it('keeps an oversized scoped note and its full-note pointer next to the history line', () => {
    const handoffNote = `Scope: ${'keep the migration order intact; '.repeat(80)}`
    const without = buildHandoffPrompt({ ...input, handoffNote })
    const prompt = buildHandoffPrompt({ ...input, handoffNote, hasOlderHandoffs: true })
    checkBudget(prompt)
    expect(prompt).toContain(POINTER)
    expect(prompt).toContain('> Handoff note excerpt: Scope: keep the migration order')
    expect(prompt).toContain('Read the full note via the brief before acting.')
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(Buffer.byteLength(without) + 42)
  })
})

describe('older handoff gate', () => {
  const dbs: StudioDb[] = []
  const dirs: string[] = []

  afterEach(() => {
    for (const db of dbs.splice(0)) db.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const seed = () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'studio-handoff-pointer-')))
    dirs.push(cwd)
    const db = new StudioDb(':memory:')
    dbs.push(db)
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
    }
    const task = { id: 't-1', project_id: project.id, name: 't-1', root_node_id: root.id }
    db.insertTaskWithRoot({ ...task, created_at: now, updated_at: now }, root, 'auth')
    const { node: peer } = db.createNode({
      ...root,
      id: 'n-peer',
      parent_id: root.id,
      name: 'peer',
      role: 'worker',
    })
    return { db, root, peer }
  }

  const handoff = (db: StudioDb, node: AgentNode, link: boolean) =>
    recordHandoffSegment(db.db, node.id, {
      handoff: true,
      fromPresetId: node.preset_id,
      previousSessionId: null,
      note: 'Claude Code → Codex',
      ...(link ? { link: { handoffFile: null, sourceLaunch: toHandoffSourceLaunch(node) } } : {}),
    })

  it('needs a second handoff of the same node; plain switches and peers never count', () => {
    const { db, root, peer } = seed()
    ensureNodeSessionSegment(db.db, { ...root, session_id: 'sess-a' })
    expect(hasOlderHandoff(db, root.id)).toBe(false)

    handoff(db, root, true)
    expect(hasOlderHandoff(db, root.id)).toBe(false)
    recordHandoffSegment(db.db, root.id, {
      handoff: false,
      fromPresetId: root.preset_id,
      previousSessionId: null,
      note: null,
    })
    handoff(db, peer, true)
    handoff(db, peer, true)
    expect(hasOlderHandoff(db, root.id)).toBe(false)

    // A legacy (unlinked) handoff row is still an older handoff for the next one.
    handoff(db, root, false)
    expect(hasOlderHandoff(db, root.id)).toBe(true)
    expect(hasOlderHandoff(db, peer.id)).toBe(true)
  })

  it('walks the (node_id, seq) index from the newest row without sorting or scanning the table', () => {
    const { db, root } = seed()
    const plan = (
      db.db.prepare(`EXPLAIN QUERY PLAN ${OLDER_HANDOFF_SQL}`).all(root.id) as Array<{
        detail: string
      }>
    ).map((row) => row.detail)
    expect(plan).toEqual([
      expect.stringMatching(/^SEARCH node_session_segments USING INDEX idx_node_session_segments/),
    ])
  })
})
