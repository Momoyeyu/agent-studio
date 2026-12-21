import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AutoSleepController, type AutoSleepOptions } from '../../src/kernel/auto-sleep.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { getNodeDraft, upsertNodeDraft } from '../../src/kernel/db-drafts.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import { createLiveNode } from '../../src/kernel/pty-live-node.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import { type LiveNode, QUIET_SETTLE_MS } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { buildLaunchWithTranscriptGuard } from '../../src/kernel/session-resume-guard.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const T0 = 1_700_000_000_000
const SESSION_ID = '22222222-2222-4222-8222-222222222222'
const COLS = 60

const idleScreen = (input = '\x1b[2mTry "summarize the repo"\x1b[22m'): string => {
  const rule = '─'.repeat(COLS)
  return `⏺ Ready.\r\n${rule}\r\n❯ ${input}\r\n${rule}\r\n  ? for shortcuts\r\n`
}

const writeScreen = async (live: LiveNode, ansi: string): Promise<void> => {
  live.headless.reset()
  const written = new Promise<void>((resolve) => live.headless.write(ansi, resolve))
  await vi.advanceTimersByTimeAsync(0)
  await written
}

const createFakeProc = () => {
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined
  const proc: IPty = {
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
  return proc
}

const createControllableProc = () => {
  let dataListener: ((data: string) => void) | undefined
  const exitListeners: Array<(event: { exitCode: number; signal?: number }) => void> = []
  const writes: string[] = []
  const emitExit = (exitCode = 0) => {
    for (const listener of exitListeners) listener({ exitCode })
  }
  const kill = vi.fn(() => emitExit(0))
  const proc: IPty = {
    pid: -1,
    cols: COLS,
    rows: 24,
    process: 'fake-cli',
    handleFlowControl: false,
    onData: (listener) => {
      dataListener = listener
      return { dispose: () => {} }
    },
    onExit: (listener) => {
      exitListeners.push(listener)
      return { dispose: () => {} }
    },
    resize: () => {},
    clear: () => {},
    write: (data: string) => {
      writes.push(data)
    },
    kill,
    pause: () => {},
    resume: () => {},
  }
  return { proc, kill, writes, emitData: (data: string) => dataListener?.(data), emitExit }
}

const tempDirs: string[] = []
const openDbs: StudioDb[] = []

const setup = async (initialProc?: IPty, options?: AutoSleepOptions) => {
  const dir = mkdtempSync(join(tmpdir(), 'as-autosleep-'))
  tempDirs.push(dir)
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  const restoredDrafts: Array<{ nodeId: string; chars: number }> = []
  const pty = new PtyManager(
    db,
    {
      onTerminal: () => {},
      onNodesChanged: () => {},
      onDraftRestored: (nodeId, _taskId, chars) => restoredDrafts.push({ nodeId, chars }),
    },
    () => ({})
  )
  pty.setFocusedNodes(new Set(['n-other']))
  const project = db.createProject({ name: 'sleep', root_dir: dir })
  const taskId = '11111111-1111-4111-8111-111111111111'
  const base = {
    task_id: taskId,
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
    session_id: '33333333-3333-4333-8333-333333333333',
    created_at: T0,
    updated_at: T0,
  }
  db.insertTaskWithRoot(
    {
      id: taskId,
      project_id: project.id,
      name: 'sleep-task',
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
  const { node: peer } = db.createNode({
    ...base,
    id: 'n-peer',
    parent_id: root.id,
    name: 'peer',
    role: 'worker',
    status: 'stopped',
    session_id: null,
  })
  const attach = async (node: AgentNode, startedAt = T0, proc = createFakeProc()) => {
    const live = createLiveNode(pty.screen, {
      node,
      incarnation: 1,
      capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
      freshSessionId: null,
      proc,
      initialSize: { cols: COLS, rows: 24 },
      initialOffset: 0,
      logPath: join(dir, `${node.id}.log`),
      startedAt,
      abortCapture: new AbortController(),
      sessionCapture: null,
      initialSessionId: node.session_id,
    })
    live.status = 'idle'
    proc.onExit((event) => {
      live.exitCode = event.exitCode
      live.resolveExit()
    })
    pty.liveNodes.set(node.id, live)
    pty.disconnects.attach(live)
    await writeScreen(live, idleScreen())
    return live
  }
  const live = await attach(worker, T0, initialProc ?? createFakeProc())
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const controller = new AutoSleepController(
    {
      db,
      liveNodes: pty.liveNodes,
      screen: pty.screen,
      lifecycle: pty.lifecycle,
      sessions: pty.sessions,
      wakes: pty.wakes,
      disconnects: pty.disconnects,
      hasEscalatedInteraction: (nodeId: string) =>
        service.getInteraction(nodeId)?.escalated_to_user === true,
      stopNode: (id) => pty.stop(id),
      getSettings: () => db.getRecoverySettings(),
    },
    options
  )
  return { db, pty, project, worker, peer, live, attach, controller, restoredDrafts, service, root }
}

const advanceToIdleTtl = () => {
  vi.setSystemTime(T0 + 11 * 60_000)
}

describe('AutoSleepController', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })

  afterEach(() => {
    for (const db of openDbs.splice(0)) db.close()
    for (const dir of tempDirs.splice(0)) {
      if (dir.startsWith(join(tmpdir(), 'as-autosleep-')))
        rmSync(dir, { recursive: true, force: true })
    }
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('stays awake for a manual escalation on an empty screen and sleeps after dismissal', async () => {
    const { controller, live, pty, worker, root, service } = await setup()
    advanceToIdleTtl()
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()
    expect(
      service.escalateInteraction(worker.task_id, worker.id, 'Need a decision', root.id)
        .escalated_to_user
    ).toBe(true)
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)
    service.dismissInteraction(worker.id)
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
  })

  it('holds a soft-wrapped Claude waiting turn awake and sleeps once the turn finishes', async () => {
    const { controller, live, pty, worker } = await setup()
    advanceToIdleTtl()
    const cols = 41
    live.headless.resize(cols, 24)
    const rule = '─'.repeat(cols)
    const frame = (status: string) => `${status}\r\n${rule}\r\n❯ \r\n${rule}\r\n  ? for shortcuts`
    await writeScreen(live, frame('✻ Waiting for 1 background agent to finish'))
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('background_activity')
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)
    await writeScreen(live, frame('⏺ Done.'))
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
  })

  it('blocks only until a real session switch settles or its window expires', async () => {
    const { controller, live, pty, worker } = await setup()
    advanceToIdleTtl()
    live.hasCapturedSessionSinceStart = true

    for (const prompt of ['/model sonnet', '/help', '/custom-alias']) {
      pty.sessions.recordSubmittedPrompt(live, prompt)
      expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()
    }
    pty.sessions.recordSubmittedPrompt(live, '/clear')
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('session_switch')

    vi.setSystemTime(T0 + 24 * 60 * 60_000)
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
    controller.stop()
  })

  it('1. blocks on key-level and screen-only drafts, then sleeps once cleared', async () => {
    const { controller, pty, live, worker } = await setup()
    advanceToIdleTtl()
    live.promptDraft = 'half typed'
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)

    live.promptDraft = ''
    await writeScreen(live, idleScreen('unsubmitted screen text'))
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('screen_draft')
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)

    await writeScreen(live, idleScreen(''))
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
    controller.stop()
  })

  it('2. sleeps when the composer shows only a dim placeholder', async () => {
    const { db, controller, pty, worker } = await setup()
    advanceToIdleTtl()
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
    expect(db.getNode(worker.id)?.status).toBe('stopped')
    expect(db.getNode(worker.id)?.user_stopped).toBe(0)
  })

  it('2b. ignores the retired DB user_stopped column but still guards on liveNode.userStopped', async () => {
    const { db, controller, live, worker } = await setup()
    advanceToIdleTtl()
    db.updateNode(worker.id, { user_stopped: 1 })
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()
    live.userStopped = true
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('user_stopped')
    live.userStopped = false
  })

  it('3. blocks while IME composition is active or keys were pressed within the grace window', async () => {
    const { controller, pty, live, worker } = await setup()
    advanceToIdleTtl()
    live.userComposing = true
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('key_draft')
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)

    live.userComposing = false
    live.lastUserKeyAt = Date.now() - 1_000
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('recent_key')
    vi.setSystemTime(Date.now() + 6_000)
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
  })

  it('4. blocks on pending messages, wake-delivery, deferred prompts, and active recovery', async () => {
    const { db, controller, pty, live, worker, peer, project } = await setup()
    advanceToIdleTtl()
    const msg = db.insertMessage({
      task_id: worker.task_id,
      from_node_id: peer.id,
      to_node_id: worker.id,
      kind: 'send',
      body: 'ping',
    })
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('pending_message')
    db.setMessageDelivery(msg.id, 'delivered')

    live.deferredPrompts.push({ text: 'queued prompt' })
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('deferred_prompt')
    live.deferredPrompts.length = 0

    const recoveryEntry = {
      node_id: worker.id,
      task_id: worker.task_id,
      project_id: project.id,
      node_name: worker.name,
      source: 'crash' as const,
      was_status: 'running' as const,
      needs_continue: false,
      had_interaction: false,
      session_id: SESSION_ID,
      priority: 1,
      state: 'pending' as const,
      error: null,
      captured_at: T0,
      continued_at: null,
      updated_at: T0,
    }
    db.replaceRecoveryEntries([recoveryEntry])
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('recovery_active')
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)

    db.replaceRecoveryEntries([{ ...recoveryEntry, state: 'dormant' }])
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()

    db.replaceRecoveryEntries([])
    db.updateNode(worker.id, { session_id: null })
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('session_unbound')
  })

  it('5. blocks on interactive permission dialogs, busy spinners, and non-idle status', async () => {
    const { controller, pty, live, worker } = await setup()
    advanceToIdleTtl()
    await writeScreen(
      live,
      'Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n Esc to cancel\r\n'
    )
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('screen_busy_or_prompt')

    await writeScreen(live, '✻ Thinking… (5s · esc to interrupt)\r\n')
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('screen_busy_or_prompt')

    await writeScreen(live, idleScreen())
    live.status = 'running'
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('not_idle')
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)
  })

  it('6. protects the focused node and fails safe when no focus subscriber is attached', async () => {
    const { controller, pty, worker } = await setup()
    advanceToIdleTtl()
    pty.setFocusedNodes(new Set([worker.id]))
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)

    pty.clearFocusedNode()
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)

    pty.setFocusedNodes(new Set(['n-other']))
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
  })

  it('7. enforces minimum residency, cooldown, configurable TTL, and global off=0', async () => {
    const { db, controller, pty, worker, live, attach } = await setup()
    vi.setSystemTime(T0 + 30_000)
    live.lastOutputAt = T0 - 700_000
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('min_residency')

    vi.setSystemTime(T0 + 120_000)
    live.lastOutputAt = Date.now() - 5 * 60_000
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('output_active')

    db.updateRecoverySettings({ auto_sleep_idle_minutes: 3 })
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)

    const revived = await attach(db.getNode(worker.id) as AgentNode, Date.now() - 120_000)
    revived.lastOutputAt = Date.now() - 600_000
    expect(controller.checkBlocker(revived, Date.now(), 180_000)).toBe('cooldown')

    db.updateRecoverySettings({ auto_sleep_idle_minutes: 0 })
    vi.setSystemTime(Date.now() + 3_600_000)
    revived.startedAt = Date.now() - 3_600_000
    revived.lastOutputAt = Date.now() - 3_600_000
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)
  })

  it('8. respects keep_awake and excludes session_issue, spawn_fault, and nonzero exits', async () => {
    const { db, controller, pty, live, worker } = await setup()
    advanceToIdleTtl()
    db.updateNode(worker.id, { keep_awake: 1 })
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('keep_awake')

    db.updateNode(worker.id, { keep_awake: 0, session_issue: 'missing_transcript' })
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('session_issue')

    db.updateNode(worker.id, { session_issue: null })
    pty.lifecycle.markSpawnFault(worker.id)
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('session_issue')

    const guard = pty.lifecycle.beginStart(worker.id)
    pty.lifecycle.clear(worker.id, guard.incarnation)
    live.exitCode = 1
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)
  })

  it('9. sleep preserves session_id, open segment, user_stopped=0, drafts, and blocks peer claims', async () => {
    const { db, controller, pty, worker, peer } = await setup()
    advanceToIdleTtl()
    upsertNodeDraft(db.db, peer.id, peer.task_id, 'peer draft')
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)

    const after = db.getNode(worker.id)
    expect(after?.session_id).toBe(SESSION_ID)
    expect(after?.user_stopped).toBe(0)
    expect(after?.status).toBe('stopped')
    const segment = db
      .prepare('SELECT ended_at FROM node_session_segments WHERE node_id = ? AND session_id = ?')
      .get(worker.id, SESSION_ID) as { ended_at: number | null } | undefined
    expect(segment?.ended_at).toBeNull()
    const draft = db.prepare('SELECT content FROM node_drafts WHERE node_id = ?').get(peer.id) as {
      content: string
    }
    expect(draft.content).toBe('peer draft')

    const claim = claimNodeSession(db, peer.id, SESSION_ID)
    if (claim.ok) throw new Error('expected sleeping owner to block peer claim')
    expect(claim.reason).toBe('claimed')
    if (claim.reason === 'claimed') expect(claim.holder.id).toBe(worker.id)
  })

  it('10. wake marks starting before spawn, resumes the exact session_id, and delivers after ready', async () => {
    const { db, controller, pty, worker, peer, attach } = await setup()
    advanceToIdleTtl()
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)

    const events: string[] = []
    const startSpy = vi.spyOn(pty, 'start').mockImplementation(async (id) => {
      events.push(`start:${db.getNode(id)?.status}`)
      const node = db.getNode(id) as AgentNode
      const launch = buildLaunchWithTranscriptGuard(db, node, { resume: true })
      events.push(`resume:${launch.args.join(' ')}`)
      await attach({ ...node, status: 'idle' }, Date.now())
      db.updateNode(id, { status: 'idle' })
    })
    const readySpy = vi.spyOn(pty, 'waitUntilReadyForRecovery').mockImplementation(async () => {
      events.push('ready')
      return { ready: true, incarnation: 1 }
    })
    const submitSpy = vi
      .spyOn(pty, 'submitPrompt')
      .mockImplementation(async (_id, _text, options) => {
        events.push('deliver')
        options?.onDelivered?.()
        return 'delivered'
      })
    const msg = db.insertMessage({
      task_id: worker.task_id,
      from_node_id: peer.id,
      to_node_id: worker.id,
      kind: 'send',
      body: 'wake up',
    })
    const result = await pty.wakes.deliverMessage({
      target: db.getNode(worker.id) as AgentNode,
      messageId: msg.id,
      payload: 'wake up',
      fromNode: peer,
      kind: 'send',
    })
    expect(result.delivery).toBe('delivered')
    expect(events[0]).toBe('start:starting')
    expect(events[1]).toContain(SESSION_ID)
    expect(events.indexOf('deliver')).toBeGreaterThan(events.indexOf('ready'))
    expect(db.getNode(worker.id)?.user_stopped).toBe(0)
    expect(db.getNode(worker.id)?.session_id).toBe(SESSION_ID)
    expect(startSpy).toHaveBeenCalledOnce()
    expect(readySpy).toHaveBeenCalledOnce()
    expect(submitSpy).toHaveBeenCalledOnce()
  })

  it('11. waits for pending sleep teardown before spawn on deliverMessage and survives late stale exit', async () => {
    const oldProc = createControllableProc()
    oldProc.kill.mockImplementation(() => {})
    const { db, controller, pty, worker, peer, live } = await setup(oldProc.proc)
    const spawned = createControllableProc()
    const spawnStates: Array<{ hadLive: boolean; args: string[] }> = []
    const spawnSpy = vi
      .spyOn(PtyProcessSupervisor.prototype, 'spawn')
      .mockImplementation(async (input) => {
        spawnStates.push({ hadLive: pty.liveNodes.has(worker.id), args: input.launch.args })
        return spawned.proc
      })
    advanceToIdleTtl()
    const sleeping = controller.tick()
    await vi.advanceTimersByTimeAsync(0)
    expect(oldProc.kill).toHaveBeenCalledOnce()
    expect(live.stopPromise).not.toBeNull()

    const msg = db.insertMessage({
      task_id: worker.task_id,
      from_node_id: peer.id,
      to_node_id: worker.id,
      kind: 'send',
      body: 'ping',
    })
    const delivery = pty.wakes.deliverMessage({
      target: db.getNode(worker.id) as AgentNode,
      messageId: msg.id,
      payload: 'ping',
      fromNode: peer,
      kind: 'send',
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(spawnSpy).not.toHaveBeenCalled()
    expect(pty.liveNodes.get(worker.id)).toBe(live)

    oldProc.emitExit(0)
    await sleeping
    await vi.advanceTimersByTimeAsync(0)
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(spawnStates[0]?.hadLive).toBe(false)
    expect(spawnStates[0]?.args).toContain(SESSION_ID)

    oldProc.emitExit(0)
    spawned.emitData(idleScreen(''))
    await vi.advanceTimersByTimeAsync(2500)
    expect(await delivery).toMatchObject({ delivery: 'delivered' })
    expect(db.getNode(worker.id)?.session_id).toBe(SESSION_ID)
    expect(spawnSpy).toHaveBeenCalledTimes(1)

    pty.disconnects.noteOutput(worker.id, 'read ECONNRESET')
    expect(pty.disconnects.shouldRecoverOnIdle(worker.id)).toBe(true)
    await pty.stopAll()
  })

  it('12. buffers terminal input during pending sleep teardown and flushes once after respawn', async () => {
    const oldProc = createControllableProc()
    oldProc.kill.mockImplementation(() => {})
    const { db, controller, pty, worker } = await setup(oldProc.proc)
    const spawned = createControllableProc()
    const spawnSpy = vi
      .spyOn(PtyProcessSupervisor.prototype, 'spawn')
      .mockResolvedValue(spawned.proc)
    advanceToIdleTtl()
    const sleeping = controller.tick()
    await vi.advanceTimersByTimeAsync(0)
    const input = pty.wakes.sendTerminalInput(worker.id, 'ls\r')
    await vi.advanceTimersByTimeAsync(100)
    expect(spawnSpy).not.toHaveBeenCalled()

    oldProc.emitExit(0)
    await sleeping
    await vi.advanceTimersByTimeAsync(0)
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(spawned.writes).toEqual([])

    spawned.emitData(idleScreen(''))
    await vi.advanceTimersByTimeAsync(2000)
    expect(await input).toEqual({ ok: true })
    expect(spawned.writes).toEqual(['ls\r'])
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(db.getNode(worker.id)?.session_id).toBe(SESSION_ID)
    await pty.stopAll()
  })

  it('13. keeps replacement draft restore alive when a stale sleep teardown exits late', async () => {
    const oldProc = createControllableProc()
    oldProc.kill.mockImplementation(() => {})
    const { db, controller, pty, worker, restoredDrafts } = await setup(oldProc.proc)
    const spawned = createControllableProc()
    vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockResolvedValue(spawned.proc)
    advanceToIdleTtl()
    const sleeping = controller.tick()
    await vi.advanceTimersByTimeAsync(0)
    upsertNodeDraft(db.db, worker.id, worker.task_id, 'restore after wake')
    const waking = pty.wakes.wake(worker.id, { allowSessionIssue: true })
    oldProc.emitExit(0)
    await sleeping
    await vi.advanceTimersByTimeAsync(0)
    const newLive = pty.liveNodes.get(worker.id)
    expect(newLive).toBeDefined()

    oldProc.emitExit(0)
    spawned.emitData(idleScreen(''))
    await vi.advanceTimersByTimeAsync(2500)
    expect(await waking).toEqual({ ok: true })
    expect(newLive?.promptDraft).toBe('restore after wake')
    expect(restoredDrafts).toEqual([{ nodeId: worker.id, chars: 18 }])
    await pty.stopAll()
  })

  it('does not let a late exit overwrite a replacement PTY draft in SQLite', async () => {
    const { db, pty, worker } = await setup()
    const oldProc = createControllableProc()
    const newProc = createControllableProc()
    vi.spyOn(PtyProcessSupervisor.prototype, 'spawn')
      .mockResolvedValueOnce(oldProc.proc)
      .mockResolvedValueOnce(newProc.proc)
    vi.spyOn(PtyProcessSupervisor.prototype, 'stop').mockResolvedValue()
    await pty.stop(worker.id)
    await pty.start(worker.id)
    pty.writeInput(worker.id, 'old')
    await pty.stop(worker.id)
    await pty.start(worker.id)
    pty.writeInput(worker.id, 'newer')
    await vi.advanceTimersByTimeAsync(600)
    oldProc.emitExit(7)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('newer')
    expect(pty.liveNodes.get(worker.id)?.promptDraft).toBe('newer')
    await pty.stopAll()
  })

  it('14. blocks idle Claude composer while background shells run, and ignores historical prose', async () => {
    const { controller, pty, live, worker } = await setup()
    advanceToIdleTtl()
    const rule = '─'.repeat(COLS)
    const claudeLayout = (above: string[], footer: string) =>
      `${[...above, rule, '❯ ', rule, footer].join('\r\n')}\r\n`

    await writeScreen(
      live,
      claudeLayout(
        [
          '  Ran 1 shell command',
          '⏺ Background task launched; main session is now idle.',
          '✻ Churned for 0s · done 12:58 AM · 1 shell still running',
        ],
        '⏵⏵ bypass permissions on · 1 shell · ↓ to manage'
      )
    )
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('background_activity')
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)

    await writeScreen(
      live,
      claudeLayout(
        ['⏺ Background task launched; main session is now idle.'],
        '⏵⏵ bypass permissions on · 2 shells · ↓ to manage'
      )
    )
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('background_activity')

    await writeScreen(
      live,
      claudeLayout(
        [
          '⏺ Earlier we saw 1 shell still running in the logs.',
          '⏺ Then the background shell exited cleanly.',
          '⏺ Verified the exit code was 0.',
          '⏺ No background processes remain.',
          '✻ Churned for 0s · done 12:58 AM',
        ],
        '⏵⏵ bypass permissions on (shift+tab to cycle)'
      )
    )
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
    controller.stop()
  })

  it('15. sleeps after a standalone Esc keeper stops even when a canonical PTY echoes ^[', async () => {
    const logs: string[] = []
    const { db, pty, worker, controller } = await setup(undefined, {
      debugLog: (line) => logs.push(line),
    })
    db.updateRecoverySettings({ auto_sleep_idle_minutes: 1 })
    const recentSessionId = '44444444-4444-4444-8444-444444444444'
    const { node: recent } = db.createNode({
      task_id: worker.task_id,
      parent_id: worker.id,
      name: 'recent-key',
      role: 'worker',
      status: 'stopped',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd: worker.cwd,
      sort_order: 1,
      last_active_at: null,
      exit_code: null,
      session_id: recentSessionId,
    })
    const spawned = createControllableProc()
    vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockResolvedValue(spawned.proc)
    await pty.start(recent.id)
    const recentLive = pty.liveNodes.get(recent.id) as LiveNode
    spawned.emitData(`\r\nADV_READY[recent-key] ${recentSessionId}\r\n❯ `)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(recentLive.status).toBe('idle')
    expect(db.getNode(recent.id)?.status).toBe('idle')

    for (let i = 0; i < 18; i += 1) {
      pty.writeInput(recent.id, '\x1b')
      spawned.emitData('^[')
      await vi.advanceTimersByTimeAsync(3_500)
    }
    expect(spawned.writes).toEqual(Array.from({ length: 18 }, () => '\x1b'))
    expect(recentLive.promptDraft).toBe('')
    expect(recentLive.userDraftChars).toBe(0)
    expect(recentLive.userTyping).toBe(false)
    expect(recentLive.lastSessionSignalAt).toBe(0)
    expect(recentLive.pendingSwitchAt).toBe(0)
    expect(controller.checkBlocker(recentLive, Date.now(), 60_000)).toBe('output_active')
    expect(controller.checkBlocker(recentLive, Date.now(), 1_000)).toBe('recent_key')
    await controller.tick()
    expect(pty.isLive(recent.id)).toBe(true)

    for (let i = 0; i < 4; i += 1) {
      await vi.advanceTimersByTimeAsync(15_000)
      await controller.tick()
    }
    expect(pty.isLive(recent.id)).toBe(false)
    expect(db.getNode(recent.id)?.status).toBe('stopped')
    expect(db.getNode(recent.id)?.user_stopped).toBe(0)
    expect(logs.filter((line) => line.includes(`node=${recent.id} `))).toEqual([
      `[auto-sleep] debug blocker node=${recent.id} null -> output_active`,
      `[auto-sleep] debug blocker node=${recent.id} output_active -> null`,
    ])
    await pty.stopAll()
  })

  it('16. logs blocker transitions once per change, stays quiet on repeats, and logs -> null on release', async () => {
    const logs: string[] = []
    const { db, controller, pty, live, worker } = await setup(undefined, {
      debugLog: (line) => logs.push(line),
    })
    advanceToIdleTtl()
    db.updateNode(worker.id, { keep_awake: 1 })
    await controller.tick()
    await controller.tick()
    expect(logs).toEqual([`[auto-sleep] debug blocker node=${worker.id} null -> keep_awake`])

    db.updateNode(worker.id, { keep_awake: 0 })
    live.lastUserKeyAt = Date.now() - 1_000
    await controller.tick()
    await controller.tick()
    expect(logs).toEqual([
      `[auto-sleep] debug blocker node=${worker.id} null -> keep_awake`,
      `[auto-sleep] debug blocker node=${worker.id} keep_awake -> recent_key`,
    ])

    vi.setSystemTime(Date.now() + 6_000)
    await controller.tick()
    expect(logs.at(-1)).toBe(`[auto-sleep] debug blocker node=${worker.id} recent_key -> null`)
    expect(pty.isLive(worker.id)).toBe(false)

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const defaultLogger = new AutoSleepController({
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
    const { node: kept } = db.createNode({
      ...worker,
      id: 'n-kept',
      name: 'kept',
      parent_id: worker.id,
      role: 'worker',
      status: 'idle',
      session_id: '55555555-5555-4555-8555-555555555555',
    })
    db.updateNode(kept.id, { keep_awake: 1 })
    pty.liveNodes.set(kept.id, { ...live, nodeId: kept.id, userStopped: false })
    await defaultLogger.tick()
    expect(errorSpy).toHaveBeenCalledWith(
      `[auto-sleep] debug blocker node=${kept.id} null -> keep_awake`
    )
    controller.stop()
  })

  it('17. blocks idle Kimi nodes on live task/agent badges (incl. clipped) while status stays idle, then sleeps once cleared', async () => {
    const logs: string[] = []
    const { db, controller, pty, live, worker } = await setup(undefined, {
      debugLog: (line) => logs.push(line),
    })
    live.capabilities = PUBLIC_CLI_CAPABILITIES.kimi ?? null
    advanceToIdleTtl()
    live.lastOutputAt = T0
    const boxTop = `╭${'─'.repeat(COLS - 2)}╮`
    const boxBottom = `╰${'─'.repeat(COLS - 2)}╯`
    const promptRow = `│ >${' '.repeat(COLS - 4)}│`
    const kimiScreen = (above: string[], statusRow: string) =>
      `${[...above, boxTop, promptRow, boxBottom, statusRow, '  context: 2% (16.7k/1M)'].join('\r\n')}\r\n`

    for (const statusRow of [
      ' Never Ask  Model thinking: max  [1 task running]  …/work',
      ' Never Ask  Model thinking: max  [2 tasks running]  [1 agen…',
      ' Never Ask  Model thinking: max  [1 task ru…',
      ' Never Ask swarm  Model thinking: max  [2 agents running]  …',
    ]) {
      await writeScreen(live, kimiScreen(['  Worked for 5s · done 1:55 PM'], statusRow))
      expect(controller.checkBlocker(live, Date.now(), 600_000), statusRow).toBe(
        'background_activity'
      )
    }
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)
    expect(live.status).toBe('idle')
    expect(db.getNode(worker.id)?.status).toBe('idle')
    expect(logs).toEqual([
      `[auto-sleep] debug blocker node=${worker.id} null -> background_activity`,
    ])

    await writeScreen(
      live,
      kimiScreen(
        [
          ' ● Status bars quote [1 task running] and [2 tasks running].',
          '   [1 task ru… — clipped label',
          '  Worked for 6s · done 1:57 PM',
        ],
        ' Never Ask  Model thinking: max  …/work  main'
      )
    )
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
    expect(db.getNode(worker.id)?.status).toBe('stopped')
    expect(logs.at(-1)).toBe(
      `[auto-sleep] debug blocker node=${worker.id} background_activity -> null`
    )
    controller.stop()
  })

  it('18. never blocks unknown custom CLIs on background-like status text', async () => {
    const { controller, pty, live, worker } = await setup()
    live.capabilities = null
    advanceToIdleTtl()
    const rule = '─'.repeat(COLS)
    await writeScreen(
      live,
      `✻ Churned for 0s · done 12:58 AM · 1 shell still running\r\n${rule}\r\n❯ \r\n${rule}\r\n  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage\r\n`
    )
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
    controller.stop()
  })

  it('19. ignores inbox-only pending system notices when checking pending messages (#14)', async () => {
    const { db, controller, live, worker, peer, project, root } = await setup()
    advanceToIdleTtl()
    db.insertMessage({
      task_id: worker.task_id,
      from_node_id: null,
      to_node_id: worker.id,
      kind: 'system',
      body: `[disconnect:recoverable] 节点 ${peer.name} 响应中断连`,
    })
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()

    const otherRoot = { ...root, id: 'other-root', task_id: 'other-task' }
    db.insertTaskWithRoot(
      {
        id: 'other-task',
        name: 'other',
        project_id: project.id,
        root_node_id: otherRoot.id,
        created_at: T0,
        updated_at: T0,
      },
      otherRoot,
      'other-token'
    )
    db.insertMessage({
      task_id: otherRoot.task_id,
      from_node_id: otherRoot.id,
      to_node_id: worker.id,
      kind: 'send',
      body: 'pending in a different task',
    })
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()

    const match = db.insertMessage({
      task_id: worker.task_id,
      from_node_id: peer.id,
      to_node_id: worker.id,
      kind: 'send',
      body: 'real pending send',
    })
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('pending_message')
    db.setMessageDelivery(match.id, 'failed')
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()
    controller.stop()
  })

  it('20. keeps a busy Kimi node on the queued-message panel running past quiet settle and never auto-sleeps it', async () => {
    const { db, controller, pty, live, worker } = await setup()
    live.capabilities = PUBLIC_CLI_CAPABILITIES.kimi ?? null
    const boxTop = `╭${'─'.repeat(COLS - 2)}╮`
    const boxBottom = `╰${'─'.repeat(COLS - 2)}╯`
    const promptRow = `│ >${' '.repeat(COLS - 4)}│`
    const statusRow = ' Never Ask  Model thinking: max  …/work  v0.4.1-dev'
    const kimiFrame = (above: string[]) =>
      `\x1b[2J\x1b[H${[...above, boxTop, promptRow, boxBottom, statusRow, '  context: 3% (26.8k/1M)'].join('\r\n')}\r\n`
    // Queue-panel chrome verbatim from QA's real Kimi run (`timelineTails[2]`, spinner replaced).
    const queuePanel = kimiFrame([
      '─'.repeat(26),
      '   ❯ QA_NORMAL_fnwox4 routine note',
      '   ❯ <studio-message from="leader" from_id="n-f714e06e" kind="send"> QA_STEER_y3m3kq: stop…',
      '   ↑ to edit · ctrl-s to steer immediately',
    ])

    pty.readiness.setStatus(worker.id, 'running', null)
    live.lastSubmitAt = Date.now()
    await writeScreen(live, queuePanel)
    pty.readiness.noteOutput(worker.id, live, queuePanel)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 300)
    expect(live.status).toBe('running')
    expect(db.getNode(worker.id)?.status).toBe('running')

    advanceToIdleTtl()
    live.lastOutputAt = T0
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('not_idle')
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)

    // Defense in depth: even if status were stale-idle, the queue panel itself blocks sleep.
    pty.readiness.setStatus(worker.id, 'idle', null)
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBe('screen_busy_or_prompt')
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(true)

    // Counter-case: a finished Kimi turn without queue panel or spinner goes idle and sleeps.
    const idleKimi = kimiFrame([' ● ALPHA-101', '  Worked for 11s · done 1:28 PM'])
    pty.readiness.setStatus(worker.id, 'running', null)
    await writeScreen(live, idleKimi)
    pty.readiness.noteOutput(worker.id, live, idleKimi)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 300)
    expect(live.status).toBe('idle')
    expect(db.getNode(worker.id)?.status).toBe('idle')
    live.lastOutputAt = T0
    expect(controller.checkBlocker(live, Date.now(), 600_000)).toBeNull()
    await controller.tick()
    expect(pty.isLive(worker.id)).toBe(false)
    controller.stop()
  })
})
