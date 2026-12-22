import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type CallerContext, dispatchRpc, type RpcBody } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { upsertNodeDraft } from '../../src/kernel/db-drafts.ts'
import { getHandoffLink } from '../../src/kernel/db-handoff-links.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import {
  listSessionSegments,
  onSessionSegmentTransition,
  type SessionSegmentTransition,
} from '../../src/kernel/db-session-segments.ts'
import { getPendingHandoff } from '../../src/kernel/handoff-recovery.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { parseHandoffReturnError } from '../../src/shared/session-history.ts'
import type {
  AgentNode,
  HandoffReturnResult,
  SessionHistoryPage,
  SessionSources,
} from '../../src/shared/types.ts'

const dirs: string[] = []
const dbs: StudioDb[] = []
const DESKTOP: CallerContext = { isMaster: true, node: null }

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

let claudeHome = ''

beforeEach(() => {
  claudeHome = makeDir('studio-return-claude-')
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
  vi.stubEnv('HOME', makeDir('studio-return-home-'))
  vi.stubEnv('AGENT_STUDIO_HOME', makeDir('studio-return-studio-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const transcriptPath = (cwd: string, sessionId: string) =>
  join(claudeHome, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`)

const writeTranscript = (cwd: string, sessionId: string) => {
  const file = transcriptPath(cwd, sessionId)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, `{"type":"user","sessionId":"${sessionId}"}\n`)
}

const createFixture = () => {
  const cwd = makeDir('studio-return-cwd-')
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const project = db.createProject({ name: 'p', root_dir: cwd })
  const now = Date.now()
  const root = {
    id: 'n-root',
    task_id: 't-1',
    parent_id: null,
    name: 'root',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: 'a-model',
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'idle',
    session_id: null,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
  } satisfies AgentNode
  const task = { id: 't-1', project_id: project.id, name: 't-1', root_node_id: root.id }
  db.insertTaskWithRoot({ ...task, created_at: now, updated_at: now }, root, 'secret')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  vi.spyOn(pty, 'flushSessionCapture').mockImplementation(() => null)
  const isLive = vi.spyOn(pty, 'isLive').mockReturnValue(true)
  const stop = vi.spyOn(pty, 'stop').mockResolvedValue()
  const start = vi.spyOn(pty, 'start').mockResolvedValue()
  const notice = vi.spyOn(pty, 'appendNotice').mockImplementation(() => null)
  const submit = vi.spyOn(pty, 'submitPrompt').mockResolvedValue('delivered')
  const waitExit = vi.spyOn(pty, 'waitForProcessExit').mockResolvedValue('survived')
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const rpc = <T>(method: string, body: RpcBody, ctx: CallerContext = DESKTOP) =>
    dispatchRpc(method, { task_id: 't-1', target: root.id, ...body }, ctx, {
      service,
      broadcast: () => {},
    }) as Promise<T>
  const bind = (sessionId: string) => {
    expect(claimNodeSession(db, root.id, sessionId).ok).toBe(true)
    writeTranscript(cwd, sessionId)
  }
  /** A desktop handoff through the real coordinator, then the successor binds its session. */
  const handoff = async (model: string, sessionId: string) => {
    const result = await service.handoffNode({
      task_id: 't-1',
      target: root.id,
      handoff: true,
      model,
    })
    bind(sessionId)
    return result
  }
  return {
    db,
    cwd,
    root,
    service,
    rpc,
    bind,
    handoff,
    stop,
    start,
    submit,
    isLive,
    notice,
    waitExit,
  }
}

const reasonOf = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return parseHandoffReturnError((error as { code?: string }).code) ?? String(error)
  }
  return 'resolved'
}

const seedChain = async () => {
  const fixture = createFixture()
  fixture.bind('sess-a')
  await fixture.handoff('b-model', 'sess-b')
  await fixture.handoff('c-model', 'sess-c')
  const d = await fixture.handoff('d-model', 'sess-d')
  const segments = listSessionSegments(fixture.db.db, fixture.root.id)
  return { ...fixture, d, segments, dId: segments[3]?.id ?? '', cId: segments[2]?.id ?? '' }
}

describe('one-step handoff return', () => {
  it('records linked A→B→C→D handoffs and returns D→C exactly once', async () => {
    const { db, root, rpc, d, dId, cId, segments, start } = await seedChain()
    expect(segments.map((segment) => segment.kind)).toEqual([
      'launch',
      'handoff',
      'handoff',
      'handoff',
    ])
    expect(d.handoff_state?.segment_id).toBe(dId)
    expect(getHandoffLink(db.db, dId)).toMatchObject({
      outcome: 'switched',
      previous_segment_id: cId,
    })

    const history = await rpc<SessionHistoryPage>('node.sessionHistory', {})
    expect(history.return_eligibility).toMatchObject({
      segment_id: dId,
      available: true,
      reason: null,
      target: { segment_id: cId, session_id: 'sess-c' },
    })
    start.mockClear()
    const result = await rpc<HandoffReturnResult>('node.returnHandoff', { segment_id: dId })
    expect(result.segment).toMatchObject({ kind: 'return', session_id: 'sess-c', ended_at: null })
    expect(result.previous_segment_id).toBe(cId)
    expect(result.node).toMatchObject({ session_id: 'sess-c', model: 'c-model' })
    expect(start).toHaveBeenCalledTimes(1)
    const after = listSessionSegments(db.db, root.id)
    expect(after.map((segment) => segment.kind)).toEqual([
      'launch',
      'handoff',
      'handoff',
      'handoff',
      'return',
    ])
    expect(after[3]?.ended_at).not.toBeNull()
    expect(getHandoffLink(db.db, dId)).toMatchObject({
      return_status: 'returned',
      returned_segment_id: result.segment.id,
    })

    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('already_returned')
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: result.segment.id }))).toBe(
      'not_linked'
    )
    const later = await rpc<SessionHistoryPage>('node.sessionHistory', {})
    expect(later.return_eligibility).toBeNull()
    expect(later.entries[0]?.returned_from).toEqual({ segment_id: dId, seq: 4 })
  })

  it('reports each blocking gate without changing state', async () => {
    const fixture = await seedChain()
    const { db, root, rpc, dId, cId, cwd, service } = fixture
    const blockedBy = (body: RpcBody = { segment_id: dId }) =>
      reasonOf(rpc('node.returnHandoff', body))
    expect(await blockedBy({ segment_id: cId })).toBe('not_latest')

    rmSync(transcriptPath(cwd, 'sess-c'))
    expect(await blockedBy()).toBe('transcript_missing')
    writeTranscript(cwd, 'sess-c')

    upsertNodeDraft(db.db, root.id, 't-1', 'unsent words')
    expect(await blockedBy()).toBe('draft_pending')
    db.db.prepare('DELETE FROM node_drafts').run()

    const probe = vi.spyOn(service, 'assertCliLaunchable').mockRejectedValueOnce(new Error('gone'))
    expect(await blockedBy()).toBe('cli_unavailable')
    probe.mockRestore()

    const source = (patch: Record<string, unknown>) => {
      const link = db.db
        .prepare('SELECT source_launch FROM node_handoff_links WHERE segment_id = ?')
        .get(dId) as { source_launch: string }
      db.db
        .prepare('UPDATE node_handoff_links SET source_launch = ? WHERE segment_id = ?')
        .run(JSON.stringify({ ...JSON.parse(link.source_launch), ...patch }), dId)
    }
    source({ cwd: join(cwd, 'removed') })
    expect(await blockedBy()).toBe('cwd_missing')
    source({ cwd, custom_command: true })
    expect(await blockedBy()).toBe('custom_command')
    source({ custom_command: false })
    db.db.prepare("UPDATE node_handoff_links SET outcome = 'failed' WHERE segment_id = ?").run(dId)
    expect(await blockedBy()).toBe('not_switched')
    db.db
      .prepare("UPDATE node_handoff_links SET outcome = 'switched' WHERE segment_id = ?")
      .run(dId)

    expect(listSessionSegments(db.db, root.id).at(-1)?.id).toBe(dId)
    expect(db.getNode(root.id)).toMatchObject({ session_id: 'sess-d', model: 'd-model' })
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('resolved')
  })

  it('refuses a contested predecessor session', async () => {
    const { db, root, rpc, dId, service } = await seedChain()
    await service.recruit({ task_id: 't-1', parent_id: root.id, name: 'peer', start: false })
    const peer = db.getNodeByName('t-1', 'peer') as AgentNode
    db.db.prepare("UPDATE nodes SET session_id = 'sess-c' WHERE id = ?").run(peer.id)
    const history = await rpc<SessionHistoryPage>('node.sessionHistory', {})
    expect(history.return_eligibility?.reason).toBe('session_claimed')
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('session_claimed')
    expect(getHandoffLink(db.db, dId)?.return_status).toBeNull()
  })

  it('admits exactly one of two concurrent submissions', async () => {
    const { db, root, rpc, dId, stop } = await seedChain()
    let releaseStop: () => void = () => {}
    stop.mockImplementationOnce(() => new Promise<void>((resolve) => (releaseStop = resolve)))
    const first = rpc<HandoffReturnResult>('node.returnHandoff', { segment_id: dId })
    const second = reasonOf(rpc('node.returnHandoff', { segment_id: dId }))
    expect(await second).toBe('in_progress')
    releaseStop()
    expect((await first).segment.kind).toBe('return')
    const kinds = listSessionSegments(db.db, root.id).map((segment) => segment.kind)
    expect(kinds.filter((kind) => kind === 'return')).toHaveLength(1)
  })

  it('restores the later session after a failed predecessor start and allows a retry', async () => {
    const { db, root, rpc, dId, start } = await seedChain()
    start.mockClear()
    start.mockRejectedValueOnce(new Error('spawn exploded'))
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('start_failed')
    expect(start).toHaveBeenCalledTimes(2)
    const segments = listSessionSegments(db.db, root.id)
    expect(segments.map((segment) => segment.kind)).not.toContain('return')
    expect(segments.at(-1)).toMatchObject({ id: dId, ended_at: null, session_id: 'sess-d' })
    expect(db.getNode(root.id)).toMatchObject({ session_id: 'sess-d', model: 'd-model' })
    expect(getHandoffLink(db.db, dId)).toMatchObject({
      return_status: 'failed',
      returned_segment_id: null,
    })
    expect(getHandoffLink(db.db, dId)?.return_error).toContain('spawn exploded')
    const retried = await rpc<HandoffReturnResult>('node.returnHandoff', { segment_id: dId })
    expect(retried.node.session_id).toBe('sess-c')
  })

  it('drops a queued handoff prompt so it cannot resurface in the restored session', async () => {
    const fixture = createFixture()
    fixture.bind('sess-a')
    await fixture.handoff('b-model', 'sess-b')
    fixture.submit.mockImplementation(() => new Promise(() => {}))
    const result = await fixture.handoff('c-model', 'sess-c')
    const pending = getPendingHandoff(fixture.db, fixture.root.id)
    expect(pending).not.toBeNull()
    expect(fixture.service.snapshot().handoffs?.map((state) => state.node_id)).toContain(
      fixture.root.id
    )
    await fixture.rpc('node.returnHandoff', { segment_id: result.handoff_state?.segment_id })
    expect(getPendingHandoff(fixture.db, fixture.root.id)).toBeNull()
    const message = fixture.db.db
      .prepare('SELECT delivery FROM messages WHERE id = ?')
      .get(pending?.message_id ?? '') as { delivery: string }
    expect(message.delivery).toBe('failed')
    expect(fixture.service.snapshot().handoffs?.map((state) => state.node_id)).not.toContain(
      fixture.root.id
    )
  })

  it('scopes agents to their own history and keeps the return desktop-only', async () => {
    const { db, root, rpc, dId, cwd, service } = await seedChain()
    await service.recruit({ task_id: 't-1', parent_id: root.id, name: 'child', start: false })
    const child = db.getNodeByName('t-1', 'child') as AgentNode
    const asChild: CallerContext = { isMaster: false, node: child }
    await expect(rpc('node.sessionHistory', { target: root.id }, asChild)).rejects.toThrow(
      'Permission denied'
    )
    const own = await rpc<SessionHistoryPage>('node.sessionHistory', { target: undefined }, asChild)
    expect(own.node_id).toBe(child.id)
    expect(own).not.toHaveProperty('return_eligibility')
    await expect(rpc('node.returnHandoff', { segment_id: dId }, asChild)).rejects.toThrow(
      'desktop/master'
    )

    const sources = await rpc<SessionSources>('node.sessionSources', { segment_id: dId })
    expect(sources.handoff_file?.replaceAll('\\', '/')).toMatch(
      /handoffs\/[^/]+-n-root-[^/]+\/handoff\.md$/
    )
    expect(sources.transcripts).toEqual([realpathSync(transcriptPath(cwd, 'sess-d'))])
    expect(sources.previous?.transcripts).toEqual([realpathSync(transcriptPath(cwd, 'sess-c'))])
    db.db
      .prepare('UPDATE node_handoff_links SET handoff_file = ? WHERE segment_id = ?')
      .run(transcriptPath(cwd, 'sess-d'), dId)
    const forged = await rpc<SessionSources>('node.sessionSources', { segment_id: dId })
    expect(forged.handoff_file).toBeNull()
  })
  it('treats a start that never spawned or reported a session issue as a failed return', async () => {
    const { db, root, rpc, dId, start, isLive, notice } = await seedChain()
    notice.mockClear()
    start.mockImplementationOnce(async () => {
      isLive.mockReturnValue(false)
    })
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('start_failed')
    expect(db.getNode(root.id)).toMatchObject({ session_id: 'sess-d', model: 'd-model' })
    expect(listSessionSegments(db.db, root.id).at(-1)).toMatchObject({ id: dId, ended_at: null })

    isLive.mockReturnValue(true)
    start.mockImplementationOnce(async () => {
      db.updateNode(root.id, { status: 'stopped', session_issue: 'owner_conflict' })
    })
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('start_failed')
    expect(db.getNode(root.id)).toMatchObject({ session_id: 'sess-d', session_issue: null })
    expect(getHandoffLink(db.db, dId)?.return_error).toContain('owner_conflict')
    expect(notice).not.toHaveBeenCalled()
  })

  it('announces the return transition only after a real start', async () => {
    const { rpc, dId, start } = await seedChain()
    const seen: SessionSegmentTransition[] = []
    const off = onSessionSegmentTransition((transition) => seen.push(transition))
    try {
      start.mockRejectedValueOnce(new Error('no spawn'))
      await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))
      expect(seen.some((transition) => transition.next.kind === 'return')).toBe(false)
      let startedAt = 0
      start.mockImplementationOnce(async () => {
        startedAt = seen.length
      })
      await rpc('node.returnHandoff', { segment_id: dId })
      const forward = seen.findIndex((transition) => transition.next.kind === 'return')
      expect(forward).toBeGreaterThanOrEqual(startedAt)
    } finally {
      off()
    }
  })

  it('re-checks target and drafts after the async CLI probe, before stopping', async () => {
    const { db, root, rpc, dId, stop, service, bind } = await seedChain()
    stop.mockClear()
    const probe = vi.spyOn(service, 'assertCliLaunchable')
    probe.mockImplementationOnce(async () => {
      upsertNodeDraft(db.db, root.id, 't-1', 'typed during the probe')
    })
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('draft_pending')
    db.db.prepare('DELETE FROM node_drafts').run()
    probe.mockImplementationOnce(async () => bind('sess-d2'))
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('not_latest')
    expect(stop).not.toHaveBeenCalled()
  })

  it('keeps a draft flushed while stopping with the later session', async () => {
    const { db, root, rpc, dId, stop, start } = await seedChain()
    start.mockClear()
    stop.mockImplementationOnce(async () => {
      upsertNodeDraft(db.db, root.id, 't-1', 'flushed on stop')
    })
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('draft_pending')
    expect(start).toHaveBeenCalledTimes(1)
    expect(db.getNode(root.id)?.session_id).toBe('sess-d')
    expect(listSessionSegments(db.db, root.id).map((segment) => segment.kind)).not.toContain(
      'return'
    )
  })

  it('never interleaves a return with a handoff of the same node', async () => {
    const { rpc, dId, stop, service, root } = await seedChain()
    stop.mockClear()
    let releaseStop: () => void = () => {}
    stop.mockImplementationOnce(() => new Promise<void>((resolve) => (releaseStop = resolve)))
    const handoff = service.handoffNode({ task_id: 't-1', target: root.id, handoff: true })
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('in_progress')
    releaseStop()
    await handoff

    const latest = (await rpc<SessionHistoryPage>('node.sessionHistory', {})).entries[0]
    stop.mockImplementationOnce(() => new Promise<void>((resolve) => (releaseStop = resolve)))
    const returning = rpc('node.returnHandoff', { segment_id: latest?.segment_id })
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(2))
    await expect(
      service.handoffNode({ task_id: 't-1', target: root.id, handoff: true })
    ).rejects.toThrow('Another session switch is running')
    releaseStop()
    await returning
  })

  it('offers only regular sibling files inside the validated artifact directory', async () => {
    const { rpc, dId, cwd } = await seedChain()
    const sources = await rpc<SessionSources>('node.sessionSources', { segment_id: dId })
    const outside = join(cwd, 'outside.txt')
    writeFileSync(outside, 'not an artifact')
    symlinkSync(outside, join(dirname(sources.handoff_file ?? ''), 'handoff-note.txt'))
    const linked = await rpc<SessionSources>('node.sessionSources', { segment_id: dId })
    expect(linked.note_file).toBeNull()
    expect(linked.handoff_file).toBe(sources.handoff_file)
  })
  it('reverts to the exact later-session state when the predecessor exits in the survival window', async () => {
    const { db, root, rpc, dId, start, isLive, waitExit } = await seedChain()
    const before = db.getNode(root.id) as AgentNode
    start.mockClear()
    waitExit.mockImplementationOnce(async () => {
      isLive.mockReturnValue(false)
      db.updateNode(root.id, { status: 'exited', exit_code: 1, session_issue: 'spawn_fault' })
      return 'exited'
    })
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('start_failed')
    expect(waitExit).toHaveBeenCalledWith(root.id, 1500)
    expect(getHandoffLink(db.db, dId)?.return_error).toContain('exited (1)')
    expect(db.getNode(root.id)).toMatchObject({
      session_id: 'sess-d',
      model: 'd-model',
      status: before.status,
      exit_code: before.exit_code,
      session_issue: null,
    })
    expect(start).toHaveBeenCalledTimes(2)
    isLive.mockReturnValue(true)
    const retried = await rpc<HandoffReturnResult>('node.returnHandoff', { segment_id: dId })
    expect(retried.node).toMatchObject({ session_id: 'sess-c', model: 'c-model' })
  })
  it('keeps a custom startup command out of labels, prompt, artifact, messages and history', async () => {
    const fixture = createFixture()
    fixture.db.updateNode(fixture.root.id, { startup_command: 'SECRET_TOKEN=abc claude' })
    fixture.bind('sess-a')
    fixture.notice.mockClear()
    const result = await fixture.handoff('b-model', 'sess-b')
    const state = result.handoff_state
    const messages = fixture.db.db.prepare('SELECT body FROM messages').all() as Array<{
      body: string
    }>
    const history = await fixture.rpc<SessionHistoryPage>('node.sessionHistory', {})
    const surfaces = {
      labels: `${state?.from_label} ${state?.to_label}`,
      prompt: state?.prompt ?? '',
      artifact: readFileSync(result.handoff_file ?? '', 'utf8'),
      messages: messages.map((message) => message.body).join('\n'),
      notices: JSON.stringify(fixture.notice.mock.calls),
      history: JSON.stringify(history),
    }
    for (const [surface, text] of Object.entries(surfaces)) {
      expect(text, surface).toBeTruthy()
      expect(text, surface).not.toContain('SECRET_TOKEN')
    }
    expect(history.entries[0]?.note).toBe(`${state?.from_label} → ${state?.to_label}`)
    expect(history.entries[0]?.handoff?.source).toMatchObject({ custom_command: true })
    expect(history.return_eligibility?.reason).toBe('custom_command')
  })
  it('reports a predecessor that never spawned without the stale successor exit code', async () => {
    const { db, root, rpc, dId, stop, start, isLive } = await seedChain()
    stop.mockImplementationOnce(async () => {
      db.updateNode(root.id, { status: 'stopped', exit_code: 129 })
    })
    start.mockImplementationOnce(async () => {
      isLive.mockReturnValue(false)
      db.updateNode(root.id, { status: 'stopped', session_issue: 'missing_transcript' })
    })
    expect(await reasonOf(rpc('node.returnHandoff', { segment_id: dId }))).toBe('start_failed')
    const error = getHandoffLink(db.db, dId)?.return_error ?? ''
    expect(error).toContain('did not start (missing_transcript)')
    expect(error).not.toContain('129')
  })

  it('keeps the handoff banner after a reverted return so its prompt can be retried', async () => {
    const fixture = createFixture()
    fixture.bind('sess-a')
    await fixture.handoff('b-model', 'sess-b')
    fixture.submit.mockImplementation(() => new Promise(() => {}))
    const result = await fixture.handoff('c-model', 'sess-c')
    fixture.start.mockRejectedValueOnce(new Error('spawn exploded'))
    const segmentId = result.handoff_state?.segment_id
    expect(await reasonOf(fixture.rpc('node.returnHandoff', { segment_id: segmentId }))).toBe(
      'start_failed'
    )
    expect(getPendingHandoff(fixture.db, fixture.root.id)).toBeNull()
    const banners = fixture.service.snapshot().handoffs ?? []
    expect(banners.map((state) => state.node_id)).toContain(fixture.root.id)
    fixture.submit.mockResolvedValue('delivered')
    const retried = await fixture.service.retryHandoff('t-1', fixture.root.id)
    expect(retried.prompt).toBe(result.handoff_state?.prompt)
    expect(fixture.submit).toHaveBeenLastCalledWith(
      fixture.root.id,
      result.handoff_state?.prompt,
      expect.anything()
    )
  })
})
