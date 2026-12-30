import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { getPendingHandoff, savePendingHandoff } from '../../src/kernel/handoff-recovery.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { KERNEL_LOCKED_MARKER, kernelLockPath } from '../../src/kernel/kernel-lock.ts'
import { discoverPresetModels } from '../../src/kernel/model-discovery.ts'
import * as kernelPaths from '../../src/kernel/paths.ts'
import { createLiveNode } from '../../src/kernel/pty-live-node.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  RecoveryEntry,
  StudioEvent,
  StudioMessage,
} from '../../src/shared/types.ts'

const dirs: string[] = []
const dbs: StudioDb[] = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const seedNode = (
  db: StudioDb,
  cwd: string,
  id = 'n-root',
  overrides: Partial<AgentNode> = {}
): AgentNode => {
  const project = db.createProject({ name: 'proj', root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id,
    task_id: 't-1',
    parent_id: null,
    name: id,
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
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
    ...overrides,
  }
  db.insertTaskWithRoot(
    {
      id: 't-1',
      project_id: project.id,
      name: 't-1',
      root_node_id: id,
      created_at: now,
      updated_at: now,
    },
    root,
    'node-secret'
  )
  return root
}

const makeRecoveryEntry = (node: AgentNode, projectId: string | null): RecoveryEntry => ({
  node_id: node.id,
  task_id: node.task_id,
  project_id: projectId,
  node_name: node.name,
  source: 'shutdown',
  was_status: 'running',
  needs_continue: false,
  had_interaction: false,
  session_id: node.session_id,
  priority: 1,
  state: 'pending',
  error: null,
  captured_at: Date.now(),
  continued_at: null,
  updated_at: Date.now(),
})

describe('cold-start orphaned pending messages (D3)', () => {
  const setup = () => {
    const home = makeDir('studio-cold-pending-')
    const cwd = makeDir('studio-cold-cwd-')
    vi.stubEnv('AGENT_STUDIO_HOME', home)
    vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
    vi.stubEnv('AGENT_STUDIO_NO_RESTORE', '1')
    const pathDiscovery = vi.spyOn(kernelPaths, 'discoverUserPath').mockResolvedValue('')
    const dbPath = join(home, 'studio.db')
    const seed = new StudioDb(dbPath)
    const node = seedNode(seed, cwd, 'n-root', {
      status: 'stopped',
      session_id: '11111111-2222-4333-8444-555555555555',
    })
    const insert = (db: StudioDb, kind: StudioMessage['kind'], body: string) =>
      db.insertMessage({
        task_id: node.task_id,
        from_node_id: kind === 'user' ? null : node.id,
        to_node_id: node.id,
        kind,
        body,
      })
    const boot = () =>
      bootstrapKernel({ dbPath, masterToken: 'cold-pending-test', autoRestore: false })
    return { home, dbPath, seed, node, insert, boot, pathDiscovery }
  }

  it('fails only previous-kernel ordinary pending rows under the boot lock', async () => {
    const { home, dbPath, seed, node, insert, boot, pathDiscovery } = setup()
    const submit = vi.spyOn(PtyManager.prototype, 'submitPrompt')
    try {
      const orphaned = [
        insert(seed, 'user', 'human text\nkept verbatim'),
        insert(seed, 'send', 'agent message'),
        insert(seed, 'report', 'parent report'),
      ]
      const notice = insert(seed, 'system', 'inbox-only notice')
      const handoff = insert(seed, 'system', 'handoff prompt')
      const pendingHandoff = {
        node_id: node.id,
        message_id: handoff.id,
        prompt: handoff.body,
        previous_session_id: node.session_id,
        created_at: handoff.created_at,
      }
      savePendingHandoff(seed, pendingHandoff)
      const delivered = insert(seed, 'send', 'already delivered')
      seed.setMessageDelivery(delivered.id, 'delivered')
      const failed = insert(seed, 'report', 'already failed')
      seed.setMessageDelivery(failed.id, 'failed')
      const previousRows = seed.listMessages(node.task_id, node.id)
      seed.close()

      const normal = new StudioDb(dbPath)
      try {
        expect(normal.listMessages(node.task_id, node.id)).toEqual(previousRows)
      } finally {
        normal.close()
      }
      const resetOnly = new StudioDb(dbPath, { resetActiveStatuses: true })
      try {
        expect(resetOnly.listMessages(node.task_id, node.id)).toEqual(previousRows)
      } finally {
        resetOnly.close()
      }

      const expected = previousRows.map((message) =>
        orphaned.some((orphan) => orphan.id === message.id)
          ? {
              ...message,
              delivery: 'failed',
              delivered_at: null,
              delivery_reason: 'kernel_restart',
            }
          : message
      )
      const first = await boot()
      let sameGeneration: StudioMessage
      try {
        expect(first.db.listMessages(node.task_id, node.id)).toEqual(expected)
        expect(getPendingHandoff(first.db, node.id)).toEqual(pendingHandoff)
        expect(
          first.db.listMessages(node.task_id, node.id).find((m) => m.id === notice.id)?.delivery
        ).toBe('pending')

        // Use the real headless screen/readiness and K13 predicate with an otherwise idle node.
        first.db.updateNode(node.id, { status: 'idle' })
        const now = Date.now()
        const cols = 60
        const live = createLiveNode(first.pty.screen, {
          node: first.db.getNode(node.id)!,
          incarnation: 1,
          capabilities: PUBLIC_CLI_CAPABILITIES.claude!,
          freshSessionId: null,
          proc: { pid: -1, cols, rows: 24 } as IPty,
          initialSize: { cols, rows: 24 },
          initialOffset: 0,
          logPath: join(home, 'synthetic.log'),
          startedAt: now - 11 * 60_000,
          abortCapture: new AbortController(),
          sessionCapture: null,
          initialSessionId: node.session_id,
        })
        live.status = 'idle'
        first.pty.liveNodes.set(node.id, live)
        first.pty.setFocusedNodes(new Set(['other-node']))
        try {
          const rule = '─'.repeat(cols)
          await new Promise<void>((resolve) =>
            live.headless.write(
              `⏺ Ready.\r\n${rule}\r\n❯ \r\n${rule}\r\n  ? for shortcuts\r\n`,
              resolve
            )
          )
          expect(first.autoSleep.checkBlocker(live, now, 600_000)).toBeNull()
          sameGeneration = insert(first.db, 'send', 'waiting in this generation')
          expect(first.autoSleep.checkBlocker(live, now, 600_000)).toBe('pending_message')
        } finally {
          first.pty.liveNodes.delete(node.id)
          first.pty.screen.dispose(live)
          first.db.updateNode(node.id, { status: 'stopped' })
        }

        const reconnect = async () => {
          const ws = new WebSocket(
            `${first.server.url.replace(/^http/, 'ws')}/ws?token=${first.masterToken}`
          )
          await new Promise<void>((resolve, reject) => {
            ws.onopen = () => resolve()
            ws.onerror = () => reject(new Error('WebSocket error'))
          })
          await new Promise<void>((resolve) => {
            ws.onclose = () => resolve()
            ws.close()
          })
        }
        await reconnect()
        await reconnect()
        const reader = new StudioDb(dbPath)
        try {
          expect(reader.listMessages(node.task_id, node.id)).toContainEqual(sameGeneration)
        } finally {
          reader.close()
        }
        await expect(boot()).rejects.toThrow(KERNEL_LOCKED_MARKER)
        expect(first.db.listMessages(node.task_id, node.id)).toContainEqual(sameGeneration)
        expect(submit).not.toHaveBeenCalled()
      } finally {
        await first.shutdown()
      }

      const second = await boot()
      try {
        expect(second.db.listMessages(node.task_id, node.id)).toEqual([
          ...expected,
          {
            ...sameGeneration,
            delivery: 'failed',
            delivered_at: null,
            delivery_reason: 'kernel_restart',
          },
        ])
        expect(getPendingHandoff(second.db, node.id)).toEqual(pendingHandoff)
        expect(submit).not.toHaveBeenCalled()
      } finally {
        await second.shutdown()
      }
    } finally {
      pathDiscovery.mockRestore()
      submit.mockRestore()
    }
  })

  it('closes the database and releases the cold-start lock if cleanup fails', async () => {
    const { dbPath, seed, node, insert, boot, pathDiscovery } = setup()
    const pending = insert(seed, 'send', 'retry cleanup on next boot')
    seed.db.exec(`
      CREATE TRIGGER fail_pending_cleanup BEFORE UPDATE OF delivery ON messages
      WHEN OLD.delivery = 'pending' AND NEW.delivery = 'failed'
      BEGIN SELECT RAISE(ABORT, 'synthetic pending cleanup failure'); END
    `)
    seed.close()
    const exitListeners = process.listeners('exit')
    const close = vi.spyOn(StudioDb.prototype, 'close')
    let unexpectedlyBooted: Awaited<ReturnType<typeof boot>> | undefined
    try {
      let failure: unknown
      try {
        unexpectedlyBooted = await boot()
      } catch (error) {
        failure = error
      }
      expect(failure).toMatchObject({
        message: expect.stringContaining('synthetic pending cleanup failure'),
      })
      expect(close).toHaveBeenCalledTimes(1)
      expect(existsSync(kernelLockPath(dbPath))).toBe(false)
      expect(process.listeners('exit')).toEqual(exitListeners)
      const repair = new StudioDb(dbPath)
      try {
        expect(repair.listMessages(node.task_id, node.id)).toEqual([pending])
        repair.db.exec('DROP TRIGGER fail_pending_cleanup')
      } finally {
        repair.close()
      }
      const kernel = await boot()
      try {
        expect(kernel.db.listMessages(node.task_id, node.id)).toEqual([
          { ...pending, delivery: 'failed', delivered_at: null, delivery_reason: 'kernel_restart' },
        ])
      } finally {
        await kernel.shutdown()
      }
    } finally {
      await unexpectedlyBooted?.shutdown()
      close.mockRestore()
      pathDiscovery.mockRestore()
    }
  })
})

describe('kernel_boot_id propagation', () => {
  it('exposes a per-boot UUID in snapshot, terminal.history RPC, and live terminal WS events', async () => {
    const home = makeDir('studio-boot-home-')
    const cwd = makeDir('studio-boot-cwd-')
    vi.stubEnv('AGENT_STUDIO_HOME', home)
    vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
    const dbPath = join(home, 'studio.db')
    const token = 'unit-master-token'

    const seed = new StudioDb(dbPath)
    const node = seedNode(seed, cwd)
    seed.close()

    const boot = async () => {
      const exitListeners = process.listeners('exit')
      const kernel = await bootstrapKernel({ dbPath, masterToken: token, autoRestore: false })
      const bootId = kernel.pty.kernelBootId
      expect(bootId).toMatch(/^[0-9a-f-]{36}$/)
      expect(kernel.service.snapshot().kernel_boot_id).toBe(bootId)

      const history = await fetch(`${kernel.server.url}/rpc/terminal.history`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ node_id: node.id }),
      }).then((r) => r.json() as Promise<{ data: { boot_id?: string } }>)
      expect(history.data.boot_id).toBe(bootId)

      const wsUrl = `${kernel.server.url.replace(/^http/, 'ws')}/ws?token=${token}&subscribe=${encodeURIComponent(node.id)}`
      const ws = new WebSocket(wsUrl)
      const received = new Promise<StudioEvent>((resolve, reject) => {
        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as StudioEvent
          if (msg.type === 'terminal' && msg.node_id === node.id) resolve(msg)
        }
        ws.onerror = () => reject(new Error('ws error'))
      })
      await new Promise<void>((resolve) => {
        ws.onopen = () => resolve()
      })
      const output = (
        kernel.pty as unknown as {
          output: Pick<PtyManager['output'], 'queueTerminalEmit' | 'flushTerminalEmit'>
        }
      ).output
      const liveNode = {
        nodeId: node.id,
        terminalChunks: [],
        terminalChars: 0,
        lastUserKeyAt: 0,
        totalCharOffset: 13,
        terminalFlushTimer: null,
      } as unknown as LiveNode
      output.queueTerminalEmit(liveNode, 'boot-id-check')
      output.flushTerminalEmit(liveNode)
      const event = await received
      ws.close()
      expect(event).toMatchObject({ type: 'terminal', node_id: node.id, boot_id: bootId })
      await kernel.shutdown()
      expect(process.listeners('exit')).toEqual(exitListeners)
      return bootId
    }

    const first = await boot()
    const second = await boot()
    expect(second).not.toBe(first)
  })
})

