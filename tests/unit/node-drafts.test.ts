import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  deleteNodeDraft,
  getNodeDraft,
  hasNodeDraft,
  setChatDraftPresence,
  upsertNodeDraft,
} from '../../src/kernel/db-drafts.ts'
import { HeadlessScreenManager } from '../../src/kernel/headless-screen.ts'
import { NodeInputWriter } from '../../src/kernel/input-writer.ts'
import { NodeDraftStore } from '../../src/kernel/node-drafts.ts'
import { createLiveNode } from '../../src/kernel/pty-live-node.ts'
import { PtyManager, shouldAutoContinueNode } from '../../src/kernel/pty-manager.ts'
import { PtyReadinessMonitor } from '../../src/kernel/pty-readiness.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { UserInputTracker } from '../../src/kernel/user-input-tracker.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const tempDirs: string[] = []

const IDLE_CLAUDE_SCREEN = [
  'All tests pass.',
  '✻ Worked for 1m 6s',
  '────────────────────────────────────────',
  '❯ ',
  '────────────────────────────────────────',
  '  ⏵⏵ accept edits on · ? for shortcuts',
].join('\r\n')

const createNodeFixture = async (db: StudioDb) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-drafts-'))
  tempDirs.push(rootDir)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'drafts', root_dir: rootDir })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'drafts',
    preset_id: 'claude',
  })
  return { task, root }
}

const createLiveFixture = (node: AgentNode, bracketed: boolean) => {
  const live = new Map<string, ReturnType<typeof createLiveNode>>()
  const screen = new HeadlessScreenManager(
    live,
    () => '',
    (t) => t
  )
  const writes: string[] = []
  const output = ''
  const proc = {
    write: (data: string) => {
      writes.push(data)
    },
  } as unknown as IPty
  const liveNode = createLiveNode(screen, {
    node,
    incarnation: 1,
    capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
    freshSessionId: null,
    proc,
    initialSize: { cols: 100, rows: 30 },
    initialOffset: 0,
    logPath: join(tempDirs[tempDirs.length - 1] ?? tmpdir(), 'node.log'),
    startedAt: Date.now(),
    abortCapture: new AbortController(),
    sessionCapture: null,
    initialSessionId: null,
  })
  liveNode.writer = new NodeInputWriter(
    {
      isAlive: () => !liveNode.disposed,
      write: (data) => proc.write(data),
      getOutputLength: () => output.length,
      getOutputSince: (offset) => output.slice(offset),
      getTail: () => output,
      isBracketedPasteEnabled: () => bracketed,
    },
    null
  )
  live.set(node.id, liveNode)
  const render = (text: string) => {
    liveNode.headless.write(text)
    screen.flushWrite(liveNode)
  }
  return { live, screen, liveNode, writes, render }
}

