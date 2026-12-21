import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { getNodeDraft, upsertNodeDraft } from '../../src/kernel/db-drafts.ts'
import { HeadlessScreenManager } from '../../src/kernel/headless-screen.ts'
import { extractHeadlessViewportText } from '../../src/kernel/headless-text.ts'
import { analyzeRenderedScreen, NodeInputWriter } from '../../src/kernel/input-writer.ts'
import { NodeDraftStore } from '../../src/kernel/node-drafts.ts'
import { PtyInputController } from '../../src/kernel/pty-input.ts'
import { PtyLifecycle } from '../../src/kernel/pty-lifecycle.ts'
import { createLiveNode } from '../../src/kernel/pty-live-node.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyReadinessMonitor } from '../../src/kernel/pty-readiness.ts'
import { QUIET_SETTLE_MS } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

const tempDirs: string[] = []

const EMPTY_CLAUDE_SCREEN = [
  '────────────────────────────────────────',
  '❯ ',
  '────────────────────────────────────────',
  '  ⏵⏵ accept edits on · ? for shortcuts',
].join('\r\n')

const DRAFT_TEXT = Array.from({ length: 18 }, (_, i) => `checklist item ${i + 1}`).join('\n')

const DRAFT_CLAUDE_SCREEN = [
  '────────────────────────────────────────',
  `❯ ${DRAFT_TEXT.split('\n').join('\r\n  ')}`,
  '────────────────────────────────────────',
  '  ⏵⏵ accept edits on · ? for shortcuts',
].join('\r\n')

const REPAINTING_PERMISSION = [
  '  🌘 · Tip: ctrl-s to add guidance',
  'Do you want to proceed?',
  '❯ 1. Yes',
  '  2. No',
  'Enter to confirm · Esc to cancel',
].join('\r\n')

