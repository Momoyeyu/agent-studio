import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { getNodeDraft, upsertNodeDraft } from '../../src/kernel/db-drafts.ts'
import { HeadlessScreenManager } from '../../src/kernel/headless-screen.ts'
import { NodeInputWriter, type WriterTarget } from '../../src/kernel/input-writer.ts'
import { analyzeRenderedScreen } from '../../src/kernel/interaction-prompt.ts'
import { deliverUrgentPrompt } from '../../src/kernel/interrupt-delivery.ts'
import { NodeDraftStore } from '../../src/kernel/node-drafts.ts'
import { PtyInputController } from '../../src/kernel/pty-input.ts'
import { PtyLifecycle } from '../../src/kernel/pty-lifecycle.ts'
import { createLiveNode } from '../../src/kernel/pty-live-node.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import { PtyReadinessMonitor } from '../../src/kernel/pty-readiness.ts'
import { type LiveNode, QUIET_SETTLE_MS } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import { hasBackgroundActivity } from '../../src/shared/background-activity.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { PresetCapabilities } from '../../src/shared/types.ts'

const RULE = '─'.repeat(60)
const CLAUDE_BUSY = `✶ Thinking… (2s)\r\n${RULE}\r\n❯ \r\n${RULE}\r\n  ⏵⏵ accept edits on · esc to interrupt`
const CLAUDE_IDLE = `⏺ Done.\r\n${RULE}\r\n❯ \r\n${RULE}\r\n  ? for shortcuts`
const CLAUDE_SLASH_MENU = `⏺ Done.\r\n${RULE}\r\n❯ /mod\r\n${RULE}\r\n  /model  Switch model\r\n  /mode   Switch mode`
const KIMI_BUSY = [
  '  ⠋ Working for 2s · Tip: ctrl-s to add guidance',
  ` ╭${RULE}╮`,
  ' │ >                                                          │',
  ` ╰${RULE}╯`,
  ' Never Ask  model  …/work',
].join('\r\n')
const KIMI_BLINK = [
  '  Done.',
  ` ╭${RULE}╮`,
  ' │ >                                                          │',
  ` ╰${RULE}╯`,
  ' Never Ask  model  …/work',
].join('\r\n')
const PERMISSION = [
  'Do you want to proceed?',
  '❯ 1. Yes',
  '  2. No',
  'Enter to confirm · Esc to cancel',
].join('\n')
const AGY_TIMER_SECONDS = [
  'Completed.',
  RULE,
  '> ',
  RULE,
  '  Waiting for 1h timer · 45s left',
  '? for shortcuts',
].join('\n')
const CLAUDE_MODEL_MENU = [
  '⏺ Done.',
  '> /model',
  `╭${RULE}╮`,
  '│ Select Model                                               │',
  '│ ❯ 1. Default (recommended)   Opus 4.5 · Most capable       │',
  '│   2. Sonnet                  Sonnet 4.5 for everyday tasks │',
  '│   Esc to cancel                                            │',
  `╰${RULE}╯`,
  RULE,
  '❯ ',
  RULE,
  '  ? for shortcuts',
].join('\r\n')
const KIMI_SLASH_DRAFT = [
  '  Done.',
  ` ╭${RULE}╮`,
  ' │ > /mod                                                     │',
  ` ╰${RULE}╯`,
  ' Never Ask  model  …/work',
].join('\n')

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

const createPtyHarness = async (presetId = 'claude') => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-v081-review-'))
  dirs.push(rootDir)
  vi.stubEnv('HOME', rootDir)
  vi.stubEnv('USERPROFILE', rootDir)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(rootDir, 'claude'))
  vi.stubEnv('CODEX_HOME', join(rootDir, 'codex'))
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
  const project = service.createProject({ name: 'review', root_dir: rootDir })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'review',
    root_name: 'leader',
    preset_id: presetId,
  })
  const worker = await service.recruit(
    { task_id: task.id, parent_id: root.id, name: 'worker', preset_id: presetId, start: false },
    root.id
  )
  written.length = 0
  await pty.start(worker.id)
  const renderScreen = async (screen: string) => {
    emitData(`\x1b[2J\x1b[H\x1b[?2004h${screen}`)
    await vi.advanceTimersByTimeAsync(40)
  }
  return { db, pty, service, task, root, worker, written, renderScreen }
}

