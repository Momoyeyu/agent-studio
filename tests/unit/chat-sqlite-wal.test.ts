import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parserForSegment } from '../../src/kernel/chat-parsers.ts'
import { resolveDocumentReader, TranscriptTailer } from '../../src/kernel/chat-tailer.ts'
import { ChatTimelineService } from '../../src/kernel/chat-timeline.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { HeadlessScreenManager } from '../../src/kernel/headless-screen.ts'
import { createLiveNode } from '../../src/kernel/pty-live-node.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode, StudioEvent } from '../../src/shared/types.ts'

const OC_SID = 'ses_synthetic_wal_0001'
const CLAUDE_SID = '11111111-2222-4333-8444-555555555555'
const TS = '2026-12-17T08:00:00.000Z'

const sandboxes: string[] = []
const openDbs: StudioDb[] = []
const writerDbs: DatabaseSync[] = []
const timelines: ChatTimelineService[] = []

const cleanSandbox = (dir: string): void => {
  const real = realpathSync(dir)
  if (!real.startsWith(join(realpathSync(tmpdir()), 'as-v079-')))
    throw new Error(`Unsafe rm: ${real}`)
  rmSync(real, { recursive: true, force: true })
}

afterEach(() => {
  vi.useRealTimers()
  for (const timeline of timelines.splice(0)) timeline.dispose()
  for (const db of writerDbs.splice(0)) db.close()
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of sandboxes.splice(0)) cleanSandbox(dir)
})

const newSandbox = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `as-v079-${label}-`))
  sandboxes.push(dir)
  return dir
}

