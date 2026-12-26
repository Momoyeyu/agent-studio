import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type CallerContext, dispatchRpc, type RpcBody } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { upsertNodeDraft } from '../../src/kernel/db-drafts.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import { rememberObservedCommands } from '../../src/kernel/native-catalog.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type {
  AgentNode,
  NativeCatalog,
  NativeCommandResult,
  NodeInteractionState,
} from '../../src/shared/types.ts'

const dirs: string[] = []
const dbs: StudioDb[] = []
const DESKTOP: CallerContext = { isMaster: true, node: null }

beforeEach(() => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'studio-native-home-')))
  dirs.push(home)
  vi.stubEnv('AGENT_STUDIO_HOME', home)
  vi.stubEnv('HOME', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', home)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const createFixture = async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'studio-native-cwd-')))
  dirs.push(cwd)
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  vi.spyOn(pty, 'flushSessionCapture').mockImplementation(() => null)
  vi.spyOn(pty, 'isLive').mockReturnValue(false)
  const stop = vi.spyOn(pty, 'stop').mockResolvedValue()
  vi.spyOn(pty, 'start').mockResolvedValue()
  vi.spyOn(pty, 'appendNotice').mockImplementation(() => null)
  vi.spyOn(pty, 'submitPrompt').mockResolvedValue('delivered')
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'p', directories: [cwd] })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'native',
    preset_id: 'claude',
    root_name: 'root',
    effort: 'max',
  })
  const recruit = (name: string, parent: AgentNode, extra: Record<string, unknown> = {}) =>
    service.recruit({ task_id: task.id, parent_id: parent.id, name, start: false, ...extra })
  const rpc = <T>(method: string, body: RpcBody, ctx: CallerContext = DESKTOP) =>
    dispatchRpc(method, { task_id: task.id, ...body }, ctx, {
      service,
      broadcast: () => {},
    }) as Promise<T>
  return { db, pty, service, task, root, recruit, rpc, stop }
}

const codeOf = async (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (error: { code?: string }) => error.code ?? 'uncoded'
  )

describe('launch options persistence', () => {
  it('stores validated options on creation and refuses invalid ones before inserting', async () => {
    const { db, service, task, root, recruit } = await createFixture()
    expect(db.getNode(root.id)).toMatchObject({ effort: 'max', swarm: null })
    const kimi = await recruit('kimi', root, { preset_id: 'kimi', swarm: true })
    expect(db.getNode(kimi.id)).toMatchObject({ effort: null, swarm: true })
    expect(await codeOf(recruit('bad', root, { preset_id: 'kimi', effort: 'max' }))).toBe(
      'native_launch.unsupported'
    )
    expect(await codeOf(recruit('bad2', root, { swarm: true }))).toBe('native_launch.unsupported')
    expect(db.getNodeByName(task.id, 'bad')).toBeUndefined()
    expect(db.getNodeByName(task.id, 'bad2')).toBeUndefined()
    const tasks = db.listTasks().length
    expect(await codeOf(service.createTask({ name: 'x', preset_id: 'kimi', effort: 'high' }))).toBe(
      'native_launch.unsupported'
    )
    expect(db.listTasks()).toHaveLength(tasks)
  })

  it('carries options through handoffs, validates before stopping and restores them on return', async () => {
    const { db, service, task, root, stop } = await createFixture()
    expect(claimNodeSession(db, root.id, 'sess-a').ok).toBe(true)
    const handoff = (input: Record<string, unknown>) =>
      service.handoffNode({ task_id: task.id, target: root.id, handoff: true, ...input })
    stop.mockClear()
    expect(await codeOf(handoff({ preset_id: 'kimi', effort: 'max' }))).toBe(
      'native_launch.unsupported'
    )
    expect(stop).not.toHaveBeenCalled()
    await handoff({ model: 'opus' })
    expect(db.getNode(root.id)).toMatchObject({ effort: 'max' })
    expect(claimNodeSession(db, root.id, 'sess-b').ok).toBe(true)
    await handoff({ preset_id: 'kimi', swarm: true })
    expect(db.getNode(root.id)).toMatchObject({ preset_id: 'kimi', effort: null, swarm: true })
    await handoff({ preset_id: 'claude', effort: null })
    expect(db.getNode(root.id)).toMatchObject({ preset_id: 'claude', effort: null, swarm: null })
    const link = db.db
      .prepare('SELECT source_launch FROM node_handoff_links ORDER BY created_at DESC LIMIT 1')
      .get() as { source_launch: string }
    expect(JSON.parse(link.source_launch)).toMatchObject({ effort: null, swarm: true })
  })

  it('updates options from settings only when the CLI supports them', async () => {
    const { db, root, rpc } = await createFixture()
    await rpc('node.updateSettings', { target: root.id, effort: 'low' })
    expect(db.getNode(root.id)?.effort).toBe('low')
    expect(await codeOf(rpc('node.updateSettings', { target: root.id, swarm: true }))).toBe(
      'native_launch.unsupported'
    )
    await rpc('node.updateSettings', { target: root.id, preset_id: 'kimi' })
    expect(db.getNode(root.id)).toMatchObject({ preset_id: 'kimi', effort: null })
  })
})