const createHarness = async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-readiness-draft-'))
  tempDirs.push(rootDir)
  const db = new StudioDb(':memory:')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'readiness', root_dir: rootDir })
  const { root } = await service.createTask({
    project_id: project.id,
    name: 'readiness',
    preset_id: 'claude',
  })
  db.updateNode(root.id, { status: 'starting' })

  let output = ''
  const writes: string[] = []
  const proc = {
    write: (data: string) => {
      writes.push(data)
      output += data
    },
  } as unknown as IPty
  const live = new Map<string, ReturnType<typeof createLiveNode>>()
  const screen = new HeadlessScreenManager(
    live,
    () => output,
    (t) => t
  )
  const liveNode = createLiveNode(screen, {
    node: { ...root, status: 'starting' },
    incarnation: 1,
    capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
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
  liveNode.writer = new NodeInputWriter(
    {
      isAlive: () => !liveNode.disposed,
      write: (data) => proc.write(data),
      getOutputLength: () => output.length,
      getOutputSince: (offset) => output.slice(offset),
      getTail: () => output,
      isBracketedPasteEnabled: () => true,
    },
    liveNode.capabilities
  )
  live.set(root.id, liveNode)

  const lifecycle = new PtyLifecycle()
  const interactionChanges = vi.fn(service.handleInteractionChange.bind(service))
  const readiness = new PtyReadinessMonitor(
    db,
    live,
    screen,
    { onTerminal: () => {}, onNodesChanged: () => {}, onInteractionChange: interactionChanges },
    lifecycle
  )
  const drafts = new NodeDraftStore(
    db,
    live,
    screen,
    (nodeId) => {
      const entry = live.get(nodeId)
      if (entry) readiness.scheduleQuietCheck(entry, QUIET_SETTLE_MS)
    },
    { pollMs: 50, stableMs: 400, timeoutMs: 5000 }
  )
  const sessions = new SessionBindingArbiter(
    db,
    live,
    () => output,
    () => {}
  )
  const input = new PtyInputController(live, screen, sessions, readiness, (entry, kind) =>
    drafts.onDraftChange(entry, kind)
  )
  const render = (text: string) => {
    liveNode.headless.write(text)
    screen.flushWrite(liveNode)
    readiness.noteOutput(root.id, liveNode, text)
  }
  return {
    db,
    root,
    live,
    liveNode,
    readiness,
    drafts,
    input,
    writes,
    render,
    service,
    interactionChanges,
  }
}

describe('PtyReadinessMonitor draft restore status', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    'idle',
    'running',
  ] as const)('confirms a 250 ms permission repaint while %s exactly once', async (status) => {
    const { db, root, liveNode, readiness, render, service, interactionChanges } =
      await createHarness()
    try {
      liveNode.capabilities = PUBLIC_CLI_CAPABILITIES.kimi ?? null
      readiness.setStatus(root.id, status)
      for (let i = 0; i < 14; i += 1) {
        render(`\x1b[2J\x1b[H${REPAINTING_PERMISSION}`)
        await vi.advanceTimersByTimeAsync(250)
      }
      expect(service.getInteraction(root.id)?.kind).toBe('permission')
      for (let i = 0; i < 8; i += 1) {
        render(`\x1b[2J\x1b[H${REPAINTING_PERMISSION}`)
        await vi.advanceTimersByTimeAsync(250)
      }
      expect(interactionChanges).toHaveBeenCalledOnce()
      render(`\x1b[2J\x1b[H${EMPTY_CLAUDE_SCREEN}`)
      readiness.evaluateScreenStatus(root.id, liveNode, 'active')
      await vi.advanceTimersByTimeAsync(0)
      expect(service.getInteraction(root.id)?.kind).toBe('permission')

      render('\x1b[2J\x1b[H')
      readiness.evaluateScreenStatus(root.id, liveNode, 'active')
      await vi.advanceTimersByTimeAsync(0)
      expect(service.getInteraction(root.id)?.kind).toBe('permission')

      for (let i = 0; i < 15; i += 1) {
        render(`\x1b[2J\x1b[H${EMPTY_CLAUDE_SCREEN}`)
        await vi.advanceTimersByTimeAsync(250)
      }
      expect(service.getInteraction(root.id)).toBeNull()
      expect(liveNode.activeInteraction).toBeNull()
      expect(interactionChanges).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 100)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      db.close()
    }
  })

  it('keeps an unmatched manual escalation during continuous ready redraws', async () => {
    const { db, root, liveNode, readiness, render, service, interactionChanges } =
      await createHarness()
    try {
      readiness.setStatus(root.id, 'running')
      const manual = service.escalateInteraction(root.task_id, root.id, 'Need a decision')
      for (let i = 0; i < 15; i += 1) {
        render(`\x1b[2J\x1b[H${EMPTY_CLAUDE_SCREEN}`)
        await vi.advanceTimersByTimeAsync(250)
      }
      expect(liveNode.activeInteraction).toBeNull()
      expect(interactionChanges).not.toHaveBeenCalled()
      expect(service.getInteraction(root.id)).toMatchObject({
        id: manual.id,
        escalated_to_user: true,
      })
    } finally {
      db.close()
    }
  })

  it('does not clear a newer manual escalation when the dismissed dialog finally clears', async () => {
    const { db, root, liveNode, readiness, render, service } = await createHarness()
    try {
      readiness.setStatus(root.id, 'running')
      for (let i = 0; i < 14; i += 1) {
        render(`\x1b[2J\x1b[H${REPAINTING_PERMISSION}`)
        await vi.advanceTimersByTimeAsync(250)
      }
      expect(service.getInteraction(root.id)?.kind).toBe('permission')
      service.dismissInteraction(root.id)
      const manual = service.escalateInteraction(root.task_id, root.id, 'Different decision')
      for (let i = 0; i < 15; i += 1) {
        render(`\x1b[2J\x1b[H${EMPTY_CLAUDE_SCREEN}`)
        await vi.advanceTimersByTimeAsync(250)
      }
      expect(liveNode.activeInteraction).toBeNull()
      expect(service.getInteraction(root.id)).toMatchObject({
        id: manual.id,
        escalated_to_user: true,
      })
    } finally {
      db.close()
    }
  })

  it('does not publish a one-sample dialog or an old PTY callback', async () => {
    const { db, root, live, liveNode, readiness, render, interactionChanges } =
      await createHarness()
    try {
      readiness.setStatus(root.id, 'idle')
      render(`\x1b[2J\x1b[H${REPAINTING_PERMISSION}`)
      await vi.advanceTimersByTimeAsync(350)
      render(`\x1b[2J\x1b[H${EMPTY_CLAUDE_SCREEN}`)
      await vi.advanceTimersByTimeAsync(1200)
      expect(interactionChanges).not.toHaveBeenCalled()

      render(`\x1b[2J\x1b[H${REPAINTING_PERMISSION}`)
      await vi.advanceTimersByTimeAsync(350)
      live.set(root.id, { ...liveNode, incarnation: liveNode.incarnation + 1 })
      await vi.advanceTimersByTimeAsync(2000)
      expect(interactionChanges).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it('settles starting -> idle after draft restore leaves a non-empty composer with no further output', async () => {
    const { db, root, liveNode, drafts, writes, render } = await createHarness()
    try {
      upsertNodeDraft(db.db, root.id, root.task_id, DRAFT_TEXT)
      render(EMPTY_CLAUDE_SCREEN)
      drafts.scheduleRestore(liveNode)

      await vi.advanceTimersByTimeAsync(900)
      expect(writes.some((w) => w.includes('\u001b[200~checklist item 1'))).toBe(true)
      expect(liveNode.promptDraft).toBe(DRAFT_TEXT)

      render(`\x1b[2J\x1b[H${DRAFT_CLAUDE_SCREEN}`)
      await vi.advanceTimersByTimeAsync(50)
      const analysis = analyzeRenderedScreen(
        extractHeadlessViewportText(liveNode.headless),
        liveNode.capabilities
      )
      expect(analysis).toEqual({ prompt: null, busy: false, ready: false })

      await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 100)
      expect(liveNode.status).toBe('idle')
      expect(db.getNode(root.id)?.status).toBe('idle')

      await vi.advanceTimersByTimeAsync(5000)
      expect(db.getNode(root.id)?.status).toBe('idle')
    } finally {
      db.close()
    }
  })

  it('returns running -> idle on cold start when an early quiet check flipped status before restore', async () => {
    const { db, root, liveNode, drafts, render } = await createHarness()
    try {
      upsertNodeDraft(db.db, root.id, root.task_id, DRAFT_TEXT)
      render('Loading workspace…')
      drafts.scheduleRestore(liveNode)

      await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 100)
      expect(liveNode.status).toBe('running')

      render(`\x1b[2J\x1b[H${EMPTY_CLAUDE_SCREEN}`)
      await vi.advanceTimersByTimeAsync(900)
      expect(liveNode.promptDraft).toBe(DRAFT_TEXT)
      render(`\x1b[2J\x1b[H${DRAFT_CLAUDE_SCREEN}`)
      await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 200)

      expect(liveNode.status).toBe('idle')
      expect(db.getNode(root.id)?.status).toBe('idle')
    } finally {
      db.close()
    }
  })

  it('stays running on a quiet non-ready screen after a draft is cleared and a deferred message sent', async () => {
    const { db, root, liveNode, readiness, input, render } = await createHarness()
    try {
      upsertNodeDraft(db.db, root.id, root.task_id, 'old unsent draft')
      liveNode.promptDraft = 'old unsent draft'
      liveNode.userDraftChars = 17
      render(`\x1b[2J\x1b[H${EMPTY_CLAUDE_SCREEN}`)
      await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 100)
      expect(liveNode.status).toBe('idle')

      const pending = input.submitPrompt(root.id, 'run the suite', {
        interrupt: true,
        readyTimeoutMs: 1000,
      })
      await vi.advanceTimersByTimeAsync(2000)
      await expect(pending).resolves.toBe('queued')
      expect(liveNode.promptDraft).toBe('old unsent draft')
      input.writeInput(root.id, '\x15')
      await vi.advanceTimersByTimeAsync(2000)
      expect(liveNode.promptDraft).toBe('')
      expect(liveNode.userDraftChars).toBe(0)
      expect(getNodeDraft(db.db, root.id)).toBeNull()
      expect(liveNode.status).toBe('running')

      render('\x1b[2J\x1b[HWaiting for upstream response')
      await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 200)
      expect(liveNode.status).toBe('running')
      readiness.clearTimers(liveNode)
    } finally {
      db.close()
    }
  })

  it('keeps running when a follow-up draft is typed after a prompt was submitted', async () => {
    const { db, root, liveNode, readiness, input, render } = await createHarness()
    try {
      render(`\x1b[2J\x1b[H${EMPTY_CLAUDE_SCREEN}`)
      await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 100)
      const pending = input.submitPrompt(root.id, 'run the suite', { readyTimeoutMs: 1000 })
      await vi.advanceTimersByTimeAsync(1500)
      await expect(pending).resolves.toBe('delivered')
      expect(liveNode.status).toBe('running')

      input.writeInput(root.id, 'queued follow-up')
      await vi.advanceTimersByTimeAsync(600)
      expect(liveNode.promptDraft).toBe('queued follow-up')

      const busySilentScreen = [
        'Waiting for upstream response',
        '╭────────────────────────────────────────────╮',
        '│ ❯ queued follow-up                         │',
        '╰────────────────────────────────────────────╯',
      ].join('\r\n')
      render(`\x1b[2J\x1b[H${busySilentScreen}`)
      await vi.advanceTimersByTimeAsync(50)
      expect(
        analyzeRenderedScreen(extractHeadlessViewportText(liveNode.headless), liveNode.capabilities)
      ).toEqual({ prompt: null, busy: false, ready: false })
      await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 200)
      expect(liveNode.status).toBe('running')
      expect(getNodeDraft(db.db, root.id)?.content).toBe('queued follow-up')
      readiness.clearTimers(liveNode)
    } finally {
      db.close()
    }
  })
})
