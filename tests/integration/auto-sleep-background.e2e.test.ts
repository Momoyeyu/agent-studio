import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AutoSleepController } from '../../src/kernel/auto-sleep.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { extractHeadlessViewportText } from '../../src/kernel/headless-text.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
const SESSION_ID = '22222222-2222-4222-8222-222222222222'
const TTL_MS = 600_000

const SCENARIOS: Array<{ brand: string; activeVariants: string[]; composerCue: RegExp }> = [
  { brand: 'claude', activeVariants: ['active', 'agents'], composerCue: /❯/ },
  { brand: 'kimi', activeVariants: ['active', 'truncated', 'agents'], composerCue: /│ >/ },
  { brand: 'codex', activeVariants: ['active'], composerCue: /›/ },
  { brand: 'gemini', activeVariants: ['active'], composerCue: /Type your message/ },
  { brand: 'qwen', activeVariants: ['active'], composerCue: /Type your message/ },
  { brand: 'opencode', activeVariants: ['active'], composerCue: /╹▀/ },
  { brand: 'agy', activeVariants: ['active'], composerCue: /\? for shortcuts/ },
]

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []
const ENV_KEYS = ['HOME', 'USERPROFILE', 'AGENT_STUDIO_HOME'] as const
const savedEnv = new Map<string, string | undefined>()

const isolateHomeEnv = (home: string) => {
  if (savedEnv.size === 0) {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key])
  }
  for (const key of ENV_KEYS) process.env[key] = home
}

const restoreHomeEnv = () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
}

const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const setup = async (brand: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'as-bg-pty-'))
  tempDirs.push(dir)
  isolateHomeEnv(dir)
  const db = new StudioDb(':memory:')
  const pty = new PtyManager(
    db,
    { onTerminal: () => {}, onNodesChanged: () => {}, onDraftRestored: () => {} },
    () => ({})
  )
  cleanups.push(async () => {
    await pty.stopAll()
    db.close()
  })
  pty.setFocusedNodes(new Set(['n-other']))
  const project = db.createProject({ name: 'bg-pty', root_dir: dir })
  const taskId = '11111111-1111-4111-8111-111111111111'
  const now = Date.now()
  const root = {
    id: 'n-root',
    task_id: taskId,
    parent_id: null,
    name: 'root',
    role: 'leader' as const,
    status: 'idle' as const,
    emoji: null,
    preset_id: brand,
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: dir,
    session_id: '33333333-3333-4333-8333-333333333333',
    unread_count: 0,
    sort_order: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(
    {
      id: taskId,
      project_id: project.id,
      name: 'bg-pty-task',
      root_node_id: root.id,
      created_at: now,
      updated_at: now,
    },
    root,
    'root-token'
  )
  const { node } = db.createNode({
    ...root,
    id: `n-${brand}`,
    parent_id: root.id,
    name: brand,
    role: 'worker',
    status: 'stopped',
    session_id: SESSION_ID,
    startup_command: `"${process.execPath}" "${fixturePath}"`,
  })
  let nowMs = now
  const controller = new AutoSleepController(
    {
      db,
      liveNodes: pty.liveNodes,
      screen: pty.screen,
      lifecycle: pty.lifecycle,
      sessions: pty.sessions,
      wakes: pty.wakes,
      disconnects: pty.disconnects,
      stopNode: (id) => pty.stop(id),
      getSettings: () => db.getRecoverySettings(),
    },
    { minResidencyMs: 0, cooldownMs: 0, now: () => nowMs }
  )
  await pty.start(node.id)
  const live = pty.liveNodes.get(node.id) as LiveNode
  pty.resize(node.id, 100, 30)
  await waitFor(() => pty.peek(node, 20).includes('FAKE READY'), `${brand} ready`)

  const renderVariant = async (variant: string, composerCue: RegExp) => {
    const marker = `BG_RENDERED:${brand}:${variant}`
    await pty.submitPrompt(node.id, `BG:${brand}:${variant}`)
    await waitFor(() => {
      pty.screen.flushWrite(live)
      const text = extractHeadlessViewportText(live.headless)
      return text.includes(marker) && composerCue.test(text) && !text.includes('FAKE READY')
    }, `${brand}:${variant} render`)
    await waitFor(
      () =>
        live.quietTimer === null &&
        live.status === 'idle' &&
        db.getNode(node.id)?.status === 'idle' &&
        live.promptDraft === '' &&
        !live.userTyping,
      `${brand}:${variant} quiet idle`
    )
    nowMs = Math.max(nowMs, live.lastOutputAt, live.lastUserKeyAt) + TTL_MS + 1_000
  }

  return { db, pty, controller, node, live, renderVariant, now: () => nowMs }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  restoreHomeEnv()
  for (const dir of tempDirs.splice(0)) {
    if (dir.startsWith(join(tmpdir(), 'as-bg-pty-'))) rmSync(dir, { recursive: true, force: true })
  }
})

describe('AutoSleepController real PTY background-activity layouts', () => {
  for (const { brand, activeVariants, composerCue } of SCENARIOS) {
    it(`blocks ${brand} while background indicators persist and sleeps on history-only layout`, async () => {
      const { db, pty, controller, node, live, renderVariant, now } = await setup(brand)
      expect(live.capabilities?.brand).toBe(brand)

      for (const variant of activeVariants) {
        await renderVariant(variant, composerCue)
        expect(controller.checkBlocker(live, now(), TTL_MS), `${brand}:${variant}`).toBe(
          'background_activity'
        )
        await controller.tick()
        expect(pty.isLive(node.id)).toBe(true)
        expect(db.getNode(node.id)?.status).toBe('idle')
      }

      await renderVariant('history', composerCue)
      expect(controller.checkBlocker(live, now(), TTL_MS)).toBeNull()
      await controller.tick()
      expect(pty.isLive(node.id)).toBe(false)
      expect(db.getNode(node.id)?.status).toBe('stopped')
      controller.stop()
    }, 15_000)
  }
})