describe('shutdown and crash recovery snapshot integrity (P1-6)', () => {
  it('keeps the pre-stop recovery snapshot authoritative and never overwrites it from teardown mutations', async () => {
    const home = makeDir('studio-shutdown-home-')
    const cwd = makeDir('studio-shutdown-cwd-')
    vi.stubEnv('AGENT_STUDIO_HOME', home)
    vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
    const dbPath = join(home, 'studio.db')

    const seed = new StudioDb(dbPath)
    const node = seedNode(seed, cwd, 'n-root', {
      status: 'running',
      session_id: 'sess-before-stop',
    })
    const projectId = seed.getTask('t-1')!.project_id
    seed.close()

    const kernel = await bootstrapKernel({
      dbPath,
      masterToken: 'unit-master-token',
      autoRestore: false,
    })
    vi.spyOn(kernel.pty, 'captureShutdownRecoverySnapshot').mockReturnValue([
      makeRecoveryEntry(node, projectId),
    ])
    // Even if something mutates nodes.session_id while PTYs tear down, shutdown must not copy
    // post-teardown guesses back into recovery_entries.
    vi.spyOn(kernel.pty, 'stopAll').mockImplementation(async () => {
      kernel.db.updateNode(node.id, { session_id: 'sess-mutated-on-exit', status: 'stopped' })
    })
    await kernel.shutdown()

    const reopened = new StudioDb(dbPath)
    dbs.push(reopened)
    expect(reopened.getRecoveryEntry(node.id)).toMatchObject({
      source: 'shutdown',
      session_id: 'sess-before-stop',
    })
  })

  it('captureCrashRecoverySnapshot backfills nodes missing a pending shutdown entry instead of skipping all', () => {
    const dir = makeDir('studio-crash-backfill-')
    const dbPath = join(dir, 'studio.db')
    const seed = new StudioDb(dbPath)
    const nodeA = seedNode(seed, dir, 'n-a', { status: 'running', session_id: 'sess-a' })
    const projectId = seed.getTask('t-1')!.project_id
    const nodeB = seed.createNode({
      id: 'n-b',
      task_id: 't-1',
      parent_id: 'n-a',
      name: 'n-b',
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd: dir,
      status: 'running',
      session_id: 'sess-b',
      last_active_at: null,
      exit_code: null,
    }).node
    seed.replaceRecoveryEntries([makeRecoveryEntry(nodeA, projectId)])
    seed.close()

    // Boot-time resetActiveStatuses runs captureCrashRecoverySnapshot before marking nodes stopped.
    const db = new StudioDb(dbPath, { resetActiveStatuses: true })
    dbs.push(db)
    expect(db.getRecoveryEntry(nodeA.id)).toMatchObject({
      source: 'shutdown',
      session_id: 'sess-a',
    })
    expect(db.getRecoveryEntry(nodeB.id)).toMatchObject({ source: 'crash', session_id: 'sess-b' })
  })

  it.each([
    'n-a',
    'n-b',
  ])('preserves both shutdown entries after %s stops first, including on the next boot', (stoppedFirst) => {
    const dir = makeDir('studio-crash-partial-')
    const dbPath = join(dir, 'studio.db')
    const seed = new StudioDb(dbPath)
    const nodeA = seedNode(seed, dir, 'n-a', { status: 'running', session_id: 'sess-a' })
    const nodeB = seed.createNode({
      ...nodeA,
      id: 'n-b',
      name: 'n-b',
      parent_id: 'n-a',
      session_id: 'sess-b',
    }).node
    const failed = seed.createNode({
      ...nodeA,
      id: 'n-failed',
      name: 'failed',
      parent_id: 'n-a',
      status: 'stopped',
      session_id: null,
    }).node
    const projectId = seed.getTask('t-1')!.project_id
    seed.replaceRecoveryEntries([
      { ...makeRecoveryEntry(nodeA, projectId), needs_continue: true },
      { ...makeRecoveryEntry(nodeB, projectId), needs_continue: true, state: 'starting' },
      { ...makeRecoveryEntry(failed, projectId), state: 'failed', error: 'kept for retry' },
    ])
    seed.updateNode(stoppedFirst, { status: 'stopped' })
    seed.close()

    for (const boot of [1, 2]) {
      const db = new StudioDb(dbPath, { resetActiveStatuses: true })
      dbs.push(db)
      expect(db.listRecoveryEntries()).toHaveLength(3)
      for (const node of [nodeA, nodeB]) {
        expect(db.getRecoveryEntry(node.id)).toMatchObject({
          source: 'shutdown',
          state: 'pending',
          session_id: node.session_id,
          needs_continue: true,
        })
        if (boot === 2) {
          expect(db.claimRecoveryContinue(node.id)).toBe(true)
          expect(db.claimRecoveryContinue(node.id)).toBe(false)
        }
      }
      expect(db.getRecoveryEntry(failed.id)).toMatchObject({
        state: 'failed',
        error: 'kept for retry',
      })
      dbs.pop()
      db.close()
    }
  })
})

