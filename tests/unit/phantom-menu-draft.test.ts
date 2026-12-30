import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { getNodeDraft, upsertNodeDraft } from '../../src/kernel/db-drafts.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import { hasProtectedInput, QUIET_SETTLE_MS } from '../../src/kernel/pty-types.ts'
import { readRpcErrorFields } from '../../src/kernel/rpc-error.ts'
import { SCREEN_PENDING } from '../../src/kernel/screen-pending.ts'
import { StudioService } from '../../src/kernel/service.ts'

const IDLE_COMPOSER = [
  'All tests pass.',
  '✻ Worked for 1m 6s',
  '────────────────────────────────────────',
  '❯ ',
  '────────────────────────────────────────',
  '  ⏵⏵ accept edits on · ? for shortcuts',
].join('\r\n')

const filledComposer = (text: string) =>
  [
    'All tests pass.',
    '────────────────────────────────────────',
    `❯ ${text}`,
    '────────────────────────────────────────',
    '  ⏵⏵ accept edits on · ? for shortcuts',
  ].join('\r\n')

const PERMISSION_MENU = [
  '╭────────────────────────────────────────────────────╮',
  '│ Bash command: pnpm test                            │',
  '│ Do you want to proceed?                            │',
  '│ ❯ 1. Yes                                           │',
  "│   2. Yes, and don't ask again for pnpm commands    │",
  '│   3. No                                            │',
  '╰────────────────────────────────────────────────────╯',
  'Esc to cancel',
].join('\r\n')

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

const createHarness = async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-phantom-draft-'))
  dirs.push(rootDir)
  vi.stubEnv('HOME', rootDir)
  vi.stubEnv('USERPROFILE', rootDir)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(rootDir, 'claude'))
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  managers.push(pty)
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const written: string[] = []
  let emitData: (data: string) => void = () => {}
  vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockImplementation(async () => {
    const proc = {
      pid: process.pid,
      cols: 100,
      rows: 30,
      resize: vi.fn(),
      write: vi.fn((data: string) => {
        written.push(data)
      }),
      kill: vi.fn(),
      onData: vi.fn((cb: (data: string) => void) => {
        emitData = cb
        return { dispose: () => {} }
      }),
      onExit: vi.fn(() => ({ dispose: () => {} })),
    }
    return proc as unknown as IPty
  })

  const project = service.createProject({ name: 'phantom', root_dir: rootDir })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'phantom-menu-draft',
    preset_id: 'claude',
  })
  const worker = await service.recruit(
    {
      task_id: task.id,
      parent_id: root.id,
      name: 'worker',
      preset_id: 'claude',
      start: false,
    },
    root.id
  )
  written.length = 0
  await pty.start(worker.id)

  const renderScreen = async (screen: string) => {
    emitData(`\x1b[2J\x1b[H\x1b[?2004h${screen}`)
    await vi.advanceTimersByTimeAsync(40)
  }
  const liveOf = () => {
    const entry = pty.liveNodes.get(worker.id)
    if (!entry) throw new Error('expected live node')
    return entry
  }
  const restart = async () => {
    const stopping = pty.stop(worker.id)
    await vi.advanceTimersByTimeAsync(3000)
    await stopping
    written.length = 0
    await pty.start(worker.id)
  }

  await renderScreen(IDLE_COMPOSER)
  await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
  return { db, pty, task, worker, written, renderScreen, liveOf, restart }
}

const captureError = async (run: () => Promise<unknown>): Promise<unknown> => {
  let settled = false
  const pending = run().then(
    () => {
      settled = true
      return null
    },
    (error: unknown) => {
      settled = true
      return error
    }
  )
  for (let i = 0; i < 40 && !settled; i += 1) await vi.advanceTimersByTimeAsync(250)
  return pending
}

