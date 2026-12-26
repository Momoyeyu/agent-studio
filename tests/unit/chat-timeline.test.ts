import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as chatSource from '../../src/kernel/chat-source.ts'
import { ChatTimelineService } from '../../src/kernel/chat-timeline.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { recordHandoffSegment } from '../../src/kernel/db-handoff-segments.ts'
import { ensureNodeSessionSegment } from '../../src/kernel/db-session-segments.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { mergeChatItems } from '../../src/renderer/src/chat-merge.ts'
import {
  type LocalChatEcho,
  reconcileChatEchoes,
} from '../../src/renderer/src/components/chat/chat-echo.ts'
import type { AgentNode, StudioEvent } from '../../src/shared/types.ts'

const SESSION_A = '11111111-2222-4333-8444-555555555555'
const SESSION_B = '22222222-3333-4444-8555-666666666666'
const TS = '2026-12-14T10:00:00.000Z'

const openDbs: StudioDb[] = []
const tempDirs: string[] = []
const services: ChatTimelineService[] = []

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  for (const timeline of services.splice(0)) timeline.dispose()
  vi.useRealTimers()
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const claudeUser = (uuid: string, text: string) =>
  `${JSON.stringify({ type: 'user', uuid, timestamp: TS, message: { role: 'user', content: text } })}\n`

const codexMeta = (cwd: string, session = SESSION_A) =>
  `${JSON.stringify({ type: 'session_meta', payload: { id: session, cwd } })}\n`
const codexUser = (id: string, text: string) =>
  `${JSON.stringify({
    type: 'response_item',
    timestamp: TS,
    payload: { type: 'message', id, role: 'user', content: [{ type: 'input_text', text }] },
  })}\n`
const codexRollout = (home: string, second: string, session = SESSION_A) =>
  join(home, 'sessions', `rollout-2026-12-14T10-00-${second}-${session}.jsonl`)

const createHarness = async (brand: 'claude' | 'kimi' | 'codex' = 'claude') => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-timeline-'))
  tempDirs.push(rootDir)
  const sandboxHome = join(rootDir, 'sandbox-home')
  const claudeConfig = join(rootDir, 'sandbox-claude')
  const kimiHome = join(rootDir, 'sandbox-kimi')
  const codexHome = join(rootDir, 'sandbox-codex')
  mkdirSync(sandboxHome, { recursive: true })
  mkdirSync(claudeConfig, { recursive: true })
  mkdirSync(kimiHome, { recursive: true })
  mkdirSync(codexHome, { recursive: true })

  const db = new StudioDb(':memory:')
  openDbs.push(db)
  const envByBrand = {
    kimi: { KIMI_CODE_HOME: kimiHome },
    claude: { CLAUDE_CONFIG_DIR: claudeConfig },
    codex: { CODEX_HOME: codexHome },
  }
  const env = { HOME: sandboxHome, ...envByBrand[brand] }
  const presetId = `test-${brand}`
  db.upsertPreset({
    id: presetId,
    base_preset_id: brand,
    display_name: `Test ${brand}`,
    command: 'echo',
    env,
  })
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'timeline', root_dir: rootDir })
  const { root } = await service.createTask({
    project_id: project.id,
    name: 'timeline',
    preset_id: presetId,
  })
  const events: StudioEvent[] = []
  const timeline = new ChatTimelineService(service, (event) => events.push(structuredClone(event)))
  services.push(timeline)

  const transcriptPath = (sessionId: string, node: AgentNode = root) => {
    if (brand === 'kimi') {
      return join(
        kimiHome,
        'sessions',
        'wd_synthetic',
        `session_${sessionId}`,
        'agents',
        'main',
        'wire.jsonl'
      )
    }
    const slug = node.cwd.replace(/[^a-zA-Z0-9]/g, '-')
    return join(claudeConfig, 'projects', slug, `${sessionId}.jsonl`)
  }
  const bindSession = (sessionId: string) => {
    const node = service.requireNode(root.id)
    db.db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?').run(sessionId, root.id)
    ensureNodeSessionSegment(db.db, { ...node, session_id: sessionId })
    return service.requireNode(root.id)
  }
  return { db, root, timeline, events, transcriptPath, bindSession, claudeConfig, codexHome, pty }
}

const tick = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
}