// Lightweight PtyInputController + NodeDraftStore harness: exercises arbitrary CLI capabilities
// (e.g. Kimi) without PtyManager.start() probing real CLI session directories on disk.
const createInputHarness = async (capabilities: PresetCapabilities | null) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-v081-input-'))
  dirs.push(rootDir)
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  managers.push(pty)
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'input', root_dir: rootDir })
  const { root } = await service.createTask({
    project_id: project.id,
    name: 'input',
    preset_id: 'claude',
  })
  db.updateNode(root.id, { status: 'running' })

  const { output } = pty
  const written: string[] = []
  const proc = {
    write: (data: string) => {
      written.push(data)
      if (data.startsWith('\u001b[200~')) appendOutput('[Pasted text #1]')
    },
  } as unknown as IPty
  const live = new Map<string, ReturnType<typeof createLiveNode>>()
  const screen = new HeadlessScreenManager(
    live,
    (entry) => output.bufferText(entry),
    (t) => t
  )
  const liveNode = createLiveNode(screen, {
    node: { ...root, status: 'running' },
    incarnation: 1,
    capabilities,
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
  const sessions = new SessionBindingArbiter(
    db,
    live,
    (entry) => output.bufferText(entry),
    () => {}
  )
  live.set(root.id, liveNode)
  const readiness = new PtyReadinessMonitor(
    db,
    live,
    screen,
    { onTerminal: () => {}, onNodesChanged: () => {} },
    new PtyLifecycle()
  )
  const drafts = new NodeDraftStore(db, live, screen, (nodeId) => {
    const entry = live.get(nodeId)
    if (entry) readiness.scheduleQuietCheck(entry, QUIET_SETTLE_MS)
  })
  const input = new PtyInputController(live, screen, sessions, readiness, (entry, kind) =>
    drafts.onDraftChange(entry, kind)
  )
  const appendOutput = (text: string) => {
    output.appendBuffer(liveNode, text)
    liveNode.totalCharOffset += text.length
  }
  input.attachWriter(liveNode, output)
  const render = (text: string) => {
    const frame = `\x1b[2J\x1b[H\x1b[?2004h${text}`
    appendOutput(frame)
    screen.queueWrite(liveNode, frame)
    readiness.noteOutput(root.id, liveNode, text)
  }
  return { db, nodeId: root.id, liveNode, input, written, render, drafts }
}

const createWriterHarness = (capabilities: PresetCapabilities | null, getScreen: () => string) => {
  const written: string[] = []
  let output = ''
  const submittedPrompts: string[] = []
  const target: WriterTarget = {
    isAlive: () => true,
    write: (data) => {
      written.push(data)
      if (data.startsWith('\u001b[200~')) output += '[Pasted text #1]'
    },
    getOutputLength: () => output.length,
    getOutputSince: (offset) => output.slice(offset),
    getTail: () => output,
    getScreen,
    isBracketedPasteEnabled: () => true,
    onPromptSubmitted: (text) => submittedPrompts.push(text),
  }
  const writer = new NodeInputWriter(target, capabilities)
  const liveNode = {
    nodeId: 'n-w',
    status: 'running',
    userStopped: false,
    lastSubmitAt: Date.now() - 5000,
    writer,
    capabilities,
  } as unknown as LiveNode
  return {
    writer,
    liveNode,
    live: new Map([[liveNode.nodeId, liveNode]]),
    written,
    submittedPrompts,
  }
}

describe('0.8.1 kernel review Stream A regressions', () => {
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

  it.each([
    ['ordinary', {}],
    ['urgent', { interrupt: true }],
  ] as const)('blocks %s sends in a model menu, including unparsed frames and timeouts', async (_path, options) => {
    const { input, nodeId, liveNode, written, render } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.claude ?? null
    )
    render(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1500)
    // Start sending before xterm parses the queued menu frame.
    render(CLAUDE_MODEL_MENU)
    const pending = input.submitPrompt(nodeId, 'after the menu', options)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await pending).toBe('queued')
    expect(written).toEqual([])
    expect(liveNode.activeInteraction).toBeNull()
    render(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(written).toEqual(['\x1b[200~after the menu\x1b[201~', '\r'])
  })

  it('fails a direct send fast in a model menu instead of writing or queueing behind it', async () => {
    const { input, nodeId, liveNode, written, render } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.claude ?? null
    )
    render(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1500)
    render(CLAUDE_MODEL_MENU)
    const pending = input.submitPrompt(nodeId, 'after the menu', { direct: true })
    const rejects = expect(pending).rejects.toMatchObject({ code: 'interaction_blocked' })
    await vi.advanceTimersByTimeAsync(10_000)
    await rejects
    expect(written).toEqual([])
    expect(input.getDeferredPromptCount(nodeId)).toBe(0)
    expect(liveNode.activeInteraction).toBeNull()
    render(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(written).toEqual([])
  })

  it.each([
    ['ordinary', {}, CLAUDE_MODEL_MENU],
    ['direct', { direct: true }, PERMISSION],
    ['urgent', { interrupt: true }, CLAUDE_MODEL_MENU],
    ['deferred', {}, PERMISSION],
  ] as const)('fails a half-pasted %s message with no automatic replay', async (path, options, blocker) => {
    const { input, nodeId, written, render } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.claude ?? null
    )
    render(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1500)
    const onOutcome = vi.fn()
    const onFailed = vi.fn()
    const onDelivered = vi.fn()
    if (path === 'deferred') input.setUserComposing(nodeId, true)
    const pending = input.submitPrompt(nodeId, 'partial prompt', {
      ...options,
      onOutcome,
      onFailed,
      onDelivered,
    })
    if (path === 'deferred') {
      await expect(pending).resolves.toBe('queued')
      input.setUserComposing(nodeId, false)
      await vi.advanceTimersByTimeAsync(460)
    } else {
      await vi.advanceTimersByTimeAsync(45)
    }
    expect(written).toEqual(['\x1b[200~partial prompt\x1b[201~'])
    render(blocker.replaceAll(/(?<!\r)\n/g, '\r\n'))
    await vi.advanceTimersByTimeAsync(500)
    expect(await pending).toBe('queued')
    expect(onOutcome).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'pasted_before_blocker',
        written: true,
      })
    )
    expect(onFailed).toHaveBeenCalledOnce()
    expect(onFailed).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'pasted_before_blocker' })
    )
    expect(onDelivered).not.toHaveBeenCalled()
    expect(input.getDeferredPromptCount(nodeId)).toBe(0)
    render(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(written).toEqual(['\x1b[200~partial prompt\x1b[201~'])
  })

  it.each([
    1, 2, 3,
  ])('lets urgent Kimi steering jump %d prequeued ordinary waits and replays them in order', async (count) => {
    const { input, nodeId, written, render } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.kimi ?? null
    )
    render(KIMI_BUSY)
    await vi.advanceTimersByTimeAsync(1200)
    const bodies = Array.from({ length: count }, (_, i) => `ordinary ${i}`)
    const normal = bodies.map((body) => input.submitPrompt(nodeId, body))
    await vi.advanceTimersByTimeAsync(150)
    const urgent = input.submitPrompt(nodeId, 'urgent', { interrupt: true })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(urgent).resolves.toBe('delivered')
    expect(await Promise.all(normal)).toEqual(bodies.map(() => 'queued'))
    expect(written).toEqual(['\x1b[200~urgent\x1b[201~', '\x13'])

    render(KIMI_BLINK)
    await vi.advanceTimersByTimeAsync(5000)
    expect(written.slice(2)).toEqual(bodies.flatMap((body) => [`\x1b[200~${body}\x1b[201~`, '\r']))
  })

  it('serializes agent Enter behind a paste and stops a later response at the first human key', async () => {
    const { input, nodeId, written, render } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.claude ?? null
    )
    render(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1200)
    const send = input.submitPrompt(nodeId, 'Chat', { direct: true })
    await vi.advanceTimersByTimeAsync(80)
    const keys = input.sendKeys(nodeId, { keys: ['enter'] })
    await vi.advanceTimersByTimeAsync(1000)
    expect(await send).toBe('delivered')
    expect(await keys).toMatchObject({ sent_steps: 1 })
    expect(written).toEqual(['\x1b[200~Chat\x1b[201~', '\r', '\r'])

    const respond = input.sendKeys(nodeId, { text: 'answer' })
    await vi.advanceTimersByTimeAsync(45)
    input.writeInput(nodeId, 'human draft')
    await vi.advanceTimersByTimeAsync(1000)
    expect(await respond).toMatchObject({ sent_steps: 1 })
    expect(written.slice(3)).toEqual(['answer', 'human draft'])
  })

  it('keeps restored text out of both automatic message submits and agent Enter', async () => {
    const { db, input, nodeId, liveNode, written, render, drafts } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.claude ?? null
    )
    upsertNodeDraft(db.db, nodeId, liveNode.taskId, 'restore without submitting')
    render(CLAUDE_IDLE)
    drafts.scheduleRestore(liveNode)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await input.submitPrompt(nodeId, 'ordinary')).toBe('queued')
    await expect(input.submitPrompt(nodeId, 'direct', { direct: true })).rejects.toMatchObject({
      code: 'user_typing',
    })
    expect(await input.submitPrompt(nodeId, 'urgent', { interrupt: true })).toBe('queued')
    await expect(input.sendKeys(nodeId, { keys: ['enter'] })).rejects.toThrow(/输入中/)
    expect(written).toEqual(['\x1b[200~restore without submitting\x1b[201~'])
    expect(getNodeDraft(db.db, nodeId)?.content).toBe('restore without submitting')
    input.failDeferredPrompts(liveNode, new Error('test ended'))
  })

  it('only accepts a valid scoped master model command on an idle empty supported terminal', async () => {
    const { service, task, worker, pty, db, written, renderScreen } =
      await createPtyHarness('claude')
    await renderScreen(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1500)
    const model = 'provider/model-4[1m]'
    const body = { task_id: task.id, node_id: worker.id, model }
    const ctx = { isMaster: true, node: null }
    const deps = { service, broadcast: vi.fn() }
    const send = (patch = {}) =>
      dispatchRpc('node.sendModelCommand', { ...body, ...patch }, ctx, deps)
    await expect(
      dispatchRpc('node.sendModelCommand', body, { isMaster: false, node: worker }, deps)
    ).rejects.toThrow(/master/)
    await expect(send({ task_id: 'other-task' })).rejects.toThrow(/task/)
    await expect(send({ node_id: 'missing' })).rejects.toThrow(/task/)
    await expect(send({ model: 'bad\r/clear' })).rejects.toThrow(/模型 ID/)
    const live = pty.liveNodes.get(worker.id)!
    const priorWrite = Promise.withResolvers<void>()
    const holding = live.writer.enqueue(() => priorWrite.promise)
    await expect(send()).rejects.toThrow(/清空输入/)
    priorWrite.resolve()
    await holding
    service.handleInteractionChange(worker.id, {
      kind: 'permission',
      label: '权限确认请求',
      excerpt: 'pending',
    })
    await expect(send()).rejects.toThrow(/清空输入/)
    service.dismissInteraction(worker.id)
    pty.setUserComposing(worker.id, true)
    await expect(send()).rejects.toThrow(/清空输入/)
    pty.setUserComposing(worker.id, false)
    await renderScreen(CLAUDE_MODEL_MENU)
    await expect(send()).rejects.toThrow(/菜单/)
    upsertNodeDraft(db.db, worker.id, task.id, 'on disk')
    await expect(send()).rejects.toThrow(/清空输入/)
    db.db.prepare('DELETE FROM node_drafts WHERE node_id = ?').run(worker.id)
    await renderScreen(CLAUDE_IDLE.replace('❯ ', '❯ screen-only draft'))
    await expect(send()).rejects.toThrow(/清空输入/)
    expect(written).toEqual([])

    await renderScreen(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1500)
    const pending = send()
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toBeUndefined()
    expect(written).toEqual([`\x1b[200~/model ${model}\x1b[201~`, '\r'])
  })

  it('records header and studio /model submissions once through the writer submit hook', async () => {
    const spy = vi.spyOn(SessionBindingArbiter.prototype, 'recordSubmittedPrompt')
    try {
      const claude = await createInputHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null)
      claude.liveNode.status = 'idle'
      claude.render(CLAUDE_IDLE)
      await vi.advanceTimersByTimeAsync(1500)
      const header = claude.input.sendModelCommand(claude.nodeId, 'opus', () => true)
      await vi.advanceTimersByTimeAsync(1000)
      await expect(header).resolves.toBeUndefined()
      expect(spy.mock.calls.map((call) => call[1])).toEqual(['/model opus'])

      spy.mockClear()
      claude.liveNode.status = 'idle'
      claude.render(CLAUDE_IDLE)
      await vi.advanceTimersByTimeAsync(1500)
      const command = claude.input.sendSlashCommand(claude.nodeId, '/model', () => true)
      await vi.advanceTimersByTimeAsync(1000)
      await expect(command).resolves.toBeUndefined()
      expect(spy.mock.calls.map((call) => call[1])).toEqual(['/model'])
    } finally {
      spy.mockRestore()
    }
  })

  it('rejects model switches on a running terminal or a CLI without the session command', async () => {
    const claude = await createInputHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null)
    claude.render(CLAUDE_BUSY)
    await expect(
      claude.input.sendModelCommand(claude.nodeId, 'sonnet', () => true)
    ).rejects.toThrow(/空闲/)
    expect(claude.written).toEqual([])

    const kimi = await createInputHarness(PUBLIC_CLI_CAPABILITIES.kimi ?? null)
    kimi.render(KIMI_BLINK)
    await vi.advanceTimersByTimeAsync(1200)
    await expect(kimi.input.sendModelCommand(kimi.nodeId, 'kimi', () => true)).rejects.toThrow(
      /不支持/
    )
    expect(kimi.written).toEqual([])
  })

  it('rejects a model switch before the write when the PTY is replaced, and before Enter on new human input', async () => {
    const { pty, worker, written, renderScreen } = await createPtyHarness('claude')
    await renderScreen(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1500)
    const original = pty.liveNodes.get(worker.id)!
    const pending = pty.sendModelCommand(worker.id, 'sonnet', () => false)
    const replaced = expect(pending).rejects.toThrow()
    pty.liveNodes.set(worker.id, { ...original })
    await replaced
    expect(written).toEqual([])

    pty.liveNodes.set(worker.id, original)
    const raced = pty.sendModelCommand(worker.id, 'sonnet', () => false)
    const failed = expect(raced).rejects.toMatchObject({ code: 'pasted_before_blocker' })
    await vi.advanceTimersByTimeAsync(80)
    pty.writeInput(worker.id, 'human')
    await vi.advanceTimersByTimeAsync(1000)
    await failed
    expect(written).toEqual(['\x1b[200~/model sonnet\x1b[201~', 'human'])
  })

  it('#1 preserves user keystrokes typed during an urgent Kimi steer submit section', async () => {
    const { db, nodeId, liveNode, input, written, render } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.kimi ?? null
    )
    liveNode.lastSubmitAt = Date.now() - 5000
    render(KIMI_BUSY)
    liveNode.status = 'running'
    await vi.advanceTimersByTimeAsync(40)

    const pending = input.submitPrompt(nodeId, 'urgent steer', { interrupt: true })
    await vi.advanceTimersByTimeAsync(40)
    render(KIMI_BLINK)
    await vi.advanceTimersByTimeAsync(200)
    input.writeInput(nodeId, 'hello')
    await vi.advanceTimersByTimeAsync(80)
    render(KIMI_BUSY)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toBe('delivered')

    expect(written.at(-2)).toBe('\u0013')
    expect(written.at(-1)).toBe('hello')
    expect(liveNode.promptDraft).toBe('hello')
    expect(liveNode.userDraftChars).toBe(5)
    expect(liveNode.userTyping).toBe(true)
    await vi.advanceTimersByTimeAsync(600)
    expect(getNodeDraft(db.db, nodeId)?.content).toBe('hello')
  })

  it('#1 preserves user keystrokes typed during a human Chat direct send paste-ack', async () => {
    const { db, pty, service, task, worker, written, renderScreen } =
      await createPtyHarness('claude')
    await renderScreen(CLAUDE_IDLE)
    const pending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'direct message',
    })
    await vi.advanceTimersByTimeAsync(40)
    pty.writeInput(worker.id, 'draft')
    await vi.advanceTimersByTimeAsync(1000)
    await pending

    expect(written.at(-1)).toBe('draft')
    const live = pty.liveNodes.get(worker.id)
    expect(live?.promptDraft).toBe('draft')
    expect(live?.userTyping).toBe(true)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('draft')
  })

  it('#2 reports pasted_before_blocker (not delivered) when a dialog opens during the 300ms steer re-check', async () => {
    let screen = KIMI_BUSY
    const h = createWriterHarness(PUBLIC_CLI_CAPABILITIES.kimi ?? null, () => screen)
    const markSubmitted = vi.fn()
    const pending = deliverUrgentPrompt({
      live: h.live,
      liveNode: h.liveNode,
      text: 'urgent steer during blink',
      options: {},
      markSubmitted,
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(50)
    screen = KIMI_BLINK
    await vi.advanceTimersByTimeAsync(270)
    screen = PERMISSION
    await vi.advanceTimersByTimeAsync(800)

    await expect(pending).resolves.toEqual({
      delivery: 'queued',
      action: 'blocked',
      reason: 'pasted_before_blocker',
      written: true,
    })
    expect(h.written).toEqual(['\u001b[200~urgent steer during blink\u001b[201~'])
    expect(h.submittedPrompts).toEqual([])
    expect(markSubmitted).not.toHaveBeenCalled()
  })

  it('#3 pure studio interrupt keeps draft/typing state intact so queued prompts do not overwrite /mod', async () => {
    const { db, pty, service, task, root, worker, written, renderScreen } =
      await createPtyHarness('claude')
    await renderScreen(CLAUDE_BUSY)
    pty.writeInput(worker.id, '/mod')
    await vi.advanceTimersByTimeAsync(1200)
    const queued = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      targets: [worker.id],
      kind: 'send',
      body: 'queued normal msg',
    })
    expect(queued[0]?.delivery).toBe('queued')
    written.length = 0

    const interrupting = service.interrupt(task.id, worker.id)
    await vi.advanceTimersByTimeAsync(60)
    await renderScreen(`⏺ Done.\r\n${RULE}\r\n❯ /mod\r\n${RULE}\r\n  ? for shortcuts`)
    await vi.advanceTimersByTimeAsync(2500)
    await interrupting

    const live = pty.liveNodes.get(worker.id)
    expect(live?.promptDraft).toBe('/mod')
    expect(live?.userDraftChars).toBe(4)
    expect(live?.userTyping).toBe(true)
    expect(getNodeDraft(db.db, worker.id)?.content).toBe('/mod')
    expect(written).toEqual(['\x1b'])
    expect(pty.getDeferredPromptCount(worker.id)).toBe(1)
  })

  it('#4 queues urgent text while a screen-only slash draft remains in the composer', async () => {
    const { db, pty, service, task, root, worker, written, renderScreen } =
      await createPtyHarness('claude')
    await renderScreen(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1500)
    expect(pty.liveNodes.get(worker.id)?.status).toBe('idle')
    await renderScreen(CLAUDE_SLASH_MENU)
    // The harness repaints the whole frame (two 60-char rules > ACTIVE_STREAM_CHARS_THRESHOLD);
    // real `/` keystroke echoes are small diffs, so reset the stream counter before quiet checks.
    const live = pty.liveNodes.get(worker.id)!
    live.activeOutputChars = 0
    live.status = 'idle'
    db.updateNode(worker.id, { status: 'idle' })
    await vi.advanceTimersByTimeAsync(1500)
    expect(live.status).toBe('idle')
    expect(analyzeRenderedScreen(CLAUDE_SLASH_MENU, PUBLIC_CLI_CAPABILITIES.claude)).toEqual({
      prompt: null,
      busy: false,
      ready: false,
    })

    const startedAt = Date.now()
    const pending = service.send({
      task_id: task.id,
      from_node_id: root.id,
      targets: [worker.id],
      kind: 'send',
      body: 'urgent with menu open',
      interrupt: true,
    })
    await vi.advanceTimersByTimeAsync(600)
    const result = await pending
    expect(result[0]).toMatchObject({
      delivery: 'queued',
      interrupt: 'queued',
      reason: 'user_typing',
    })
    expect(Date.now() - startedAt).toBeLessThan(1000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(written).toEqual([])
    await renderScreen(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(written).toEqual([expect.stringContaining('urgent with menu open'), '\r'])
  })

  it('#4 fails a human urgent Chat send fast while a screen-only slash draft remains in the composer', async () => {
    const { db, pty, service, task, worker, written, renderScreen } =
      await createPtyHarness('claude')
    await renderScreen(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1500)
    expect(pty.liveNodes.get(worker.id)?.status).toBe('idle')
    await renderScreen(CLAUDE_SLASH_MENU)
    const live = pty.liveNodes.get(worker.id)!
    live.activeOutputChars = 0
    live.status = 'idle'
    db.updateNode(worker.id, { status: 'idle' })
    await vi.advanceTimersByTimeAsync(1500)
    // The tracker saw no keystrokes, so only the visible screen draft can block the send.
    expect(live.promptDraft).toBe('')
    expect(live.userDraftChars).toBe(0)

    const startedAt = Date.now()
    const pending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'human urgent with menu open',
      interrupt: true,
    })
    await vi.advanceTimersByTimeAsync(600)
    const result = await pending
    expect(result[0]).toMatchObject({
      delivery: 'failed',
      interrupt: 'blocked',
      reason: 'user_typing',
    })
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
    expect(db.listMessages(task.id, worker.id)[0]?.delivery).toBe('failed')
    await renderScreen(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(written).toEqual([])
  })

  it('#4 pure studio interrupt returns already_idle without Esc on an idle slash autocomplete', async () => {
    const { db, pty, worker, written, renderScreen } = await createPtyHarness('claude')
    await renderScreen(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1500)
    expect(pty.liveNodes.get(worker.id)?.status).toBe('idle')
    await renderScreen(CLAUDE_SLASH_MENU)
    const live = pty.liveNodes.get(worker.id)!
    live.activeOutputChars = 0
    live.status = 'idle'
    db.updateNode(worker.id, { status: 'idle' })
    await vi.advanceTimersByTimeAsync(1500)
    expect(live.status).toBe('idle')
    written.length = 0
    const pending = pty.interrupt(worker.id)
    await vi.advanceTimersByTimeAsync(500)
    await expect(pending).resolves.toBe('already_idle')
    expect(written).toEqual([])
  })

  it('#5 marks interrupt --message to a stopped node failed instead of leaving an orphan pending row', async () => {
    const { db, service, task, root } = await createPtyHarness('claude')
    const stopped = await service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'slept', preset_id: 'claude', start: false },
      root.id
    )
    const result = await service.interrupt(task.id, stopped.id, 'stop and check X', root.id)
    expect(result[0]).toMatchObject({
      delivery: 'failed',
      reason: 'node_not_running',
      interrupt: 'not_running',
    })
    const rows = db.listMessages(task.id, stopped.id)
    expect(rows.at(-1)?.delivery).toBe('failed')
    expect(db.getNode(stopped.id)?.unread_count).toBe(0)
  })

  it('#6 treats agy background timer countdown in seconds as idle background activity, not busy', async () => {
    const agy = PUBLIC_CLI_CAPABILITIES.agy ?? null
    expect(analyzeRenderedScreen(AGY_TIMER_SECONDS, agy)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
    expect(hasBackgroundActivity(AGY_TIMER_SECONDS, agy)).toBe(true)

    const h = createWriterHarness(agy, () => AGY_TIMER_SECONDS)
    h.liveNode.status = 'idle'
    const pending = deliverUrgentPrompt({
      live: h.live,
      liveNode: h.liveNode,
      text: 'check now',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(1500)
    await expect(pending).resolves.toMatchObject({ delivery: 'delivered', action: 'submitted' })
    expect(h.written).not.toContain('\u001b')
  })

  it('keeps subsequent keystrokes on a draft while an urgent message is deferred', async () => {
    const { nodeId, liveNode, input, render } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.claude ?? null
    )
    liveNode.lastSubmitAt = Date.now() - 5000
    render(CLAUDE_IDLE)
    liveNode.status = 'idle'
    await vi.advanceTimersByTimeAsync(40)
    input.writeInput(nodeId, 'fix the ')
    await vi.advanceTimersByTimeAsync(40)

    const pending = input.submitPrompt(nodeId, 'urgent redirect', { interrupt: true })
    await vi.advanceTimersByTimeAsync(40)
    input.writeInput(nodeId, 'bug')
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toBe('queued')

    expect(liveNode.promptDraft).toBe('fix the bug')
    expect(liveNode.userDraftChars).toBe(11)
    expect(liveNode.userTyping).toBe(true)
    input.writeInput(nodeId, '\x15')
    expect(liveNode.userDraftChars).toBe(0)
    await vi.advanceTimersByTimeAsync(1600)
    expect(liveNode.userTyping).toBe(false)
  })

  it('defers a correction if a user starts drafting while Esc settles', async () => {
    const { nodeId, liveNode, input, written, render } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.claude ?? null
    )
    render(CLAUDE_BUSY)
    await vi.advanceTimersByTimeAsync(50)
    const onOutcome = vi.fn()
    const pending = input.submitPrompt(nodeId, 'late urgent', { interrupt: true, onOutcome })
    await vi.advanceTimersByTimeAsync(80)
    expect(written).toEqual(['\x1b'])
    input.writeInput(nodeId, 'human draft')
    render(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toBe('queued')
    expect(onOutcome).toHaveBeenLastCalledWith({
      delivery: 'queued',
      reason: 'user_typing',
      written: false,
    })
    expect(written).toEqual(['\x1b', 'human draft'])
    expect(liveNode.promptDraft).toBe('human draft')
    input.writeInput(nodeId, '\x15')
    await vi.advanceTimersByTimeAsync(2000)
    expect(written).toEqual(['\x1b', 'human draft', '\x15', '\x1b[200~late urgent\x1b[201~', '\r'])
  })

  it('#4c does not paste and press Enter into an open modal /model menu on an idle node', async () => {
    const { db, pty, service, task, root, worker, written, renderScreen } =
      await createPtyHarness('claude')
    await renderScreen(CLAUDE_IDLE)
    await vi.advanceTimersByTimeAsync(1500)
    await renderScreen(CLAUDE_MODEL_MENU)
    const live = pty.liveNodes.get(worker.id)!
    live.activeOutputChars = 0
    live.status = 'idle'
    db.updateNode(worker.id, { status: 'idle' })
    await vi.advanceTimersByTimeAsync(1500)
    expect(analyzeRenderedScreen(CLAUDE_MODEL_MENU, PUBLIC_CLI_CAPABILITIES.claude)).toEqual({
      prompt: null,
      busy: false,
      ready: false,
    })
    written.length = 0

    const pending = service.send({
      task_id: task.id,
      from_node_id: root.id,
      targets: [worker.id],
      kind: 'send',
      body: 'urgent while model picker open',
      interrupt: true,
    })
    await vi.advanceTimersByTimeAsync(600)
    expect(written).toEqual([])
    await vi.advanceTimersByTimeAsync(8000)
    await pending
  })

  it('#4d still upgrades a slow-TTFT Kimi turn to Ctrl-S when its spinner paints during paste-ack', async () => {
    let screen = '  Output is repainting'
    const h = createWriterHarness(PUBLIC_CLI_CAPABILITIES.kimi ?? null, () => screen)
    h.liveNode.lastSubmitAt = Date.now()
    const pending = deliverUrgentPrompt({
      live: h.live,
      liveNode: h.liveNode,
      text: 'urgent redirect',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(900)
    expect(h.written).toEqual(['\u001b[200~urgent redirect\u001b[201~'])
    screen = KIMI_BUSY
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toEqual({
      delivery: 'delivered',
      action: 'steered',
      written: true,
    })
    expect(h.written).toEqual(['\u001b[200~urgent redirect\u001b[201~', '\u0013'])
  })

  it('#4e pure interrupt still sends Esc on a running node in a spinner blink behind a / draft', async () => {
    const { nodeId, liveNode, input, written, render } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.kimi ?? null
    )
    liveNode.lastSubmitAt = Date.now() - 5000
    render(KIMI_SLASH_DRAFT)
    liveNode.status = 'running'
    await vi.advanceTimersByTimeAsync(40)
    expect(analyzeRenderedScreen(KIMI_SLASH_DRAFT, PUBLIC_CLI_CAPABILITIES.kimi)).toEqual({
      prompt: null,
      busy: false,
      ready: false,
    })
    written.length = 0

    const pending = input.interrupt(nodeId)
    await vi.advanceTimersByTimeAsync(600)
    await expect(pending).resolves.toBe('interrupted')
    expect(written).toEqual(['\u001b'])
  })

  it('#6b keeps agy seconds-countdown timer from hiding dialogs or autocomplete menus', () => {
    const agy = PUBLIC_CLI_CAPABILITIES.agy ?? null
    const withTimer = (countdown: string) =>
      [
        'Completed.',
        RULE,
        '> /mod',
        RULE,
        '  /model  Switch model',
        `  Waiting for 1h timer · ${countdown}`,
      ].join('\n')
    expect(analyzeRenderedScreen(withTimer('45s left'), agy)).toEqual(
      analyzeRenderedScreen(withTimer('59m left'), agy)
    )
    expect(analyzeRenderedScreen(withTimer('45s left'), agy).ready).toBe(false)

    const dialogWithTimer = [PERMISSION, '  Waiting for 1h timer · 45s left'].join('\n')
    expect(analyzeRenderedScreen(dialogWithTimer, agy).prompt?.kind).toBe('permission')

    const bareTimer = ['Completed.', RULE, '> ', RULE, '  Waiting for timer · 5s left'].join('\n')
    expect(analyzeRenderedScreen(bareTimer, agy).busy).toBe(false)
  })

  it('keeps Gemini, Qwen, and agy busy when a live esc-to-cancel spinner scrolls above the 12-line window', () => {
    const flood = Array.from({ length: 14 }, (_, i) => `  tool output line ${i + 1}`)
    const box = (inner: string) => [`╭${RULE}╮`, `│ ${inner.padEnd(58)} │`, `╰${RULE}╯`]
    const cases: Array<[keyof typeof PUBLIC_CLI_CAPABILITIES, string[]]> = [
      ['gemini', ['  ⠋ Thinking… (esc to cancel, 12s)', ...flood, ...box('>')]],
      [
        'qwen',
        [
          '  ⠋ Thinking... (12s · esc to cancel)',
          ...flood,
          ...box('>'),
          'Enter to steer · Ctrl+Q to queue',
        ],
      ],
      [
        'agy',
        ['  ⠋ Working… (esc to cancel, 4s)', ...flood, RULE, '> ', RULE, '  ? for shortcuts'],
      ],
    ]
    for (const [brand, lines] of cases) {
      expect(
        analyzeRenderedScreen(lines.join('\n'), PUBLIC_CLI_CAPABILITIES[brand]),
        brand
      ).toEqual({
        prompt: null,
        busy: true,
        ready: false,
      })
    }
    const idleGemini = [
      '  ⠋ leftover child spinner (esc to cancel, 3s)',
      ...flood,
      '✦ All finished.',
      ...box('>'),
    ].join('\n')
    expect(analyzeRenderedScreen(idleGemini, PUBLIC_CLI_CAPABILITIES.gemini)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
  })

  it('holds a normal send through a brief Kimi spinner blink mid-turn instead of queueing into Kimi', async () => {
    const { nodeId, liveNode, input, written, render } = await createInputHarness(
      PUBLIC_CLI_CAPABILITIES.kimi ?? null
    )
    liveNode.lastSubmitAt = Date.now() - 3000
    render(KIMI_BLINK)
    liveNode.status = 'running'
    await vi.advanceTimersByTimeAsync(40)
    written.length = 0

    const pending = input.submitPrompt(nodeId, 'NORMAL_NOTE')
    // Spinner returns 150ms into the blink: the turn is still running, so nothing may be pasted.
    await vi.advanceTimersByTimeAsync(150)
    render(KIMI_BUSY)
    await vi.advanceTimersByTimeAsync(1000)
    expect(written).toEqual([])

    // Once the turn truly finishes, the waiting normal send delivers promptly.
    render(KIMI_BLINK)
    liveNode.status = 'idle'
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toBe('delivered')
    expect(written.some((w) => w.includes('NORMAL_NOTE'))).toBe(true)
  })
})
