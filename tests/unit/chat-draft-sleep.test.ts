import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AutoSleepController } from '../../src/kernel/auto-sleep.ts'
import { type CallerContext, dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  getNodeDraft,
  hasNodeDraft,
  migrateNodeDrafts,
  setChatDraftPresence,
  upsertNodeDraft,
} from '../../src/kernel/db-drafts.ts'
import { createLiveNode } from '../../src/kernel/pty-live-node.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { isIdleSleepRecovery } from '../../src/kernel/recovery-retry.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { RecoveryEntry } from '../../src/shared/recovery-types.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const T0 = 1_700_000_000_000
const TASK_ID = '00000000-0000-4000-8000-0000000000a1'
const SESSION_ID = '00000000-0000-4000-8000-0000000000b2'
const COLS = 60
const TTL_MS = 600_000
const EIGHT_DAYS_MS = 8 * 24 * 60 * 60 * 1000
const MASTER: CallerContext = { isMaster: true, node: null }

const tempDirs: string[] = []
const openDbs: StudioDb[] = []

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const idleScreen = (): string => {
  const rule = '─'.repeat(COLS)
  return `⏺ Ready.\r\n${rule}\r\n❯ \x1b[2mTry "summarize the repo"\x1b[22m\r\n${rule}\r\n  ? for shortcuts\r\n`
}

const writeScreen = async (live: LiveNode, ansi: string): Promise<void> => {
  live.headless.reset()
  const written = new Promise<void>((resolve) => live.headless.write(ansi, resolve))
  await vi.advanceTimersByTimeAsync(0)
  await written
}

const createFakeProc = (): IPty => {
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined
  return {
    pid: -1,
    cols: COLS,
    rows: 24,
    process: 'fake-cli',
    handleFlowControl: false,
    onData: () => ({ dispose: () => {} }),
    onExit: (listener) => {
      exitListener = listener
      return { dispose: () => {} }
    },
    resize: () => {},
    clear: () => {},
    write: () => {},
    kill: () => exitListener?.({ exitCode: 0 }),
    pause: () => {},
    resume: () => {},
  }
}

const setup = async (dbFile = ':memory:') => {
  const dir = makeTempDir('as-chat-draft-sleep-')
  const db = new StudioDb(dbFile)
  openDbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.setFocusedNodes(new Set(['n-other']))
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = db.createProject({ name: 'chat-draft', root_dir: dir })
  const base = {
    task_id: TASK_ID,
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: dir,
    unread_count: 0,
    sort_order: 0,
    last_active_at: null,
    exit_code: null,
  }
  const root: AgentNode = {
    ...base,
    id: 'n-root',
    parent_id: null,
    name: 'leader',
    role: 'leader',
    status: 'idle',
    session_id: '00000000-0000-4000-8000-0000000000c3',
    created_at: T0,
    updated_at: T0,
  }
  db.insertTaskWithRoot(
    {
      id: TASK_ID,
      project_id: project.id,
      name: 'chat-draft-task',
      root_node_id: root.id,
      created_at: T0,
      updated_at: T0,
    },
    root,
    'root-auth-token'
  )
  const { node: worker } = db.createNode({
    ...base,
    id: 'n-worker',
    parent_id: root.id,
    name: 'worker',
    role: 'worker',
    status: 'idle',
    session_id: SESSION_ID,
  })
  const proc = createFakeProc()
  const live = createLiveNode(pty.screen, {
    node: worker,
    incarnation: 1,
    capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
    freshSessionId: null,
    proc,
    initialSize: { cols: COLS, rows: 24 },
    initialOffset: 0,
    logPath: join(dir, `${worker.id}.log`),
    startedAt: T0,
    abortCapture: new AbortController(),
    sessionCapture: null,
    initialSessionId: worker.session_id,
  })
  live.status = 'idle'
  proc.onExit((event) => {
    live.exitCode = event.exitCode
    live.resolveExit()
  })
  pty.liveNodes.set(worker.id, live)
  pty.disconnects.attach(live)
  await writeScreen(live, idleScreen())
  const controller = new AutoSleepController({
    db,
    liveNodes: pty.liveNodes,
    screen: pty.screen,
    lifecycle: pty.lifecycle,
    sessions: pty.sessions,
    wakes: pty.wakes,
    disconnects: pty.disconnects,
    stopNode: (id) => pty.stop(id),
    getSettings: () => db.getRecoverySettings(),
  })
  return { db, pty, service, project, worker, live, controller }
}