describe('detected_model stickiness cleanup & brand-scoped env (P1-7)', () => {
  it('clears session-detected models on explicit session switch/clear and on live /clear capture', async () => {
    for (const key of [
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_SMALL_FAST_MODEL',
      'CLAUDE_CODE_AUTO_MODE_MODEL',
      'CLAUDE_CODE_SUBAGENT_MODEL',
      'CLAUDE_CONFIG_DIR',
      'XDG_CONFIG_HOME',
    ]) {
      vi.stubEnv(key, '')
    }
    const home = makeDir('studio-model-home-')
    vi.stubEnv('HOME', home)
    const cwd = makeDir('studio-model-cwd-')
    const projectDir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(projectDir, { recursive: true })
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const node = seedNode(db, cwd, 'n-root', { session_id: 'sess-old' })
    db.updateNode(node.id, {
      detected_model: 'claude-opus-old',
      detected_model_source: 'session',
    })
    const pty = new PtyManager(
      db,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      () => ({})
    )
    const service = new StudioService(db, pty, {
      nodes: () => undefined,
      projects: () => undefined,
      tasks: () => undefined,
      presets: () => undefined,
    })

    await service.setNodeSession('t-1', node.id, 'sess-new', false)
    expect(db.getNode(node.id)).toMatchObject({
      session_id: 'sess-new',
      detected_model: null,
      detected_model_source: null,
    })
    await service.setNodeSession('t-1', node.id, null, false)
    expect(db.getNode(node.id)?.session_id).toBeNull()

    // Live /clear switch: model detected in sess-live-1 must not stick to sess-live-2.
    const liveNode = {
      nodeId: node.id,
      startedAt: Date.now() - 60_000,
      boundSessionId: null,
      boundAt: 0,
      hasCapturedSessionSinceStart: true,
      lastSessionSignalAt: 0,
      pendingSwitchAt: 0,
      expectedInitialSessionId: null,
      recentPrompts: [],
      totalCharOffset: 0,
    } as unknown as LiveNode
    const live = new Map<string, LiveNode>([[node.id, liveNode]])
    const arbiter = new SessionBindingArbiter(
      db,
      live,
      () => '',
      () => undefined
    )
    const capture = arbiter.startCapture(db.getNode(node.id)!, {
      spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
      brand: 'claude',
      preset: {
        id: 'claude',
        base_preset_id: 'claude',
        command: 'claude',
        args: [],
        env: { HOME: home },
      },
      startedAt: liveNode.startedAt,
      initialSessionId: null,
      getLiveRef: () => liveNode,
      isActive: () => true,
      trackModel: true,
      signal: new AbortController().signal,
    })!
    const writeSession = (id: string, model?: string) => {
      const u1 = '20000000-0000-4000-8000-000000000001'
      const u2 = '20000000-0000-4000-8000-000000000002'
      const rows: unknown[] = [
        {
          type: 'user',
          cwd,
          sessionId: id,
          uuid: u1,
          parentUuid: null,
          message: { role: 'user', content: 'hello' },
        },
      ]
      if (model) {
        rows.push({
          type: 'assistant',
          cwd,
          sessionId: id,
          uuid: u2,
          parentUuid: u1,
          message: { role: 'assistant', model, content: [] },
        })
      }
      writeFileSync(
        join(projectDir, `${id}.jsonl`),
        `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`
      )
    }

    writeSession('sess-live-1', 'claude-opus-4-6')
    capture.flushNow()
    expect(db.getNode(node.id)).toMatchObject({
      session_id: 'sess-live-1',
      detected_model: 'claude-opus-4-6',
      detected_model_source: 'session',
    })

    liveNode.lastSessionSignalAt = Date.now()
    liveNode.pendingSwitchAt = Date.now()
    writeSession('sess-live-2')
    capture.flushNow()
    expect(db.getNode(node.id)).toMatchObject({
      session_id: 'sess-live-2',
      detected_model: null,
      detected_model_source: null,
    })
    capture.stop(false)
  })

  it('reads brand-scoped model env vars so global OPENAI_MODEL does not leak into Qwen', () => {
    vi.stubEnv('HOME', makeDir('studio-env-home-'))
    vi.stubEnv('OPENAI_MODEL', 'gateway/gpt-global')
    vi.stubEnv('MODEL', 'gateway/generic-global')
    const preset = (id: string, base: string | null): CommandPreset => ({
      id,
      base_preset_id: base,
      display_name: id,
      command: id,
      args: [],
      env: {},
      is_builtin: base !== null,
      created_at: 0,
      updated_at: 0,
    })

    const qwenModels = discoverPresetModels(preset('qwen', 'qwen')).models.map((m) => m.id)
    expect(qwenModels).not.toContain('gateway/gpt-global')
    expect(qwenModels).not.toContain('gateway/generic-global')

    const customModels = discoverPresetModels(preset('my-wrapper', 'unknown-cli')).models.map(
      (m) => m.id
    )
    expect(customModels).toContain('gateway/generic-global')
  })
})