describe('ChatTimelineService', () => {
  it('switches twice to the verified live Codex rollout without changing the segment', async () => {
    const locate = vi.spyOn(chatSource, 'locateSegmentTranscript')
    const { root, timeline, events, bindSession, codexHome, pty } = await createHarness('codex')
    const node = bindSession(SESSION_A)
    const rollout = (second: string, session = SESSION_A) =>
      codexRollout(codexHome, second, session)
    const meta = (session = SESSION_A) => codexMeta(node.cwd, session)
    const user = codexUser
    const source = rollout('00')
    mkdirSync(dirname(source), { recursive: true })
    const seed = Array.from({ length: 110 }, (_, i) =>
      user(`u-${i}`, `old-${i} ${'x'.repeat(22000)}`)
    )
    writeFileSync(source, meta() + seed.join(''))
    let boundFile = source
    pty.liveNodes.set(root.id, {
      sessionCapture: {
        get boundFile() {
          return boundFile
        },
      },
    } as unknown as LiveNode)
    const subscribed = await timeline.subscribe(root.id)
    expect(subscribed.page.items).toHaveLength(50)
    const segment = subscribed.segments[0]?.id
    const initialLocates = locate.mock.calls.length
    await tick(3000)
    expect(locate).toHaveBeenCalledTimes(initialLocates)
    events.length = 0

    // A wrong-thread hint must not replace the currently verified transcript.
    const foreign = rollout('01', SESSION_B)
    writeFileSync(foreign, meta(SESSION_B) + user('foreign', 'foreign'))
    boundFile = foreign
    await tick(750)
    expect(events).toEqual([])
    if (process.platform !== 'win32') {
      const outside = join(dirname(codexHome), 'foreign-rollout.jsonl')
      writeFileSync(outside, meta() + user('escape', 'outside root'))
      const escaped = rollout('01')
      symlinkSync(outside, escaped)
      boundFile = escaped
      await tick(750)
      expect(events).toEqual([])
    }

    const second = rollout('02')
    writeFileSync(second, meta() + seed.at(-1) + user('new-1', 'new-1'))
    const oldBatch = Array.from({ length: 12 }, (_, index) =>
      user(`last-old-${index}`, `last-old-${index} ${'z'.repeat(200000)}`)
    )
    appendFileSync(source, oldBatch.join(''))
    const future = new Date(Date.now() + 60_000)
    utimesSync(source, future, future)
    boundFile = second
    await tick(750)

    appendFileSync(source, user('stale', 'stale old rollout'))
    appendFileSync(second, user('new-2', 'new-2'))
    await tick(750)
    const third = rollout('03')
    writeFileSync(
      third,
      meta() + user('new-1', 'new-1') + user('new-2', 'new-2') + user('new-3', 'new-3')
    )
    boundFile = third
    await tick(750)
    appendFileSync(third, user('new-4', 'new-4'))
    await tick(750)
    const settledLocates = locate.mock.calls.length
    await tick(3000)
    expect(locate).toHaveBeenCalledTimes(settledLocates)

    const page = await timeline.history(root.id, undefined, 200)
    const older = await timeline.history(root.id, page.oldest_seq ?? undefined, 200)
    const all = [...older.items, ...page.items]
    expect(all).toHaveLength(126)
    expect(new Set(all.map((item) => item.id)).size).toBe(126)
    expect(all.every((item) => item.segment_id === segment)).toBe(true)
    expect(all.map((item) => item.text.split(' ')[0])).toEqual([
      ...Array.from({ length: 110 }, (_, i) => `old-${i}`),
      ...Array.from({ length: 12 }, (_, i) => `last-old-${i}`),
      'new-1',
      'new-2',
      'new-3',
      'new-4',
    ])
  })

  it.each([1, 90])('rebuilds Codex rollout history on resubscribe (%s)', async (count) => {
    const { root, timeline, bindSession, codexHome, pty } = await createHarness('codex')
    const node = bindSession(SESSION_A)
    const previous = codexRollout(codexHome, '00')
    const latest = codexRollout(codexHome, '01')
    mkdirSync(dirname(previous), { recursive: true })
    const old = Array.from({ length: count }, (_, i) => codexUser(`old-${i}`, `old-${i}`))
    const recent = Array.from({ length: count }, (_, i) => codexUser(`new-${i}`, `new-${i}`))
    const overlap = codexUser('overlap', 'overlap')
    writeFileSync(previous, codexMeta(node.cwd) + old.join('') + overlap)
    let boundFile = previous
    pty.liveNodes.set(root.id, {
      sessionCapture: {
        get boundFile() {
          return boundFile
        },
      },
    } as unknown as LiveNode)
    await timeline.subscribe(root.id)
    writeFileSync(latest, codexMeta(node.cwd) + overlap + recent.join(''))
    utimesSync(latest, new Date(Date.now() + 1000), new Date(Date.now() + 1000))
    boundFile = latest
    await tick(750)
    await timeline.unsubscribe(root.id)
    if (count > 1) {
      const future = new Date(Date.now() + 2000)
      utimesSync(previous, future, future)
    }

    const subscribed = await timeline.subscribe(root.id)
    let page = subscribed.page
    const all = [...page.items]
    while (page.has_more) {
      expect(page.oldest_seq).not.toBeNull()
      page = await timeline.history(root.id, page.oldest_seq ?? undefined, 50)
      expect(page.items.length).toBeGreaterThan(0)
      all.unshift(...page.items)
    }
    expect(all.map((item) => item.text)).toEqual([
      ...Array.from({ length: count }, (_, i) => `old-${i}`),
      'overlap',
      ...Array.from({ length: count }, (_, i) => `new-${i}`),
    ])
    expect(new Set(all.map((item) => item.id)).size).toBe(2 * count + 1)
    appendFileSync(previous, codexUser('old-ignored', 'old-ignored'))
    appendFileSync(latest, codexUser('new-live', 'new-live'))
    await tick(750)
    const tail = await timeline.history(root.id, undefined, 1)
    expect(tail.items.map((item) => item.text)).toEqual(['new-live'])
  })

  it('reports waiting before a transcript exists, then pages history backwards', async () => {
    const { root, timeline, transcriptPath, bindSession } = await createHarness()
    const waiting = await timeline.subscribe(root.id)
    expect(waiting.capability).toBe('waiting')

    const node = bindSession(SESSION_A)
    const lines = Array.from({ length: 120 }, (_, i) => claudeUser(`u-${i}`, `msg-${i}`)).join('')
    const file = transcriptPath(SESSION_A, node)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, lines)

    const sub = await timeline.subscribe(root.id)
    expect(sub.capability).toBe('jsonl')
    expect(sub.page.items).toHaveLength(50)
    expect(sub.page.items[0]?.text).toBe('msg-70')
    expect(sub.page.items[49]?.text).toBe('msg-119')
    expect(sub.page.has_more).toBe(true)

    const page2 = await timeline.history(root.id, sub.page.oldest_seq ?? undefined, 50)
    expect(page2.items).toHaveLength(50)
    expect(page2.items[0]?.text).toBe('msg-20')
    expect(page2.has_more).toBe(true)
    expect((page2.oldest_seq ?? 0) < (sub.page.oldest_seq ?? 0)).toBe(true)
    expect((page2.oldest_seq ?? 0) > 0).toBe(true)

    const page3 = await timeline.history(root.id, page2.oldest_seq ?? undefined, 50)
    expect(page3.items).toHaveLength(20)
    expect(page3.items[0]?.text).toBe('msg-0')
    expect(page3.has_more).toBe(false)
  })

  it('buffers partial lines, batches deltas, and pairs tool results onto the same item id', async () => {
    const { root, timeline, events, transcriptPath, bindSession } = await createHarness()
    const node = bindSession(SESSION_A)
    const file = transcriptPath(SESSION_A, node)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, claudeUser('u-0', 'start'))
    await timeline.subscribe(root.id)
    events.length = 0

    const toolLine = `${JSON.stringify({
      type: 'assistant',
      uuid: 'a-1',
      timestamp: TS,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_x', name: 'Bash', input: { command: 'ls -la' } }],
      },
    })}\n`
    appendFileSync(file, toolLine.slice(0, 40))
    await tick(1200)
    expect(events.filter((e) => e.type === 'chat_delta')).toEqual([])

    const resultLine = `${JSON.stringify({
      type: 'user',
      uuid: 'u-1',
      timestamp: TS,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'file1\nfile2' }],
      },
    })}\n`
    appendFileSync(file, `${toolLine.slice(40)}${resultLine}`)
    await tick(750)

    const deltas = events.filter((e) => e.type === 'chat_delta')
    expect(deltas).toHaveLength(1)
    const items = deltas[0]?.type === 'chat_delta' ? deltas[0].items : []
    expect(items).toHaveLength(1)
    expect(items[0]?.id).toBe(`${items[0]?.segment_id}:toolu_x`)
    expect(items[0]?.tool).toMatchObject({
      name: 'Bash',
      status: 'done',
      output_tail: 'file1\nfile2',
    })
    expect(items[0]?.group_id).toBeTruthy()
  })

  it('keeps prior history and emits chat_reset on atomic compact replacement and truncation', async () => {
    const { root, timeline, events, transcriptPath, bindSession } = await createHarness()
    const node = bindSession(SESSION_A)
    const file = transcriptPath(SESSION_A, node)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, claudeUser('u-old', 'before compact'))
    await timeline.subscribe(root.id)
    events.length = 0

    // TranscriptTailer opens and closes per read, so no descriptor is held on the destination:
    // renameSync (MoveFileExW on Windows) can atomically replace it while subscribed.
    const compactedPath = `${file}.tmp`
    writeFileSync(compactedPath, claudeUser('u-new', 'after compact'))
    renameSync(compactedPath, file)
    await tick(1200)

    const reset = events.find((e) => e.type === 'chat_reset')
    expect(reset).toMatchObject({ type: 'chat_reset', reason: 'compact' })
    const afterCompact = await timeline.history(root.id, undefined, 50)
    expect(afterCompact.items.some((i) => i.text === 'before compact')).toBe(true)
    expect(afterCompact.items.filter((i) => i.text === 'after compact')).toHaveLength(1)

    events.length = 0
    appendFileSync(file, claudeUser('u-grow', 'making the transcript longer than one short line'))
    await tick(1200)
    events.length = 0
    truncateSync(file, 0)
    appendFileSync(file, claudeUser('u-t', 'fresh'))
    await tick(1200)
    expect(events.find((e) => e.type === 'chat_reset')).toMatchObject({ reason: 'truncated' })
  })

  it('flushes the old transcript before switching segments on handoff and emits chat_reset', async () => {
    const { db, root, timeline, events, transcriptPath, bindSession } = await createHarness()
    const node = bindSession(SESSION_A)
    const fileA = transcriptPath(SESSION_A, node)
    mkdirSync(dirname(fileA), { recursive: true })
    writeFileSync(fileA, claudeUser('u-1', 'first turn'))
    await timeline.subscribe(root.id)
    events.length = 0

    appendFileSync(fileA, claudeUser('u-2', 'final turn before handoff'))
    db.db
      .prepare("UPDATE nodes SET session_id = ?, preset_id = 'test-claude' WHERE id = ?")
      .run(SESSION_B, root.id)
    recordHandoffSegment(
      db.db,
      root.id,
      { handoff: true, fromPresetId: 'test-claude', previousSessionId: SESSION_A, note: '接力' },
      Date.now()
    )

    const reset = events.find((e) => e.type === 'chat_reset')
    expect(reset).toMatchObject({ type: 'chat_reset', reason: 'handoff' })
    const deltas = events.filter((e) => e.type === 'chat_delta')
    const allText = deltas
      .flatMap((e) => (e.type === 'chat_delta' ? e.items : []))
      .map((i) => i.text)
    expect(allText).toContain('final turn before handoff')

    const fileB = transcriptPath(SESSION_B)
    writeFileSync(fileB, claudeUser('u-3', 'after handoff'))
    await tick(1200)
    const page = await timeline.history(root.id, undefined, 50)
    expect(page.items.map((i) => i.text)).toEqual(
      expect.arrayContaining(['first turn', 'final turn before handoff', 'after handoff'])
    )
    expect(new Set(page.items.map((i) => i.segment_id)).size).toBe(2)
  })

  it('refuses symlinks escaping allowed CLI roots and stops polling after unsubscribe', async () => {
    const { root, timeline, transcriptPath, bindSession } = await createHarness()
    const node = bindSession(SESSION_A)
    const outside = join(
      dirname(transcriptPath(SESSION_A, node)),
      '..',
      '..',
      '..',
      'outside-transcript.jsonl'
    )
    writeFileSync(outside, claudeUser('u-out', 'secret'))
    const link = transcriptPath(SESSION_A, node)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(outside, link)

    // On Windows TEMP can itself be under USERPROFILE or LOCALAPPDATA. A broader
    // discovery root must not override the CLI directory containing this link.
    const profile = dirname(outside)
    const cliDir = join(profile, 'sandbox-claude')
    for (const roots of [
      [profile, cliDir],
      [cliDir, profile],
    ]) {
      expect(chatSource.openSafeTranscriptStat(link, roots)).toBeNull()
    }
    const sub = await timeline.subscribe(root.id)
    expect(sub.capability).toBe('waiting')
    expect(sub.page.items).toEqual([])
    rmSync(link, { force: true })
    rmSync(outside, { force: true })
    const inside = join(cliDir, 'rotated.jsonl')
    writeFileSync(inside, claudeUser('u-in', 'retained'))
    symlinkSync(inside, link)
    expect(chatSource.openSafeTranscriptStat(link, [profile, cliDir])?.path).toBe(link)

    await timeline.unsubscribe(root.id)
    await timeline.unsubscribe(root.id)
    timeline.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('evicts deleted nodes on the next poll and stops the idle timer', async () => {
    const { db, root, timeline } = await createHarness()
    await timeline.subscribe(root.id)
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    db.deleteNode(root.id)
    await tick(600)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('folds late-flushed compact continuation summary into the same divider item idempotently', async () => {
    const { root, timeline, events, transcriptPath, bindSession } = await createHarness()
    const node = bindSession(SESSION_A)
    const file = transcriptPath(SESSION_A, node)
    mkdirSync(dirname(file), { recursive: true })
    const boundary = `${JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'c-live',
      timestamp: TS,
      compactMetadata: { trigger: 'manual' },
    })}\n`
    writeFileSync(file, claudeUser('u-before', 'before compact') + boundary)

    const sub = await timeline.subscribe(root.id)
    const dividerItem = sub.page.items.find((i) => i.divider?.kind === 'compact')
    expect(dividerItem).toMatchObject({ kind: 'system', text: '' })
    expect(sub.page.items.some((i) => i.text.includes('会话已被压缩'))).toBe(false)
    events.length = 0

    const summaryLine = `${JSON.stringify({
      type: 'user',
      uuid: 'u-summary',
      timestamp: TS,
      isCompactSummary: true,
      message: {
        role: 'user',
        content:
          'This session is being continued from a previous conversation that ran out of context.\n\n<system-reminder>\n<tools-used-before-summary>Read</tools-used-before-summary>\n</system-reminder>\n\nSummary:\n1. Goal:\n   - Fold compact summary',
      },
    })}\n`
    appendFileSync(
      file,
      `${JSON.stringify({ type: 'attachment', uuid: 'att-1', attachment: { type: 'date' } })}\n${summaryLine}${claudeUser('u-after', 'after compact')}`
    )
    await tick(1200)

    const updated = events
      .filter((e) => e.type === 'chat_delta')
      .flatMap((e) => (e.type === 'chat_delta' ? e.items : []))
      .find((i) => i.id === dividerItem?.id)
    expect(updated).toMatchObject({
      id: dividerItem?.id,
      kind: 'system',
      text: '1. Goal:\n   - Fold compact summary',
      divider: { kind: 'compact' },
    })

    const page = await timeline.history(root.id, undefined, 50)
    const dividers = page.items.filter((i) => i.divider?.kind === 'compact')
    expect(dividers).toHaveLength(1)
    expect(dividers[0]?.text).toBe('1. Goal:\n   - Fold compact summary')
    expect(page.items.some((i) => i.kind === 'user' && i.text.includes('continued from'))).toBe(
      false
    )
  })

  it('coalesces compact boundary and summary split across backward history windows', async () => {
    const { root, timeline, transcriptPath, bindSession } = await createHarness()
    const node = bindSession(SESSION_A)
    const file = transcriptPath(SESSION_A, node)
    mkdirSync(dirname(file), { recursive: true })
    const filler = Array.from({ length: 75 }, (_, i) => claudeUser(`u-${i}`, `msg-${i}`)).join('')
    const boundary = `${JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'c-win', timestamp: TS })}\n`
    const tail = `${JSON.stringify({ type: 'user', uuid: 'u-win', isCompactSummary: true, message: { role: 'user', content: 'Summary:\n- window split summary' } })}\n${claudeUser('u-last', 'tail message')}`
    writeFileSync(file, filler + boundary + tail)

    const sub = await timeline.subscribe(root.id)
    expect(sub.page.items.filter((i) => i.divider?.kind === 'compact')).toHaveLength(1)
    const older = await timeline.history(root.id, sub.page.oldest_seq ?? undefined, 80)
    const all = [...older.items, ...sub.page.items]
    const dividers = all.filter((i) => i.divider?.kind === 'compact')
    expect(dividers).toHaveLength(1)
    expect(dividers[0]?.text).toBe('- window split summary')

    const summaryFile = `${JSON.stringify({ type: 'summary', summary: 'resumed context', leafUuid: 'leaf-9' })}\n`
    appendFileSync(file, summaryFile)
    await tick(1200)
    const latest = await timeline.history(root.id, undefined, 10)
    expect(latest.items.find((i) => i.divider?.kind === 'summary')?.text).toBe('resumed context')
  })

  it('broadcasts first-turn Kimi items loaded by history() before the first poll (BUG-V0710-04)', async () => {
    const { root, timeline, events, transcriptPath, bindSession } = await createHarness('kimi')
    const node = bindSession(SESSION_A)
    const sub = await timeline.subscribe(root.id)
    expect(sub.capability).toBe('waiting')
    expect(sub.page.items).toEqual([])
    events.length = 0

    const base = Date.parse(TS)
    const firstPrompt = 'KIMI_FIRST_PROMPT synthetic timeline'
    const followPrompt = 'KIMI_FOLLOWUP_PROMPT synthetic timeline'
    const wireLine = (rec: Record<string, unknown>) => `${JSON.stringify(rec)}\n`
    const file = transcriptPath(SESSION_A, node)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      [
        { type: 'metadata', protocol_version: '1.5', created_at: base },
        {
          type: 'turn.prompt',
          agentId: 'main',
          input: [{ type: 'text', text: firstPrompt }],
          origin: { kind: 'user' },
          promptId: '33333333-3333-4333-8333-333333333331',
          turnId: 0,
          time: base + 10,
        },
        {
          type: 'context.append_message',
          agentId: 'main',
          message: {
            role: 'user',
            content: [{ type: 'text', text: firstPrompt }],
            origin: { kind: 'user' },
          },
          time: base + 11,
        },
        {
          type: 'context.append_message',
          agentId: 'main',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: '<system-reminder>synthetic injection</system-reminder>' },
            ],
            origin: { kind: 'injection', variant: 'date_change' },
          },
          time: base + 12,
        },
        {
          type: 'context.append_loop_event',
          agentId: 'main',
          event: {
            type: 'content.part',
            turnId: '0',
            part: { type: 'text', text: 'First reply.' },
          },
          time: base + 20,
        },
      ]
        .map(wireLine)
        .join('')
    )

    // Probe polls history before the 500ms poll attaches the tailer.
    await tick(40)
    const probe = await timeline.history(root.id, undefined, 200)
    expect(probe.items.map((i) => i.kind)).toEqual(['user', 'assistant'])
    await tick(1200)

    appendFileSync(
      file,
      [
        { type: 'turn.ended', agentId: 'main', turnId: 0, reason: 'completed', time: base + 30 },
        {
          type: 'turn.prompt',
          agentId: 'main',
          input: [{ type: 'text', text: followPrompt }],
          origin: { kind: 'user' },
          promptId: '33333333-3333-4333-8333-333333333332',
          turnId: 1,
          time: base + 100,
        },
      ]
        .map(wireLine)
        .join('')
    )
    await tick(1200)

    const deltaItems = events
      .filter((e) => e.type === 'chat_delta')
      .flatMap((e) => (e.type === 'chat_delta' ? e.items : []))
    expect(deltaItems.filter((i) => i.kind === 'user').map((i) => i.text)).toEqual([
      firstPrompt,
      followPrompt,
    ])
    expect(deltaItems.some((i) => i.kind === 'assistant' && i.text === 'First reply.')).toBe(true)
    expect(deltaItems.some((i) => i.text.includes('<system-reminder>'))).toBe(false)
    // The final marker updates the existing bubble after the initial history frame.
    const replies = deltaItems.filter((i) => i.kind === 'assistant')
    expect(replies.map((i) => i.turn_role)).toEqual(['process', 'final'])
    expect(replies[1]?.id).toBe(replies[0]?.id)
    expect(mergeChatItems([], deltaItems).map((i) => i.text)).toEqual([
      firstPrompt,
      'First reply.',
      followPrompt,
    ])

    const echoes: LocalChatEcho[] = [
      { local_id: 'e-1', text: firstPrompt, sent_at: base + 5, status: 'pending_sync' },
      { local_id: 'e-2', text: followPrompt, sent_at: base + 95, status: 'sending' },
    ]
    expect(reconcileChatEchoes(echoes, deltaItems, new Set(), base + 200).echoes).toEqual([])
  })

  it('does not broadcast older pages loaded through history(beforeSeq) as chat_delta', async () => {
    const { root, timeline, events, transcriptPath, bindSession } = await createHarness()
    const node = bindSession(SESSION_A)
    const file = transcriptPath(SESSION_A, node)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      Array.from({ length: 120 }, (_, i) => claudeUser(`u-${i}`, `msg-${i}`)).join('')
    )
    const sub = await timeline.subscribe(root.id)
    events.length = 0

    const older = await timeline.history(root.id, sub.page.oldest_seq ?? undefined, 50)
    expect(older.items).toHaveLength(50)
    expect(older.items[0]?.text).toBe('msg-20')
    await tick(1200)
    expect(events.filter((e) => e.type === 'chat_delta')).toEqual([])
  })
})