describe('unsent input draft persistence & restoration', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    { key: '中文', expected: 'base中文' },
    { key: '\r', expected: null },
    { key: '\x03', expected: null },
  ])('replays input buffered during draft restore onto the original draft ($expected)', async ({
    key,
    expected,
  }) => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, screen, liveNode, writes, render } = createLiveFixture(root, true)
      const { SessionBindingArbiter } = await import('../../src/kernel/session-binding.ts')
      const store = new NodeDraftStore(db, live, screen, undefined, { stableMs: 0, pollMs: 25 })
      const tracker = new UserInputTracker(
        new SessionBindingArbiter(
          db,
          live,
          () => '',
          () => {}
        ),
        () => true,
        () => {},
        (node, kind) => store.onDraftChange(node, kind)
      )
      upsertNodeDraft(db.db, root.id, root.task_id, 'base')
      render(IDLE_CLAUDE_SCREEN)
      store.scheduleRestore(liveNode)
      await vi.advanceTimersByTimeAsync(50)
      expect(writes).toEqual(['\x1b[200~base\x1b[201~'])
      liveNode.writer.writeUserInput(key, () => tracker.track(liveNode, key))
      expect(writes).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1000)
      store.flush(liveNode)
      expect(writes).toEqual(['\x1b[200~base\x1b[201~', key])
      expect(liveNode.promptDraft).toBe(expected ?? '')
      expect(getNodeDraft(db.db, root.id)?.content ?? null).toBe(expected)
    } finally {
      db.close()
    }
  })

  it('tracks cursor edits and keeps history navigation from claiming an incomplete prompt', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, screen, liveNode } = createLiveFixture(root, true)
      const { SessionBindingArbiter } = await import('../../src/kernel/session-binding.ts')
      const store = new NodeDraftStore(db, live, screen)
      const sessions = new SessionBindingArbiter(
        db,
        live,
        () => '',
        () => {}
      )
      const tracker = new UserInputTracker(
        sessions,
        () => true,
        () => {},
        (node, kind) => store.onDraftChange(node, kind)
      )
      tracker.track(liveNode, '你好!')
      tracker.track(liveNode, '\x1b[D')
      await vi.advanceTimersByTimeAsync(600)
      expect(getNodeDraft(db.db, root.id)?.content).toBe('你好!')
      tracker.track(liveNode, '\x7f')
      tracker.track(liveNode, '界')
      tracker.track(liveNode, '\x1b[3~')
      expect(liveNode.promptDraft).toBe('你界')
      tracker.track(liveNode, '\x1b[A')
      tracker.track(liveNode, 'suffix')
      await vi.advanceTimersByTimeAsync(600)
      expect(getNodeDraft(db.db, root.id)?.content).toBe('你界')
      tracker.track(liveNode, '\r')
      expect(liveNode.recentPrompts).toEqual([])
      expect(getNodeDraft(db.db, root.id)).toBeNull()
    } finally {
      db.close()
    }
  })

  it('debounces multiline drafts to SQLite and deletes immediately on submit or clear', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, liveNode } = createLiveFixture(root, true)
      const store = new NodeDraftStore(db, live, {} as HeadlessScreenManager)
      const { SessionBindingArbiter } = await import('../../src/kernel/session-binding.ts')
      const sessions = new SessionBindingArbiter(
        db,
        live,
        () => '',
        () => {}
      )
      const tracker = new UserInputTracker(
        sessions,
        () => true,
        () => {},
        (entry, kind) => store.onDraftChange(entry, kind)
      )

      tracker.track(liveNode, 'fix the flaky test')
      tracker.track(liveNode, '\u001b[13;2u')
      tracker.track(liveNode, 'and run pnpm test:ci')
      expect(liveNode.promptDraft).toBe('fix the flaky test\nand run pnpm test:ci')
      expect(getNodeDraft(db.db, root.id)).toBeNull()

      await vi.advanceTimersByTimeAsync(499)
      expect(getNodeDraft(db.db, root.id)).toBeNull()
      await vi.advanceTimersByTimeAsync(2)
      expect(getNodeDraft(db.db, root.id)?.content).toBe('fix the flaky test\nand run pnpm test:ci')

      tracker.track(liveNode, '\r')
      expect(liveNode.promptDraft).toBe('')
      expect(getNodeDraft(db.db, root.id)).toBeNull()

      tracker.track(liveNode, 'another draft')
      await vi.advanceTimersByTimeAsync(500)
      expect(getNodeDraft(db.db, root.id)?.content).toBe('another draft')
      tracker.track(liveNode, '\x03')
      expect(getNodeDraft(db.db, root.id)).toBeNull()
    } finally {
      db.close()
    }
  })

  it('flushes synchronously on stop and cascades draft deletion with the node', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { task, root } = await createNodeFixture(db)
      const { live, liveNode } = createLiveFixture(root, true)
      const store = new NodeDraftStore(db, live, {} as HeadlessScreenManager)
      liveNode.promptDraft = 'pending before stop'
      store.onDraftChange(liveNode, 'edit')
      store.flush(liveNode)
      expect(getNodeDraft(db.db, root.id)?.content).toBe('pending before stop')

      const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
      pty.start = async () => {}
      const service = new StudioService(db, pty, {
        projects: () => {},
        tasks: () => {},
        nodes: () => {},
        presets: () => {},
      })
      await service.deleteTask(task.id)
      expect(getNodeDraft(db.db, root.id)).toBeNull()
    } finally {
      db.close()
    }
  })

  it('waits for strict readiness stability, restores via bracketed paste without Enter, and emits callback', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, screen, liveNode, writes, render } = createLiveFixture(root, true)
      upsertNodeDraft(db.db, root.id, root.task_id, 'line one\nline two')
      const restored: Array<{ nodeId: string; taskId: string; chars: number }> = []
      const store = new NodeDraftStore(
        db,
        live,
        screen,
        (nodeId, taskId, chars) => restored.push({ nodeId, taskId, chars }),
        { debounceMs: 500, pollMs: 50, stableMs: 400, timeoutMs: 5000 }
      )

      render('✻ Thinking… (esc to interrupt)\r\n')
      store.scheduleRestore(liveNode)
      await vi.advanceTimersByTimeAsync(1000)
      expect(writes).toEqual([])

      render(`\x1b[2J\x1b[H${IDLE_CLAUDE_SCREEN}`)
      await vi.advanceTimersByTimeAsync(300)
      expect(writes).toEqual([])

      await vi.advanceTimersByTimeAsync(800)
      expect(writes).toEqual(['\u001b[200~line one\nline two\u001b[201~'])
      expect(liveNode.promptDraft).toBe('line one\nline two')
      expect(restored).toEqual([{ nodeId: root.id, taskId: root.task_id, chars: 17 }])
    } finally {
      db.close()
    }
  })

  it('collapses newlines without Enter when bracketed paste is unavailable and keeps draft on timeout', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, screen, liveNode, writes, render } = createLiveFixture(root, false)
      upsertNodeDraft(db.db, root.id, root.task_id, 'first\nsecond')
      const store = new NodeDraftStore(db, live, screen, undefined, {
        pollMs: 50,
        stableMs: 400,
        timeoutMs: 600,
      })

      render('')
      store.scheduleRestore(liveNode)
      await vi.advanceTimersByTimeAsync(800)
      expect(writes).toEqual([])
      expect(getNodeDraft(db.db, root.id)?.content).toBe('first\nsecond')

      store.cancelRestore(liveNode)
      render(IDLE_CLAUDE_SCREEN)
      store.scheduleRestore(liveNode)
      await vi.advanceTimersByTimeAsync(800)
      expect(writes).toEqual(['first  second'])
    } finally {
      db.close()
    }
  })

  it('ignores cancelRestore from a stale live entry so the replacement draft restore completes', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, screen, liveNode, writes, render } = createLiveFixture(root, true)
      upsertNodeDraft(db.db, root.id, root.task_id, 'keep this draft')
      const store = new NodeDraftStore(db, live, screen, undefined, {
        pollMs: 50,
        stableMs: 200,
        timeoutMs: 2000,
      })
      render(IDLE_CLAUDE_SCREEN)
      store.scheduleRestore(liveNode)
      store.cancelRestore({ ...liveNode })
      await vi.advanceTimersByTimeAsync(400)
      expect(writes.join('')).toContain('keep this draft')
    } finally {
      db.close()
    }
  })

  it('never overwrites input the user already typed after launch and blocks auto-continue', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, screen, liveNode, writes, render } = createLiveFixture(root, true)
      upsertNodeDraft(db.db, root.id, root.task_id, 'saved draft')
      const store = new NodeDraftStore(db, live, screen, undefined, {
        pollMs: 50,
        stableMs: 400,
        timeoutMs: 2000,
      })
      render(IDLE_CLAUDE_SCREEN)
      store.scheduleRestore(liveNode)
      await vi.advanceTimersByTimeAsync(100)
      liveNode.promptDraft = 'user typed first'
      liveNode.userDraftChars = 17
      liveNode.userInputSeq += 1
      await vi.advanceTimersByTimeAsync(600)
      expect(writes).toEqual([])
      expect(liveNode.promptDraft).toBe('user typed first')

      const base = {
        status: 'running' as const,
        busyScreen: true,
        readyPrompt: false,
        hadInteraction: false,
        hasResumableSession: true,
      }
      expect(shouldAutoContinueNode(base)).toBe(true)
      expect(shouldAutoContinueNode({ ...base, hasUnsentDraft: true })).toBe(false)

      deleteNodeDraft(db.db, root.id)
      expect(getNodeDraft(db.db, root.id)).toBeNull()
    } finally {
      db.close()
    }
  })

  it('lazily prunes drafts older than 7 days on migration', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'studio-drafts-prune-'))
    tempDirs.push(rootDir)
    const dbFile = join(rootDir, 'prune.db')
    const eightDaysMs = 8 * 24 * 60 * 60 * 1000
    const first = new StudioDb(dbFile)
    const { root } = await createNodeFixture(first)
    upsertNodeDraft(first.db, root.id, root.task_id, 'stale', Date.now() - eightDaysMs)
    first.close()

    const second = new StudioDb(dbFile)
    try {
      expect(getNodeDraft(second.db, root.id)).toBeNull()
    } finally {
      second.close()
    }
  })

  it('keeps the Chat draft marker across TUI edit, submit, clear, and empty flush', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, liveNode } = createLiveFixture(root, true)
      const store = new NodeDraftStore(db, live, {} as HeadlessScreenManager)
      const readFlag = () =>
        (
          db.db.prepare('SELECT has_chat_draft FROM node_drafts WHERE node_id = ?').get(root.id) as
            | { has_chat_draft: number }
            | undefined
        )?.has_chat_draft

      setChatDraftPresence(db.db, root.id, root.task_id, true)
      expect(getNodeDraft(db.db, root.id)).toBeNull()
      expect(hasNodeDraft(db.db, root.id)).toBe(true)

      liveNode.promptDraft = 'tui draft'
      store.onDraftChange(liveNode, 'edit')
      await vi.advanceTimersByTimeAsync(500)
      expect(getNodeDraft(db.db, root.id)?.content).toBe('tui draft')
      expect(readFlag()).toBe(1)

      store.onDraftChange(liveNode, 'submit')
      expect(getNodeDraft(db.db, root.id)).toBeNull()
      expect(readFlag()).toBe(1)
      expect(hasNodeDraft(db.db, root.id)).toBe(true)

      liveNode.promptDraft = 'cleared by ctrl-c'
      store.onDraftChange(liveNode, 'edit')
      store.flush(liveNode)
      expect(getNodeDraft(db.db, root.id)?.content).toBe('cleared by ctrl-c')
      store.onDraftChange(liveNode, 'clear')
      expect(getNodeDraft(db.db, root.id)).toBeNull()
      expect(readFlag()).toBe(1)

      liveNode.promptDraft = 'emptied before flush'
      store.onDraftChange(liveNode, 'edit')
      liveNode.promptDraft = ''
      store.flush(liveNode)
      expect(getNodeDraft(db.db, root.id)).toBeNull()
      expect(readFlag()).toBe(1)
      expect(hasNodeDraft(db.db, root.id)).toBe(true)

      setChatDraftPresence(db.db, root.id, root.task_id, false)
      expect(hasNodeDraft(db.db, root.id)).toBe(false)
      expect(readFlag()).toBeUndefined()
    } finally {
      db.close()
    }
  })

  it('keeps TUI content when the Chat draft clears and still deletes Chat-free rows on submit', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, liveNode } = createLiveFixture(root, true)
      const store = new NodeDraftStore(db, live, {} as HeadlessScreenManager)

      upsertNodeDraft(db.db, root.id, root.task_id, 'keep tui text')
      setChatDraftPresence(db.db, root.id, root.task_id, true)
      setChatDraftPresence(db.db, root.id, root.task_id, false)
      expect(getNodeDraft(db.db, root.id)?.content).toBe('keep tui text')
      expect(hasNodeDraft(db.db, root.id)).toBe(true)

      store.onDraftChange(liveNode, 'submit')
      expect(getNodeDraft(db.db, root.id)).toBeNull()
      expect(hasNodeDraft(db.db, root.id)).toBe(false)
    } finally {
      db.close()
    }
  })

  it('never restores a Chat-only draft into the CLI prompt', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, screen, liveNode, writes, render } = createLiveFixture(root, true)
      const restored: string[] = []
      const store = new NodeDraftStore(db, live, screen, (nodeId) => restored.push(nodeId), {
        pollMs: 50,
        stableMs: 200,
        timeoutMs: 1000,
      })
      setChatDraftPresence(db.db, root.id, root.task_id, true)

      render(IDLE_CLAUDE_SCREEN)
      store.scheduleRestore(liveNode)
      await vi.advanceTimersByTimeAsync(1200)
      expect(writes).toEqual([])
      expect(liveNode.promptDraft).toBe('')
      expect(restored).toEqual([])
      expect(hasNodeDraft(db.db, root.id)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('settles to idle rather than running when a restored draft suppresses prompt_ready during startup', async () => {
    const db = new StudioDb(':memory:')
    try {
      const { root } = await createNodeFixture(db)
      const { live, screen, liveNode, render } = createLiveFixture(root, true)
      db.updateNode(root.id, { status: 'starting' })
      liveNode.status = 'starting'
      const monitor = new PtyReadinessMonitor(db, live, screen, {
        onTerminal: () => {},
        onNodesChanged: () => {},
      })
      upsertNodeDraft(db.db, root.id, root.task_id, 'line one\nline two')
      const store = new NodeDraftStore(db, live, screen, undefined, {
        pollMs: 50,
        stableMs: 400,
        timeoutMs: 5000,
      })

      render(IDLE_CLAUDE_SCREEN)
      store.scheduleRestore(liveNode)
      await vi.advanceTimersByTimeAsync(900)
      expect(liveNode.promptDraft).toBe('line one\nline two')

      const filledComposer = [
        'All tests pass.',
        '╭──────────────────────────────────────────────────╮',
        '│ ❯ line one                                       │',
        '│   line two                                       │',
        '╰──────────────────────────────────────────────────╯',
        '  ⏵⏵ accept edits on · ? for shortcuts',
      ].join('\r\n')
      render(`\x1b[2J\x1b[H${filledComposer}`)
      monitor.noteOutput(root.id, liveNode, filledComposer)
      await vi.advanceTimersByTimeAsync(1500)
      monitor.clearTimers(liveNode)

      expect(liveNode.status).toBe('idle')
      expect(db.getNode(root.id)?.status).toBe('idle')

      // Guard rails: running stays running after a submit (queued follow-up), and draft-free startup becomes running.
      liveNode.lastSubmitAt = Date.now()
      monitor.setStatus(root.id, 'running')
      monitor.evaluateScreenStatus(root.id, liveNode, 'quiet')
      await vi.advanceTimersByTimeAsync(50)
      expect(liveNode.status).toBe('running')

      liveNode.promptDraft = ''
      liveNode.userDraftChars = 0
      monitor.setStatus(root.id, 'starting')
      monitor.evaluateScreenStatus(root.id, liveNode, 'quiet')
      await vi.advanceTimersByTimeAsync(50)
      expect(liveNode.status).toBe('running')
    } finally {
      db.close()
    }
  })
})
