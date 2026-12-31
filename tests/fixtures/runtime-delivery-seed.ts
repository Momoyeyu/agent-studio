import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { vi } from 'vitest'
import { ChatTimelineService } from '../../src/kernel/chat-timeline.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  closeSegment,
  ensureNodeSessionSegment,
  insertSegment,
  latestSegment,
} from '../../src/kernel/db-session-segments.ts'
import { HeadlessScreenManager } from '../../src/kernel/headless-screen.ts'
import { NodeInputWriter } from '../../src/kernel/input-writer.ts'
import { PtyLifecycle } from '../../src/kernel/pty-lifecycle.ts'
import { createLiveNode } from '../../src/kernel/pty-live-node.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyReadinessMonitor } from '../../src/kernel/pty-readiness.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type {
  AgentNode,
  ChatSessionSegmentKind,
  MessageDelivery,
  StudioEvent,
} from '../../src/shared/types.ts'

export const SESSION_1 = '11111111-1111-4111-8111-111111111111'
export const SESSION_2 = '22222222-2222-4222-8222-222222222222'
const RULE = '─'.repeat(40)
export const CLAUDE_READY = `${RULE}\r\n❯ \r\n${RULE}\r\n  ⏵⏵ accept edits on · ? for shortcuts`
export const CLAUDE_BUSY = `✶ Thinking… (2s)\r\n${RULE}\r\n❯ \r\n${RULE}\r\n  ⏵⏵ accept edits on · esc to interrupt`
const CLEAR_SCREEN = '\x1b[2J\x1b[3J\x1b[H'

const dirs: string[] = []
const dbs: StudioDb[] = []
const timelines: ChatTimelineService[] = []

export const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

export const cleanupDeliveryHarness = () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const tl of timelines.splice(0)) tl.dispose()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export const writeLines = (file: string, lines: string[], append = false) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, lines.join(''), { flag: append ? 'a' : 'w' })
}
export const claudeTurn = (uuid: string, text: string, at: number) =>
  `${JSON.stringify({ type: 'user', uuid, timestamp: new Date(at).toISOString(), message: { role: 'user', content: text } })}\n`
export const claudeReply = (uuid: string, text: string, at: number) =>
  `${JSON.stringify({ type: 'assistant', uuid, timestamp: new Date(at).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`
export const kimiTurn = (turnId: string, text: string, at: number) =>
  `${JSON.stringify({ type: 'turn.prompt', time: at, turnId, input: [{ type: 'text', text }] })}\n`
export const codexTurn = (text: string, at: number) =>
  `${JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })}\n`

export type Brand = 'claude' | 'codex' | 'kimi' | 'fake'