const createWalOpenCodeDb = (dbPath: string, sessionId: string): DatabaseSync => {
  mkdirSync(dirname(dbPath), { recursive: true })
  const writer = new DatabaseSync(dbPath)
  writerDbs.push(writer)
  writer.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `)
  writer.prepare('INSERT INTO session VALUES (?, ?, NULL, 1, 1)').run(sessionId, dirname(dbPath))
  addOpenCodeUser(writer, sessionId, 'm-1', 'WAL first message', 10)
  return writer
}

const addOpenCodeUser = (
  writer: DatabaseSync,
  sessionId: string,
  msgId: string,
  text: string,
  t: number
): void => {
  writer
    .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
    .run(msgId, sessionId, t, t, JSON.stringify({ role: 'user', time: { created: t } }))
  writer
    .prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
    .run(`${msgId}-p`, msgId, sessionId, t, t, JSON.stringify({ type: 'text', text }))
}

interface HarnessOptions {
  presetId: string
  basePresetId?: string
  env?: Record<string, string>
  sessionId?: string
  totalChars?: number
  live?: boolean
}

const createHarness = async (rootDir: string, opts: HarnessOptions) => {
  const sandboxHome = join(rootDir, 'home')
  mkdirSync(sandboxHome, { recursive: true })
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  if (!opts.basePresetId) {
    db.upsertPreset({
      id: opts.presetId,
      display_name: opts.presetId,
      command: 'echo',
      env: { HOME: sandboxHome, ...opts.env },
    })
  }
  const aliasId = `alias-${opts.presetId}`
  db.upsertPreset({
    id: aliasId,
    ...(opts.basePresetId ? { base_preset_id: opts.basePresetId } : {}),
    display_name: aliasId,
    command: 'echo',
    env: { HOME: sandboxHome, ...opts.env },
  })
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  vi.spyOn(pty, 'getSnapshotWithOffset').mockReturnValue({
    data: '',
    total_chars: opts.totalChars ?? 0,
  })
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'wal', root_dir: rootDir })
  const { root } = await service.createTask({
    project_id: project.id,
    name: 'wal',
    preset_id: aliasId,
  })
  const bindSession = (sessionId: string): AgentNode => {
    db.db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?').run(sessionId, root.id)
    return service.requireNode(root.id)
  }
  const node = opts.sessionId ? bindSession(opts.sessionId) : root
  let liveNode: ReturnType<typeof createLiveNode> | null = null
  let screen: HeadlessScreenManager | null = null
  if (opts.live) {
    let output = ''
    const proc = { write: (d: string) => (output += d) } as unknown as IPty
    screen = new HeadlessScreenManager(
      pty.liveNodes,
      () => output,
      (t) => t
    )
    liveNode = createLiveNode(screen, {
      node: { ...node, status: 'running' },
      incarnation: 1,
      capabilities: null,
      freshSessionId: null,
      proc,
      initialSize: { cols: 100, rows: 30 },
      initialOffset: 0,
      logPath: join(rootDir, `${node.id}.log`),
      startedAt: Date.now(),
      abortCapture: new AbortController(),
      sessionCapture: null,
      initialSessionId: null,
    })
    pty.liveNodes.set(node.id, liveNode)
  }
  const events: StudioEvent[] = []
  const timeline = new ChatTimelineService(service, (e) => events.push(e))
  timelines.push(timeline)
  const render = async (text: string) => {
    if (!liveNode || !screen) return
    liveNode.headless.write(text)
    screen.flushWrite(liveNode)
    await vi.advanceTimersByTimeAsync(0)
  }
  return { db, pty, service, node, bindSession, timeline, events, render }
}

describe('SQLite WAL incremental tailing and directory watching', () => {
  it('reads WAL-only commits when main .db mtime is unchanged, dedupes, and resets on inode swap', () => {
    const rootDir = newSandbox('wal-tailer')
    const dbPath = join(rootDir, 'opencode', 'opencode.db')
    const writer = createWalOpenCodeDb(dbPath, OC_SID)
    const parser = parserForSegment('opencode', 'opencode')
    const st = statSync(dbPath)
    const file = { path: dbPath, realPath: realpathSync(dbPath), stat: st }
    const readDoc = resolveDocumentReader(file, parser, 'opencode', OC_SID)
    const docSpy = vi.fn(() => readDoc?.() ?? [])
    const tailer = new TranscriptTailer(file, parser, 0, docSpy)

    expect(tailer.readIncrement().items.map((i) => i.text)).toEqual(['WAL first message'])
    expect(tailer.readIncrement().items).toEqual([])
    writeFileSync(join(rootDir, 'opencode', 'unrelated.txt'), 'noise')
    expect(tailer.readIncrement().items).toEqual([])
    expect(docSpy).toHaveBeenCalledTimes(1)

    const mainMtime = statSync(dbPath).mtimeMs
    addOpenCodeUser(writer, OC_SID, 'm-2', 'WAL second message', 20)
    expect(statSync(dbPath).mtimeMs).toBe(mainMtime)
    expect(existsSync(`${dbPath}-wal`)).toBe(true)
    expect(tailer.readIncrement().items.map((i) => i.text)).toEqual(['WAL second message'])
    expect(tailer.readIncrement().items).toEqual([])
    expect(docSpy).toHaveBeenCalledTimes(2)
    tailer.close()

    writer.close()
    writerDbs.splice(writerDbs.indexOf(writer), 1)
    const swapPath = join(rootDir, 'opencode', 'swap.db')
    const swapWriter = createWalOpenCodeDb(swapPath, OC_SID)
    swapWriter.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    swapWriter.close()
    writerDbs.splice(writerDbs.indexOf(swapWriter), 1)
    renameSync(swapPath, dbPath)
    const swapped = tailer.readIncrement()
    expect(swapped.reset).toBe('compact')
    expect(swapped.items.map((i) => i.text)).toEqual(['WAL first message'])
    tailer.close()
  })

  it('watches parent directory for -wal updates after debounce, ignores unrelated siblings, and cleans up', async () => {
    const rootDir = newSandbox('wal-watch')
    const dbPath = join(rootDir, 'opencode', 'opencode.db')
    const writer = createWalOpenCodeDb(dbPath, OC_SID)
    const { pty, node, timeline, events } = await createHarness(rootDir, {
      presetId: 'opencode',
      basePresetId: 'opencode',
      env: { OPENCODE_DB: dbPath },
      sessionId: OC_SID,
      live: true,
    })
    const screenSpy = vi.spyOn(pty, 'getRenderedScreen')

    const sub = await timeline.subscribe(node.id)
    expect(sub.capability).toBe('jsonl')
    expect(sub.fallback_screen).toBeUndefined()
    expect(screenSpy).not.toHaveBeenCalled()
    events.length = 0

    const deltaTexts = () =>
      events
        .filter((e) => e.type === 'chat_delta')
        .flatMap((e) => (e.type === 'chat_delta' ? e.items : []))
        .map((i) => i.text)

    writeFileSync(join(dirname(dbPath), 'unrelated.txt'), 'noise')
    await new Promise((r) => setTimeout(r, 280))
    expect(events.filter((e) => e.type === 'chat_delta')).toHaveLength(0)

    addOpenCodeUser(writer, OC_SID, 'm-2', 'WAL live update', 20)
    await vi.waitFor(() => expect(deltaTexts()).toEqual(['WAL live update']), {
      timeout: 2500,
      interval: 20,
    })

    addOpenCodeUser(writer, OC_SID, 'm-3', 'WAL follow-up', 30)
    await vi.waitFor(() => expect(deltaTexts()).toEqual(['WAL live update', 'WAL follow-up']), {
      timeout: 2500,
      interval: 20,
    })
    expect(screenSpy).not.toHaveBeenCalled()

    await timeline.unsubscribe(node.id)
    events.length = 0
    addOpenCodeUser(writer, OC_SID, 'm-4', 'after unsubscribe', 40)
    await new Promise((r) => setTimeout(r, 600))
    expect(events).toHaveLength(0)
  })
})

describe('fallback_screen capability gating', () => {
  it('streams screen in waiting phase, stops getRenderedScreen once jsonl attaches, and skips unsupported', async () => {
    vi.useFakeTimers()
    const rootDir = newSandbox('wal-gating')
    const claudeConfig = join(rootDir, 'claude-config')
    const { pty, node, bindSession, timeline, events, render } = await createHarness(rootDir, {
      presetId: 'claude',
      basePresetId: 'claude',
      env: { CLAUDE_CONFIG_DIR: claudeConfig },
      live: true,
    })
    await render('Claude prompt ready')
    const spy = vi.spyOn(pty, 'getRenderedScreen')

    const waiting = await timeline.subscribe(node.id)
    expect(waiting.capability).toBe('waiting')
    expect(waiting.page.items).toHaveLength(0)
    expect(waiting.fallback_screen).toBe('Claude prompt ready')
    expect(spy).toHaveBeenCalled()

    await render('\x1b[2J\x1b[HThinking…')
    await vi.advanceTimersByTimeAsync(600)
    const waitingDelta = events.find((e) => e.type === 'chat_delta')
    expect(waitingDelta).toMatchObject({ type: 'chat_delta', fallback_screen: 'Thinking…' })

    const bound = bindSession(CLAUDE_SID)
    const slug = bound.cwd.replace(/[^a-zA-Z0-9]/g, '-')
    const transcript = join(claudeConfig, 'projects', slug, `${CLAUDE_SID}.jsonl`)
    mkdirSync(dirname(transcript), { recursive: true })
    const line = (uuid: string, text: string) =>
      `${JSON.stringify({ type: 'user', uuid, timestamp: TS, message: { role: 'user', content: text } })}\n`
    writeFileSync(transcript, line('u-1', 'first structured turn'))
    await vi.advanceTimersByTimeAsync(600)

    const jsonlDelta = events.filter((e) => e.type === 'chat_delta').at(-1)
    expect(jsonlDelta?.type === 'chat_delta' ? jsonlDelta.items.map((i) => i.text) : []).toEqual([
      'first structured turn',
    ])
    expect(jsonlDelta?.type === 'chat_delta' ? jsonlDelta.fallback_screen : 'x').toBeUndefined()

    spy.mockClear()
    events.length = 0
    await render('\x1b[2J\x1b[HScreen changed while jsonl active')
    writeFileSync(
      transcript,
      `${line('u-1', 'first structured turn')}${line('u-2', 'second turn')}`
    )
    await vi.advanceTimersByTimeAsync(2000)
    expect(spy).not.toHaveBeenCalled()
    const resub = await timeline.subscribe(node.id)
    expect(resub.capability).toBe('jsonl')
    expect(resub.fallback_screen).toBeUndefined()
    expect(spy).not.toHaveBeenCalled()

    const unsupportedDir = newSandbox('wal-unsupported')
    const un = await createHarness(unsupportedDir, {
      presetId: 'zero-output-cli',
      totalChars: 0,
      live: true,
    })
    await un.render('buffered before threshold')
    const unSpy = vi.spyOn(un.pty, 'getRenderedScreen')
    const unSub = await un.timeline.subscribe(un.node.id)
    expect(unSub.capability).toBe('unsupported')
    expect(unSub.fallback_screen).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1500)
    expect(unSpy).not.toHaveBeenCalled()

    vi.mocked(un.pty.getSnapshotWithOffset).mockReturnValue({ data: '', total_chars: 5 })
    await vi.advanceTimersByTimeAsync(600)
    const upgraded = un.events.find((e) => e.type === 'chat_delta')
    expect(upgraded).toMatchObject({
      type: 'chat_delta',
      fallback_screen: 'buffered before threshold',
    })
  })
})
