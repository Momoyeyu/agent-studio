import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { HeadlessScreenManager } from '../../src/kernel/headless-screen.ts'
import { extractHeadlessViewportText } from '../../src/kernel/headless-text.ts'
import type { InteractivePromptMatch } from '../../src/kernel/input-writer.ts'
import { analyzeRenderedScreen, isPromptReady } from '../../src/kernel/input-writer.ts'
import { createLiveNode } from '../../src/kernel/pty-live-node.ts'
import { PtyReadinessMonitor } from '../../src/kernel/pty-readiness.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const TRUST_SCREEN = [
  'Do you trust the files in this folder?',
  '/workspace/demo',
  '❯ 1. Yes, I trust this folder',
  '  2. No, exit',
  'Enter to confirm · Esc to exit',
].join('\r\n')

const createFixture = () => {
  const db = new StudioDb(':memory:')
  const live = new Map<string, ReturnType<typeof createLiveNode>>()
  const screen = new HeadlessScreenManager(
    live,
    () => '',
    (t) => t
  )
  const changes: Array<InteractivePromptMatch | null> = []
  const monitor = new PtyReadinessMonitor(db, live, screen, {
    onTerminal: () => {},
    onNodesChanged: () => {},
    onInteractionChange: (_id, m) => changes.push(m),
  })
  const node = { id: 'n-confirm', task_id: 't-confirm' } as AgentNode
  const liveNode = createLiveNode(screen, {
    node,
    incarnation: 1,
    capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
    freshSessionId: null,
    proc: { write: () => {} } as unknown as IPty,
    initialSize: { cols: 100, rows: 30 },
    initialOffset: 0,
    logPath: join(tmpdir(), 'confirm.log'),
    startedAt: Date.now(),
    abortCapture: new AbortController(),
    sessionCapture: null,
    initialSessionId: null,
  })
  live.set(node.id, liveNode)
  return { db, screen, liveNode, monitor, changes }
}

describe('confirmInteractionAfterKeys transition debounce', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('suppresses transient dialog frames that disappear before the 300ms recheck', async () => {
    const { db, screen, liveNode, monitor, changes } = createFixture()
    try {
      liveNode.headless.write('Working on it…\r\n')
      const pending = monitor.confirmInteractionAfterKeys('n-confirm', liveNode, TRUST_SCREEN)
      await vi.advanceTimersByTimeAsync(150)
      liveNode.headless.write('\x1b[2J\x1b[HStill working…\r\n')
      await vi.advanceTimersByTimeAsync(1000)
      await pending
      screen.flushWrite(liveNode)
      expect(changes).toEqual([])
      expect(liveNode.activeInteraction).toBeNull()
    } finally {
      db.close()
    }
  })

  it('emits interaction once when the same dialog persists across the 300ms recheck', async () => {
    const { db, liveNode, monitor, changes } = createFixture()
    try {
      liveNode.headless.write(TRUST_SCREEN)
      const pending = monitor.confirmInteractionAfterKeys('n-confirm', liveNode, TRUST_SCREEN)
      await vi.advanceTimersByTimeAsync(1200)
      await pending
      expect(changes).toHaveLength(1)
      expect(changes[0]?.kind).toBe('trust')
    } finally {
      db.close()
    }
  })

  it('skips the extra wait entirely when the first frame has no interactive prompt', async () => {
    const { db, screen, liveNode, monitor, changes } = createFixture()
    try {
      const barrierSpy = vi.spyOn(screen, 'waitForBarrier')
      liveNode.headless.write('Plain output\r\n')
      await monitor.confirmInteractionAfterKeys('n-confirm', liveNode, 'Plain output')
      expect(changes).toEqual([])
      expect(barrierSpy).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it('clears an answered interaction before resolving so interaction_after is already current', async () => {
    const { db, screen, liveNode, monitor, changes } = createFixture()
    try {
      liveNode.headless.write(TRUST_SCREEN)
      await vi.advanceTimersByTimeAsync(50)
      monitor.setInteraction('n-confirm', liveNode, { kind: 'trust', label: 'trust', excerpt: '' })
      screen.queueWrite(liveNode, '\x1b[2J\x1b[HFAKE READY worker\r\n')
      const atResolve = monitor
        .confirmInteractionAfterKeys('n-confirm', liveNode, 'FAKE READY worker')
        .then(() => ({ active: liveNode.activeInteraction, last: changes.at(-1) }))
      await vi.advanceTimersByTimeAsync(100)
      expect(await atResolve).toEqual({ active: null, last: null })
    } finally {
      db.close()
    }
  })

  it('does not notify the parent for a local /model picker while keeping input unready', async () => {
    const { db, screen, liveNode, monitor, changes } = createFixture()
    const modelScreen = [
      '╭────────────────────────────────────────────────────────────╮',
      '│ Select model                                               │',
      '│ Switch between Claude models. Applies to this session.     │',
      '│                                                            │',
      '│ ❯ 1. Default (recommended)   Opus 4.5 for most tasks       │',
      '│   2. Opus                    Opus 4.5 · Most capable       │',
      '│   3. Sonnet                  Sonnet 4.5 · Everyday tasks   │',
      '│   4. Haiku                   Haiku 4.5 · Fastest           │',
      '│                                                            │',
      '│   Esc to cancel                                            │',
      '╰────────────────────────────────────────────────────────────╯',
    ].join('\r\n')
    try {
      const capabilities = PUBLIC_CLI_CAPABILITIES.claude
      liveNode.headless.write(`\x1b[2J\x1b[H${modelScreen}`)
      await vi.advanceTimersByTimeAsync(50)
      screen.flushWrite(liveNode)
      const rendered = extractHeadlessViewportText(liveNode.headless)
      await monitor.confirmInteractionAfterKeys('n-confirm', liveNode, rendered)
      const analysis = analyzeRenderedScreen(rendered, capabilities)
      expect(changes).toEqual([])
      expect(liveNode.activeInteraction).toBeNull()
      expect(analysis.prompt).toBeNull()
      expect(analysis.ready).toBe(false)
      expect(isPromptReady(rendered, capabilities, { preRendered: true })).toBe(false)
    } finally {
      db.close()
    }
  })
})