const idleRecoveryEntry = (node: AgentNode, projectId: string): RecoveryEntry => ({
  node_id: node.id,
  task_id: node.task_id,
  project_id: projectId,
  node_name: node.name,
  source: 'shutdown',
  was_status: 'idle',
  needs_continue: false,
  had_interaction: false,
  session_id: node.session_id,
  priority: 0,
  state: 'pending',
  error: null,
  captured_at: T0,
  continued_at: null,
  updated_at: T0,
})

describe('Chat composer draft sleep guard', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })

  afterEach(() => {
    for (const db of openDbs.splice(0)) db.close()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    vi.useRealTimers()
  })

  it('blocks auto-sleep with stored_draft while a Chat-only draft exists and sleeps once cleared', async () => {
    const { db, pty, worker, live, controller } = await setup()
    vi.setSystemTime(T0 + 11 * 60_000)
    expect(controller.checkBlocker(live, Date.now(), TTL_MS)).toBeNull()

    setChatDraftPresence(db.db, worker.id, worker.task_id, true)
    expect(getNodeDraft(db.db, worker.id)).toBeNull()
    expect(controller.checkBlocker(live, Date.now(), TTL_MS)).toBe('stored_draft')
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)

    setChatDraftPresence(db.db, worker.id, worker.task_id, false)
    expect(controller.checkBlocker(live, Date.now(), TTL_MS)).toBeNull()
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
    expect(db.getNode(worker.id)?.user_stopped).toBe(0)
    controller.stop()
  })

  it('keeps an idle node lazy during recovery while a Chat draft exists', async () => {
    const { db, project, worker } = await setup()
    const entry = idleRecoveryEntry(worker, project.id)
    expect(isIdleSleepRecovery(db, entry, false)).toBe(true)

    setChatDraftPresence(db.db, worker.id, worker.task_id, true)
    expect(isIdleSleepRecovery(db, entry, false)).toBe(false)

    setChatDraftPresence(db.db, worker.id, worker.task_id, false)
    expect(isIdleSleepRecovery(db, entry, false)).toBe(true)
  })

  it('syncs presence via chat.draftSync RPC with master-only access and DB-derived task ownership', async () => {
    const { db, service, worker } = await setup()
    const deps = { service, broadcast: () => {} }

    await expect(
      dispatchRpc('chat.draftSync', { node_id: worker.id, has_draft: true }, MASTER, deps)
    ).resolves.toEqual({ ok: true })
    expect(hasNodeDraft(db.db, worker.id)).toBe(true)
    expect(getNodeDraft(db.db, worker.id)).toBeNull()
    const row = db.db
      .prepare('SELECT task_id, content, has_chat_draft FROM node_drafts WHERE node_id = ?')
      .get(worker.id) as { task_id: string; content: string; has_chat_draft: number }
    expect(row).toEqual({ task_id: worker.task_id, content: '', has_chat_draft: 1 })

    await dispatchRpc('chat.draftSync', { node_id: worker.id, has_draft: false }, MASTER, deps)
    expect(hasNodeDraft(db.db, worker.id)).toBe(false)

    await expect(
      dispatchRpc('chat.draftSync', { node_id: 'n-missing', has_draft: true }, MASTER, deps)
    ).rejects.toThrow('Node not found: n-missing')
    await expect(
      dispatchRpc(
        'chat.draftSync',
        { node_id: worker.id, has_draft: true },
        { isMaster: false, node: worker },
        deps
      )
    ).rejects.toThrow(/master permissions/i)
    expect(hasNodeDraft(db.db, worker.id)).toBe(false)
  })

  it('adds has_chat_draft in place on legacy node_drafts tables without rebuilding them', async () => {
    const { db, worker } = await setup()
    upsertNodeDraft(db.db, worker.id, worker.task_id, 'legacy tui draft', T0)
    db.db.exec('ALTER TABLE node_drafts DROP COLUMN has_chat_draft')
    const before = db.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'node_drafts'")
      .get() as { sql: string }
    expect(before.sql).not.toContain('has_chat_draft')

    migrateNodeDrafts(db.db)
    migrateNodeDrafts(db.db)

    const after = db.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'node_drafts'")
      .get() as { sql: string }
    // In-place ALTER TABLE keeps the original CREATE TABLE text and appends the new column.
    expect(after.sql.startsWith(before.sql.slice(0, before.sql.lastIndexOf(')')))).toBe(true)
    const column = (
      db.db.prepare('PRAGMA table_info(node_drafts)').all() as Array<{
        name: string
        notnull: number
        dflt_value: string | null
      }>
    ).find((item) => item.name === 'has_chat_draft')
    expect(column).toMatchObject({ notnull: 1, dflt_value: '0' })
    const row = db.db
      .prepare('SELECT content, has_chat_draft FROM node_drafts WHERE node_id = ?')
      .get(worker.id) as { content: string; has_chat_draft: number }
    expect(row).toEqual({ content: 'legacy tui draft', has_chat_draft: 0 })

    setChatDraftPresence(db.db, worker.id, worker.task_id, true)
    setChatDraftPresence(db.db, worker.id, worker.task_id, false)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('legacy tui draft')
  })

  it('keeps fresh Chat-only markers across restarts and prunes stale ones after 7 days', async () => {
    const dbFile = join(makeTempDir('as-chat-draft-ttl-'), 'studio.db')
    const first = await setup(dbFile)
    setChatDraftPresence(first.db.db, first.worker.id, first.worker.task_id, true, T0)
    const {
      id: _workerId,
      created_at: _createdAt,
      updated_at: _updatedAt,
      unread_count: _unreadCount,
      ...staleBase
    } = first.worker
    const stale = first.db.createNode({
      ...staleBase,
      id: 'n-stale',
      parent_id: 'n-root',
      name: 'stale',
      role: 'worker',
      status: 'idle',
      session_id: null,
      sort_order: 1,
    }).node
    setChatDraftPresence(first.db.db, stale.id, stale.task_id, true, T0 - EIGHT_DAYS_MS)
    first.db.close()
    openDbs.splice(openDbs.indexOf(first.db), 1)

    const second = new StudioDb(dbFile)
    openDbs.push(second)
    expect(hasNodeDraft(second.db, first.worker.id)).toBe(true)
    expect(getNodeDraft(second.db, first.worker.id)).toBeNull()
    expect(hasNodeDraft(second.db, stale.id)).toBe(false)
  })

  it('does not extend terminal text retention when Chat drafts are restored', async () => {
    const { db, service, worker } = await setup()
    const day = EIGHT_DAYS_MS / 8
    upsertNodeDraft(db.db, worker.id, worker.task_id, 'unsent terminal text', T0)
    vi.setSystemTime(T0 + 6 * day)
    service.syncChatDraft(worker.id, true)
    service.reconcileChatDrafts([worker.id])
    expect(getNodeDraft(db.db, worker.id)?.updated_at).toBe(T0)

    vi.setSystemTime(T0 + EIGHT_DAYS_MS)
    migrateNodeDrafts(db.db)
    service.reconcileChatDrafts([worker.id])
    expect(getNodeDraft(db.db, worker.id)).toBeNull()
    expect(hasNodeDraft(db.db, worker.id)).toBe(true)
    service.syncChatDraft(worker.id, false)
    expect(hasNodeDraft(db.db, worker.id)).toBe(false)
  })

  it('clears leftover Chat markers on startup reconcile with no stored drafts', async () => {
    const { db, pty, service, project, worker, live, controller } = await setup()
    const deps = { service, broadcast: () => {} }
    setChatDraftPresence(db.db, worker.id, worker.task_id, true)
    vi.setSystemTime(T0 + 11 * 60_000)
    expect(controller.checkBlocker(live, Date.now(), TTL_MS)).toBe('stored_draft')
    expect(isIdleSleepRecovery(db, idleRecoveryEntry(worker, project.id), false)).toBe(false)

    await expect(
      dispatchRpc('chat.draftReconcile', { node_ids: [] }, MASTER, deps)
    ).resolves.toEqual({ ok: true })

    expect(hasNodeDraft(db.db, worker.id)).toBe(false)
    expect(controller.checkBlocker(live, Date.now(), TTL_MS)).toBeNull()
    expect(isIdleSleepRecovery(db, idleRecoveryEntry(worker, project.id), false)).toBe(true)
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
    controller.stop()
  })

  it('clears only the Chat marker on reconcile and preserves TUI content on the same row', async () => {
    const { db, service, worker, live, controller } = await setup()
    const deps = { service, broadcast: () => {} }
    upsertNodeDraft(db.db, worker.id, worker.task_id, 'unsent tui text')
    setChatDraftPresence(db.db, worker.id, worker.task_id, true)
    vi.setSystemTime(T0 + 11 * 60_000)

    await dispatchRpc('chat.draftReconcile', { node_ids: [] }, MASTER, deps)

    expect(getNodeDraft(db.db, worker.id)?.content).toBe('unsent tui text')
    expect(hasNodeDraft(db.db, worker.id)).toBe(true)
    expect(controller.checkBlocker(live, Date.now(), TTL_MS)).toBe('stored_draft')
    const row = db.db
      .prepare('SELECT has_chat_draft FROM node_drafts WHERE node_id = ?')
      .get(worker.id) as { has_chat_draft: number }
    expect(row.has_chat_draft).toBe(0)
  })

  it('keeps listed nodes (creating missing markers), ignores unknown ids, and clears unlisted leftovers', async () => {
    const { db, service, worker } = await setup()
    const deps = { service, broadcast: () => {} }
    const keptId = worker.id
    const staleId = 'n-root'
    const {
      id: _workerId,
      created_at: _createdAt,
      updated_at: _updatedAt,
      unread_count: _unreadCount,
      ...freshBase
    } = worker
    const fresh = db.createNode({
      ...freshBase,
      id: 'n-fresh',
      parent_id: 'n-root',
      name: 'fresh',
      role: 'worker',
      status: 'idle',
      session_id: null,
      sort_order: 2,
    }).node
    upsertNodeDraft(db.db, keptId, worker.task_id, 'tui stays')
    setChatDraftPresence(db.db, keptId, worker.task_id, true)
    setChatDraftPresence(db.db, staleId, worker.task_id, true)

    await expect(
      dispatchRpc(
        'chat.draftReconcile',
        { node_ids: [keptId, fresh.id, 'n-ghost', 42] },
        { isMaster: false, node: worker },
        deps
      )
    ).rejects.toThrow(/master permissions/i)
    expect(hasNodeDraft(db.db, staleId)).toBe(true)

    await dispatchRpc(
      'chat.draftReconcile',
      { node_ids: [keptId, fresh.id, 'n-ghost', 42] },
      MASTER,
      deps
    )

    expect(getNodeDraft(db.db, keptId)?.content).toBe('tui stays')
    expect(hasNodeDraft(db.db, fresh.id)).toBe(true)
    expect(getNodeDraft(db.db, fresh.id)).toBeNull()
    expect(hasNodeDraft(db.db, staleId)).toBe(false)
    expect(hasNodeDraft(db.db, 'n-ghost')).toBe(false)
  })
})