describe('phantom draft from answering a raw-mode CLI menu (#13)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(PtyProcessSupervisor.prototype, 'stop').mockResolvedValue()
    vi.spyOn(PtyProcessSupervisor.prototype, 'killOrphan').mockImplementation(async () => {})
  })

  afterEach(async () => {
    vi.useRealTimers()
    for (const pty of managers.splice(0)) await pty.stopAll()
    for (const db of dbs.splice(0)) db.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('(i) does not persist a bare menu key and releases typing after the menu closes', async () => {
    const { db, pty, worker, renderScreen, liveOf } = await createHarness()
    await renderScreen(PERMISSION_MENU)
    expect(liveOf().writer.currentBlocker()).toBe('权限确认请求')

    pty.writeInput(worker.id, '3')
    expect(liveOf().promptDraft).toBe('')
    expect(liveOf().draftCursor).toBeNull()

    await vi.advanceTimersByTimeAsync(700)
    expect(getNodeDraft(db.db, worker.id)).toBeNull()

    await renderScreen(IDLE_COMPOSER)
    await vi.advanceTimersByTimeAsync(1600)
    expect(liveOf().userTyping).toBe(false)
    expect(hasProtectedInput(liveOf())).toBe(false)
    expect(getNodeDraft(db.db, worker.id)).toBeNull()

    const error = await captureError(() => pty.submitPrompt(worker.id, 'hello', { direct: true }))
    expect(error).toBeNull()
  })

  it('(i) releases typing even while the menu is still open at the recheck window', async () => {
    const { db, pty, worker, renderScreen, liveOf } = await createHarness()
    await renderScreen(PERMISSION_MENU)

    pty.writeInput(worker.id, '3')
    await vi.advanceTimersByTimeAsync(1600)

    expect(liveOf().userTyping).toBe(false)
    expect(hasProtectedInput(liveOf())).toBe(false)
    expect(getNodeDraft(db.db, worker.id)).toBeNull()

    const error = await captureError(() => pty.submitPrompt(worker.id, 'hello', { direct: true }))
    expect(readRpcErrorFields(error).code).toBe('interaction_blocked')
  })

  it('(ii) still tracks and persists single and multi-char typing on a ready prompt', async () => {
    const { db, pty, worker, renderScreen, liveOf } = await createHarness()
    await renderScreen(IDLE_COMPOSER)
    expect(liveOf().writer.currentBlocker()).toBeNull()

    pty.writeInput(worker.id, '3')
    expect(liveOf().promptDraft).toBe('3')
    await renderScreen(filledComposer('3'))
    await vi.advanceTimersByTimeAsync(600)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('3')

    pty.writeInput(worker.id, '5')
    expect(liveOf().promptDraft).toBe('35')
    await renderScreen(filledComposer('35'))
    await vi.advanceTimersByTimeAsync(600)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('35')
    expect(liveOf().userTyping).toBe(true)

    pty.writeInput(worker.id, 'hello')
    expect(liveOf().promptDraft).toBe('35hello')
    await renderScreen(filledComposer('35hello'))
    await vi.advanceTimersByTimeAsync(600)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('35hello')
  })

  it('(iii) clears a pre-existing phantom row after restart when the composer stays empty', async () => {
    const { db, pty, task, worker, written, renderScreen, liveOf, restart } = await createHarness()
    upsertNodeDraft(db.db, worker.id, task.id, '3')
    await restart()

    await renderScreen(IDLE_COMPOSER)
    await vi.advanceTimersByTimeAsync(1200)
    expect(written).toContain('\x1b[200~3\x1b[201~')
    expect(liveOf().promptDraft).toBe('3')
    expect(hasProtectedInput(liveOf())).toBe(true)

    await vi.advanceTimersByTimeAsync(1600)
    expect(liveOf().promptDraft).toBe('')
    expect(liveOf().userTyping).toBe(false)
    expect(hasProtectedInput(liveOf())).toBe(false)
    expect(getNodeDraft(db.db, worker.id)).toBeNull()

    const error = await captureError(() => pty.submitPrompt(worker.id, 'hello', { direct: true }))
    expect(error).toBeNull()
  })

  it('(iii) keeps a restored draft that actually lands in the composer', async () => {
    const { db, task, worker, written, renderScreen, liveOf, restart } = await createHarness()
    upsertNodeDraft(db.db, worker.id, task.id, 'real draft')
    await restart()

    await renderScreen(IDLE_COMPOSER)
    await vi.advanceTimersByTimeAsync(1200)
    expect(written).toContain('\x1b[200~real draft\x1b[201~')

    await renderScreen(filledComposer('real draft'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(liveOf().promptDraft).toBe('real draft')
    expect(liveOf().userTyping).toBe(true)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('real draft')
  })

  it('(iii) keeps a restored draft the user edits during the verify window', async () => {
    const { db, pty, task, worker, renderScreen, liveOf, restart } = await createHarness()
    upsertNodeDraft(db.db, worker.id, task.id, '3')
    await restart()

    await renderScreen(IDLE_COMPOSER)
    await vi.advanceTimersByTimeAsync(1200)
    expect(liveOf().promptDraft).toBe('3')

    pty.writeInput(worker.id, '5')
    await vi.advanceTimersByTimeAsync(2000)
    expect(liveOf().promptDraft).toBe('35')
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('35')
  })

  it('(iii) never releases a restored draft once the user has typed in the terminal', async () => {
    const { db, pty, task, worker, renderScreen, liveOf, restart } = await createHarness()
    upsertNodeDraft(db.db, worker.id, task.id, '3')
    await restart()

    await renderScreen(IDLE_COMPOSER)
    await vi.advanceTimersByTimeAsync(1200)
    expect(liveOf().promptDraft).toBe('3')

    pty.writeInput(worker.id, '5')
    pty.writeInput(worker.id, '\x7f')
    expect(liveOf().promptDraft).toBe('3')

    await vi.advanceTimersByTimeAsync(2000)
    expect(liveOf().promptDraft).toBe('3')
    expect(liveOf().userTyping).toBe(true)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('3')
  })

  it('(iv) still tracks bracketed paste and multi-char input while a menu is open', async () => {
    const { db, pty, worker, renderScreen, liveOf } = await createHarness()
    await renderScreen(PERMISSION_MENU)

    pty.writeInput(worker.id, '\x1b[200~pasted text\x1b[201~')
    expect(liveOf().promptDraft).toBe('pasted text')
    await vi.advanceTimersByTimeAsync(600)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('pasted text')

    pty.writeInput(worker.id, 'ab')
    expect(liveOf().promptDraft).toBe('pasted textab')
    await vi.advanceTimersByTimeAsync(600)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('pasted textab')

    await vi.advanceTimersByTimeAsync(2000)
    expect(liveOf().promptDraft).toBe('pasted textab')
    expect(liveOf().userTyping).toBe(true)
  })

  it('never wipes a genuine prior draft when a menu opens and receives a bare key', async () => {
    const { db, pty, worker, renderScreen, liveOf } = await createHarness()
    await renderScreen(IDLE_COMPOSER)
    pty.writeInput(worker.id, 'hello')
    await renderScreen(filledComposer('hello'))
    await vi.advanceTimersByTimeAsync(600)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('hello')

    await renderScreen(PERMISSION_MENU)
    pty.writeInput(worker.id, '3')
    expect(liveOf().promptDraft).toBe('hello')
    await vi.advanceTimersByTimeAsync(2000)
    expect(liveOf().promptDraft).toBe('hello')
    expect(liveOf().userTyping).toBe(true)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('hello')
  })

  it('does not treat a pending screen redraw as a dialog blocker', async () => {
    const { db, pty, worker, renderScreen, liveOf } = await createHarness()
    await renderScreen(IDLE_COMPOSER)
    vi.spyOn(liveOf().writer, 'currentBlocker').mockReturnValue(SCREEN_PENDING)

    pty.writeInput(worker.id, '3')
    expect(liveOf().promptDraft).toBe('3')
    await renderScreen(filledComposer('3'))
    await vi.advanceTimersByTimeAsync(600)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('3')
  })
})