export const seedNode = (opts: { brand?: Brand; sessionId?: string; presetId?: string } = {}) => {
  const brand = opts.brand ?? 'claude'
  const sessionId = opts.sessionId ?? SESSION_1
  const presetId = opts.presetId ?? `test-${brand}`
  const cwd = makeTempDir('studio-rt-cwd-')
  const home = makeTempDir('studio-rt-home-')
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const envKey =
    brand === 'codex' ? 'CODEX_HOME' : brand === 'kimi' ? 'KIMI_CODE_HOME' : 'CLAUDE_CONFIG_DIR'
  db.upsertPreset({
    id: presetId,
    base_preset_id: brand === 'fake' ? 'claude' : brand,
    display_name: presetId,
    command: 'echo',
    env: { [envKey]: home },
  })
  const project = db.createProject({ name: 'rt', root_dir: cwd })
  const root: AgentNode = {
    id: 'n-rt',
    task_id: 't-rt',
    parent_id: null,
    name: 'rt-node',
    role: 'worker',
    emoji: null,
    preset_id: presetId,
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'idle',
    session_id: brand === 'fake' ? null : sessionId,
    last_active_at: 1000,
    exit_code: null,
    sort_order: 0,
    unread_count: 0,
    created_at: 1000,
    updated_at: 1000,
  }
  db.insertTaskWithRoot(
    {
      id: root.task_id,
      project_id: project.id,
      name: 'rt',
      root_node_id: root.id,
      created_at: 1000,
      updated_at: 1000,
    },
    root,
    'token'
  )
  ensureNodeSessionSegment(db.db, root, 1000)
  const kimiWire = (id: string) =>
    join(home, 'sessions', 'wd_synthetic', `session_${id}`, 'agents', 'main', 'wire.jsonl')
  const transcriptFor = (id = sessionId) => {
    if (brand === 'codex')
      return join(home, 'sessions', '2026', '01', '01', `rollout-2026-01-01T00-00-00-${id}.jsonl`)
    if (brand === 'kimi') return kimiWire(id)
    return join(home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`)
  }
  const insertPrompt = (
    body: string,
    delivery: MessageDelivery,
    at: number,
    extra?: { resentAt?: number; dismissedAt?: number; reason?: string | null }
  ) => {
    const msg = db.insertMessage({
      task_id: root.task_id,
      from_node_id: null,
      to_node_id: root.id,
      kind: 'user',
      body,
    })
    db.setMessageDelivery(msg.id, delivery, extra?.reason ?? null)
    db.db
      .prepare('UPDATE messages SET created_at = ?, resent_at = ?, dismissed_at = ? WHERE id = ?')
      .run(at, extra?.resentAt ?? null, extra?.dismissedAt ?? null, msg.id)
    return msg.id
  }
  const rowOf = (id: string) =>
    db.db
      .prepare('SELECT delivery, delivery_reason, delivered_at FROM messages WHERE id = ?')
      .get(id) as {
      delivery: string
      delivery_reason: string | null
      delivered_at: number | null
    }
  const rotate = (input: {
    kind: ChatSessionSegmentKind
    sessionId: string
    at: number
    presetId: string
  }) => {
    const previous = latestSegment(db.db, root.id)
    if (previous) closeSegment(db.db, previous, input.at)
    db.updateNode(root.id, { preset_id: input.presetId, session_id: input.sessionId })
    const next = insertSegment(
      db.db,
      { ...root, preset_id: input.presetId },
      {
        kind: input.kind,
        sessionId: input.sessionId,
        fromPresetId: root.preset_id,
        startedAt: input.at,
      }
    )
    return { previous, next }
  }
  return { db, root, home, cwd, kimiWire, transcriptFor, insertPrompt, rowOf, rotate }
}

export type SeedNode = ReturnType<typeof seedNode>

const createFakeProc = () => ({
  pid: -1,
  cols: 100,
  rows: 30,
  process: 'fake-cli',
  handleFlowControl: false,
  onData: () => ({ dispose: () => {} }),
  onExit: () => ({ dispose: () => {} }),
  resize: () => {},
  clear: () => {},
  write: () => {},
  kill: () => {},
  pause: () => {},
  resume: () => {},
})

const noop = () => {}

export const attachRuntime = (s: SeedNode, usePtyManager = false) => {
  const dir = makeTempDir('studio-rt-logs-')
  const events = {
    onTerminal: noop,
    onNodesChanged: noop,
    onUserMessageChange: vi.fn(),
  }
  let output = ''
  const writes: string[] = []
  const proc = {
    ...createFakeProc(),
    write: (data: string) => {
      writes.push(data)
      output += data
    },
  } as unknown as IPty
  const pty = new PtyManager(s.db, events, () => ({}))
  const live = new Map<string, ReturnType<typeof createLiveNode>>()
  const screen = usePtyManager
    ? pty.screen
    : new HeadlessScreenManager(
        live,
        () => output,
        (t) => t
      )
  const liveNode = createLiveNode(screen, {
    node: { ...s.root, status: 'running' },
    incarnation: 1,
    capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
    freshSessionId: null,
    proc,
    initialSize: { cols: 100, rows: 30 },
    initialOffset: 0,
    logPath: join(dir, 'node.log'),
    startedAt: Date.now(),
    abortCapture: new AbortController(),
    sessionCapture: null,
    initialSessionId: s.root.session_id,
  })
  liveNode.status = 'running'
  s.db.updateNode(s.root.id, { status: 'running' })
  liveNode.writer = new NodeInputWriter(
    {
      isAlive: () => !liveNode.disposed,
      write: (d) => proc.write(d),
      getOutputLength: () => output.length,
      getOutputSince: (o) => output.slice(o),
      getTail: () => output,
      isBracketedPasteEnabled: () => true,
    },
    liveNode.capabilities
  )
  live.set(s.root.id, liveNode)
  if (usePtyManager) pty.liveNodes.set(s.root.id, liveNode)
  const lifecycle = usePtyManager ? pty.lifecycle : new PtyLifecycle()
  const readiness = usePtyManager
    ? pty.readiness
    : new PtyReadinessMonitor(s.db, live, screen, events, lifecycle)
  const render = async (text: string, mode: 'active' | 'quiet') => {
    liveNode.totalCharOffset += text.length
    liveNode.headless.write(`${CLEAR_SCREEN}${text}`)
    screen.flushWrite(liveNode)
    readiness.evaluateScreenStatus(s.root.id, liveNode, mode)
    await new Promise<void>((resolve) => liveNode.headless.write('', () => resolve()))
  }
  const service = new StudioService(s.db, pty, {
    projects: noop,
    tasks: noop,
    nodes: noop,
    presets: noop,
  })
  return { pty, liveNode, readiness, events, writes, render, service }
}

export const messagesEvents = (sink: StudioEvent[]) =>
  sink.filter((e): e is Extract<StudioEvent, { type: 'messages' }> => e.type === 'messages')

export const subscribeTimeline = (service: StudioService) => {
  const events: StudioEvent[] = []
  const timeline = new ChatTimelineService(service, (e) => events.push(e))
  timelines.push(timeline)
  return { timeline, events }
}

export const fakePollTimers = () =>
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