const liveStub = (overrides: Partial<LiveNode> = {}): LiveNode =>
  ({
    nodeId: 'stub',
    incarnation: 1,
    userStopped: false,
    status: 'idle',
    claudeWaiting: false,
    activeInteraction: null,
    userComposing: false,
    userTyping: false,
    hasUnsubmittedPaste: false,
    userDraftChars: 0,
    promptDraft: '',
    draftSlashCommand: false,
    deferredPrompts: [],
    writer: { hasQueuedWork: false, screenState: () => ({ contentBlocker: null }) },
    ...overrides,
  }) as unknown as LiveNode

describe('native commands', () => {
  const setup = async () => {
    const fixture = await createFixture()
    const { root, recruit } = fixture
    const child = await recruit('child', root)
    const grandchild = await recruit('grandchild', child)
    const sibling = await recruit('sibling', root)
    const kimi = await recruit('kimi', root, { preset_id: 'kimi' })
    const send = vi.spyOn(fixture.pty, 'sendSlashCommand').mockResolvedValue()
    const screens: string[] = []
    vi.spyOn(fixture.pty, 'getRenderedScreen').mockImplementation(() => screens.at(-1) ?? '')
    const asNode = (node: AgentNode): CallerContext => ({ isMaster: false, node })
    const command = (target: AgentNode, line: string, ctx: CallerContext = DESKTOP, extra = {}) =>
      fixture.rpc<NativeCommandResult>(
        'node.nativeCommand',
        { target: target.id, line, ...extra },
        ctx
      )
    const goLive = (node: AgentNode, overrides: Partial<LiveNode> = {}) =>
      fixture.pty.liveNodes.set(
        node.id,
        liveStub({
          nodeId: node.id,
          capabilities: PUBLIC_CLI_CAPABILITIES[node.preset_id] ?? null,
          ...overrides,
        })
      )
    return { ...fixture, child, grandchild, sibling, kimi, send, screens, asNode, command, goLive }
  }

  it('never types commands meant for a different CLI into a still-running process', async () => {
    const { child, command, goLive, send } = await setup()
    goLive(child, { capabilities: PUBLIC_CLI_CAPABILITIES.kimi })
    expect((await command(child, '/status')).reason).toBe('stale')
    expect(send).not.toHaveBeenCalled()
  })

  it('lets agents command descendants only and rejects malformed lines', async () => {
    const { root, child, grandchild, sibling, command, asNode } = await setup()
    expect((await command(grandchild, '/status', asNode(child))).reason).toBe('not_running')
    expect((await command(grandchild, '/status', asNode(root))).reason).toBe('not_running')
    for (const [target, caller] of [
      [child, child],
      [sibling, child],
      [root, child],
    ] as const) {
      expect(await codeOf(command(target, '/status', asNode(caller)))).toBe(
        'native_command.permission'
      )
    }
    expect(await codeOf(command(child, '/model a\n/model b'))).toBe('native_command.invalid_line')
    expect(await codeOf(command({ ...child, id: 'n-missing' }, '/status'))).toBe(
      'native_command.not_found'
    )
  })

  it('separates commands from free text on CLIs that prompt on unknown commands', async () => {
    const { kimi, command, goLive, send } = await setup()
    goLive(kimi)
    expect((await command(kimi, '/swarm on run this task')).reason).toBe('unsupported')
    expect((await command(kimi, '/my-skill x')).reason).toBe('unverified_command')
    const skill = { name: '/my-skill', argument_hint: '<word>', description: 'Project skill' }
    rememberObservedCommands(kimi.id, 2, [skill])
    expect((await command(kimi, '/my-skill x')).reason).toBe('unverified_command')
    rememberObservedCommands(kimi.id, 1, [skill])
    vi.useFakeTimers()
    const observed = command(kimi, '/my-skill x')
    await vi.advanceTimersByTimeAsync(2000)
    expect((await observed).status).toBe('sent')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('requires an acknowledgement for commands that may save a user default', async () => {
    const { child, command, goLive, send } = await setup()
    goLive(child)
    const blocked = await command(child, '/effort max')
    expect(blocked).toMatchObject({ status: 'blocked', reason: 'persistence_unacknowledged' })
    expect(blocked.side_effects[0]).toContain('default')
    expect(send).not.toHaveBeenCalled()
  })

  it('reports each live guard in order and never types while one holds', async () => {
    const { db, service, child, command, goLive, send } = await setup()
    const reasonFor = async (overrides: Partial<LiveNode>) => {
      goLive(child, overrides)
      return (await command(child, '/status')).reason
    }
    const dialog = { kind: 'question' } as unknown as LiveNode['activeInteraction']
    expect(await reasonFor({ activeInteraction: dialog, status: 'running' })).toBe('dialog_pending')
    expect(await reasonFor({ status: 'running', userTyping: true })).toBe('busy')
    expect(await reasonFor({ claudeWaiting: true })).toBe('busy')
    expect(await reasonFor({ userTyping: true })).toBe('draft_pending')
    upsertNodeDraft(db.db, child.id, child.task_id, 'stored text')
    expect(await reasonFor({})).toBe('draft_pending')
    db.db.prepare('DELETE FROM node_drafts').run()
    const writer = (state: Record<string, unknown>) =>
      ({
        writer: { hasQueuedWork: false, screenState: () => ({ contentBlocker: null }), ...state },
      }) as unknown as Partial<LiveNode>
    expect(await reasonFor(writer({ screenState: () => ({ contentBlocker: 'menu' }) }))).toBe(
      'dialog_pending'
    )
    expect(await reasonFor(writer({ hasQueuedWork: true }))).toBe('queued')
    expect(await reasonFor({ deferredPrompts: [{}] } as unknown as Partial<LiveNode>)).toBe(
      'queued'
    )
    expect(send).not.toHaveBeenCalled()
    db.updateNode(child.id, { startup_command: 'bash' })
    expect(await reasonFor({})).toBe('custom_command')
    expect(service.getInteraction(child.id)).toBeNull()
  })

  it('reports a picker as awaiting input, uses only new lines as evidence and audits without arguments', async () => {
    const { db, service, child, command, goLive, screens, send } = await setup()
    goLive(child)
    screens.push('old line\n❯ ')
    const picker = { id: 'i', label: 'Select model', kind: 'question' } as NodeInteractionState
    send.mockImplementation(async () => {
      screens.push('old line\n❯ /model secret-model\n  Select model\n  ❯ 1. opus')
      vi.spyOn(service, 'getInteraction').mockReturnValue(picker)
    })
    const result = await command(child, '/model secret-model', DESKTOP, { allow_persistent: true })
    expect(result).toMatchObject({ status: 'awaiting_input', interaction: picker })
    expect(result.evidence).not.toContain('old line')
    expect(result.side_effects.join(' ')).toContain('default')
    const audit = db.db
      .prepare("SELECT body FROM messages WHERE body LIKE '[native-command]%'")
      .all() as Array<{ body: string }>
    expect(audit.map((row) => row.body)).toEqual([
      '[native-command] desktop -> @child /model (1 argument withheld)',
    ])
    expect(JSON.stringify(audit)).not.toContain('secret-model')
  })

  it('describes launch options and commands with their sources', async () => {
    const { root, child, kimi, rpc, asNode } = await setup()
    const claude = await rpc<NativeCatalog>('node.nativeCommands', { target: root.id })
    expect(claude).toMatchObject({
      brand: 'claude',
      launch_state: { effort: 'max' },
      launch: { effort: { syntax: '--effort <level>', source: 'capability' } },
      unknown_command: 'rejected',
    })
    expect(claude.commands.find((item) => item.name === '/effort')?.persistence).toContain(
      'default'
    )
    const kimiCatalog = await rpc<NativeCatalog>('node.nativeCommands', { target: kimi.id })
    expect(kimiCatalog).toMatchObject({ launch: { effort: null }, unknown_command: 'prompt' })
    expect(kimiCatalog.launch.swarm?.values).toEqual(['on', 'off'])
    expect(kimiCatalog.unavailable.map((item) => item.what)).toContain('live command list')
    await expect(
      rpc('node.nativeCommands', { target: child.id }, asNode(child))
    ).resolves.toMatchObject({ node_id: child.id })
    expect(
      await codeOf(rpc('node.nativeCommands', { target: child.id, observe: true }, asNode(child)))
    ).toBe('native_command.permission')
  })
  it('types only into known CLIs, rechecks scope before the paste and ignores a replaced process', async () => {
    const { db, service, root, child, grandchild, command, goLive, send, screens, asNode } =
      await setup()
    service.upsertPreset({ id: 'shell', display_name: 'Shell', command: 'bash' })
    db.updateNode(child.id, { preset_id: 'shell' })
    goLive(child)
    expect((await command(child, '/status')).reason).toBe('unsupported')
    db.updateNode(child.id, { preset_id: 'claude' })

    goLive(grandchild)
    send.mockImplementationOnce(async (_id, _line, isBlocked) => {
      service.moveNode(root.task_id, grandchild.id, root.id)
      if (isBlocked()) throw new Error('blocked before paste')
    })
    expect((await command(grandchild, '/status', asNode(child))).reason).toBe('stale')

    goLive(child)
    send.mockImplementationOnce(async () => {
      screens.push('Replacement process output')
      goLive(child)
    })
    const replaced = await command(child, '/status')
    expect(replaced).toMatchObject({ status: 'sent', reason: 'process_replaced', evidence: [] })
  })

  it('keeps omitted and null launch options apart through the RPC routes', async () => {
    const { db, root, child, rpc } = await setup()
    await rpc('node.handoff', { target: root.id, handoff: false, restart: false })
    expect(db.getNode(root.id)?.effort).toBe('max')
    await rpc('node.handoff', { target: root.id, handoff: false, restart: false, effort: null })
    expect(db.getNode(root.id)?.effort).toBeNull()
    await rpc('node.updateSettings', { target: child.id, effort: 'high' })
    await rpc('node.updateSettings', { target: child.id, name: 'child-renamed' })
    expect(db.getNode(child.id)?.effort).toBe('high')
  })
  it('explains writer refusals from the state at that moment instead of calling them stale', async () => {
    const { child, command, goLive, send } = await setup()
    goLive(child)
    send.mockImplementationOnce(async () => {
      goLive(child, { status: 'running' })
      throw new Error('blocked before paste')
    })
    expect((await command(child, '/status')).reason).toBe('busy')
    goLive(child)
    send.mockRejectedValueOnce(
      Object.assign(new Error('pasted'), { code: 'pasted_before_blocker' })
    )
    expect(await command(child, '/status')).toMatchObject({
      status: 'awaiting_input',
      reason: 'pasted_before_blocker',
    })
  })
})