describe('long and late chat histories', () => {
  it('still reaches the first message after more than 1500 events and a live reply', async () => {
    const { root, timeline, transcriptPath, bindSession } = await createHarness()
    const file = transcriptPath(SESSION_A, bindSession(SESSION_A))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      Array.from({ length: 3000 }, (_, i) => claudeUser(`u${i}`, `line ${i}`)).join('')
    )
    let page = (await timeline.subscribe(root.id)).page
    const seen = [...page.items]
    appendFileSync(
      file,
      `${JSON.stringify({
        type: 'assistant',
        uuid: 'end',
        timestamp: TS,
        message: { role: 'assistant', content: 'complete', stop_reason: 'end_turn' },
      })}\n`
    )
    await tick(1100)
    while (page.has_more) {
      const cursor = page.oldest_seq
      page = await timeline.history(root.id, cursor ?? undefined, 90)
      expect(page.items.length).toBeGreaterThan(0)
      expect(page.oldest_seq).toBeLessThan(cursor!)
      seen.unshift(...page.items)
    }
    expect(seen.map((i) => i.text)).toEqual(Array.from({ length: 3000 }, (_, i) => `line ${i}`))
    expect((await timeline.history(root.id, undefined, 1)).items[0]).toMatchObject({
      text: 'complete',
      turn_role: 'final',
    })
  })

  it('advances past oversized lines, including windows containing only their newline', async () => {
    const { root, timeline, transcriptPath, bindSession } = await createHarness()
    const file = transcriptPath(SESSION_A, bindSession(SESSION_A))
    mkdirSync(dirname(file), { recursive: true })
    const ignored = JSON.stringify({ type: 'internal', data: 'x'.repeat(9 * 1024 * 1024) })
    writeFileSync(file, `${claudeUser('a', 'earliest') + ignored}\n${claudeUser('b', 'newest')}`)
    let page = (await timeline.subscribe(root.id)).page
    const items = [...page.items]
    for (let i = 0; i < 4 && page.has_more; i += 1) {
      page = await timeline.history(root.id, page.oldest_seq ?? undefined, 50)
      items.unshift(...page.items)
    }
    expect(items.map((i) => i.text)).toEqual(['earliest', 'newest'])
    expect(page.has_more).toBe(false)
  })

  it('sends a usable cursor when the transcript appears after subscribing', async () => {
    const { root, timeline, events, transcriptPath, bindSession } = await createHarness()
    const file = transcriptPath(SESSION_A, bindSession(SESSION_A))
    expect((await timeline.subscribe(root.id)).page.items).toHaveLength(0)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      Array.from({ length: 135 }, (_, i) => claudeUser(`late-${i}`, `row ${i}`)).join('')
    )
    await tick(1200)
    const delta = events.find((e) => e.type === 'chat_delta' && e.items.length > 0)
    if (delta?.type !== 'chat_delta') throw Error('missing initial delta')
    expect(delta.items).toHaveLength(50)
    expect(delta.history).toEqual({ has_more: true, oldest_seq: delta.items[0]?.seq })
    const older = await timeline.history(root.id, delta.history?.oldest_seq ?? undefined, 100)
    expect(older.items).toHaveLength(85)
    expect(older.items[0]?.text).toBe('row 0')
  })
})
