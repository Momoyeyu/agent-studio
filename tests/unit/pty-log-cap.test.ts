import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { LOG_KEEP_BYTES, LOG_MAX_BYTES, trimOversizedLog } from '../../src/kernel/pty-log-cap.ts'
import { PtyLogWriter } from '../../src/kernel/pty-log-writer.ts'
import { PtyOutputPipeline } from '../../src/kernel/pty-output.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import {
  syncTerminalBootId,
  type TerminalBootOffsets,
  takeNewChunkText,
} from '../../src/renderer/src/components/terminal-write-batch.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const setup = () => {
  const storageDir = mkdtempSync(join(tmpdir(), 'studio-pty-log-cap-'))
  tempDirs.push(storageDir)
  const db = new StudioDb(':memory:')
  const project = db.createProject({ name: 'log-cap', root_dir: storageDir })
  const node: AgentNode = {
    id: 'n-logcap',
    task_id: 't-logcap',
    parent_id: null,
    role: 'leader',
    name: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: storageDir,
    status: 'running',
    session_id: null,
    last_active_at: 1000,
    exit_code: null,
    sort_order: 0,
    unread_count: 0,
    created_at: 1000,
    updated_at: 1000,
  }
  db.insertTaskWithRoot(
    {
      id: 't-logcap',
      project_id: project.id,
      storage_dir: storageDir,
      name: 'log-cap-task',
      root_node_id: node.id,
      created_at: 1000,
      updated_at: 1000,
    },
    node,
    'token'
  )
  const live = new Map<string, LiveNode>()
  const emitted: Array<{ data: string; endCharOffset: number }> = []
  const output = new PtyOutputPipeline(
    db,
    (_nodeId, data, totalChars) => emitted.push({ data, endCharOffset: totalChars }),
    (nodeId) => live.get(nodeId)
  )
  const logPath = output.logPathFor(node)
  mkdirSync(dirname(logPath), { recursive: true })
  return { db, node, live, emitted, output, logPath, storageDir }
}

const makeLiveNode = (nodeId: string, logPath: string, initialOffset = 0): LiveNode =>
  ({
    nodeId,
    logPath,
    bufferChunks: [],
    bufferChars: 0,
    terminalChunks: [],
    terminalChars: 0,
    terminalFlushTimer: null,
    totalCharOffset: initialOffset,
    lastUserKeyAt: 0,
  }) as unknown as LiveNode

const emitChunk = (output: PtyOutputPipeline, live: LiveNode, data: string) => {
  output.appendBuffer(live, data)
  live.totalCharOffset += data.length
  output.recordOffset(live.nodeId, live.totalCharOffset)
  output.queueLogWrite(live, data)
  output.queueTerminalEmit(live, data)
}

const drainRenderer = (
  offsets: TerminalBootOffsets,
  chunks: Array<{ data: string; endCharOffset: number }>
) => chunks.map((chunk) => takeNewChunkText(offsets, chunk)).join('')

describe('PTY log cap', () => {
  it('batches concurrent logs without delaying the first terminal, large writes or shutdown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-log-flush-'))
    tempDirs.push(dir)
    const writer = new PtyLogWriter()
    const flush = vi.spyOn(writer, 'flush')
    const file = (id: string) => join(dir, id)
    vi.useFakeTimers()
    try {
      for (let i = 1; i <= 30; i++) writer.queue(String(i), file(String(i)), 'first')
      vi.advanceTimersByTime(50)
      expect(flush).toHaveBeenCalledWith('1')
      expect(flush).not.toHaveBeenCalledWith('30')
      writer.queue('29', file('29'), 'x'.repeat(32 * 1024))
      expect(flush).toHaveBeenCalledWith('29')
      writer.queue('30', file('30'), '-last')
      vi.advanceTimersByTime(200)
      expect(flush).toHaveBeenCalledWith('30')
      writer.queue('31', file('31'), 'before exit')
    } finally {
      vi.useRealTimers()
      await writer.flushPending()
    }
    expect(readFileSync(file('30'), 'utf8')).toBe('first-last')
    expect(readFileSync(file('31'), 'utf8')).toBe('before exit')
  })

  it('keeps notices between the output that preceded and followed them on disk', async () => {
    const { node, live, output, logPath } = setup()
    const first = makeLiveNode(node.id, logPath)
    live.set(node.id, first)
    output.queueLogWrite(first, 'before\n')
    output.appendNotice(node, 'notice')
    output.queueLogWrite(first, 'after\n')
    await output.flushPendingLogs(node.id)
    expect(readFileSync(logPath, 'utf8')).toMatch(/^before\n.*notice.*after\n$/s)
  })

  it('serializes pending writes and startup markers across process replacement', async () => {
    const { node, output, logPath } = setup()
    const previous = makeLiveNode(node.id, logPath)
    output.queueLogWrite(previous, 'x'.repeat(LOG_MAX_BYTES))
    output.queueLogWrite(previous, 'old-exit\n')
    output.flushLog(previous)

    const next = makeLiveNode(node.id, logPath)
    output.markStarted(next, 0)
    output.queueLogWrite(next, 'new-output\n')
    await output.flushPendingLogs(node.id)
    expect(readFileSync(logPath, 'utf8')).toMatch(
      /old-exit\n.*agent-studio started.*new-output\n$/s
    )
    expect(statSync(logPath).size).toBeLessThanOrEqual(LOG_MAX_BYTES)
  })

  it('preserves the exact retained suffix across fragmented output', () => {
    const { node, output, logPath } = setup()
    const first = makeLiveNode(node.id, logPath)
    const chunk = 'abcd'
    for (let i = 0; i < 65536; i++) output.appendBuffer(first, chunk)
    output.appendBuffer(first, 'end')
    expect(first.bufferChars).toBe(131075)
    expect(output.bufferText(first)).toBe(`${chunk.repeat(32768)}end`)
    expect(output.bufferTail(first, 5)).toBe('cdend')
  })

  it('trims a log past 1 MiB down to the retained tail and drops the prefix', async () => {
    const { node, live, output, logPath } = setup()
    const liveNode = makeLiveNode(node.id, logPath)
    live.set(node.id, liveNode)

    const chunk = `${'a'.repeat(4095)}\n`
    for (let i = 0; i < 300; i += 1) emitChunk(output, liveNode, chunk)
    emitChunk(output, liveNode, 'FINAL-MARKER\n')
    await output.flushPendingLogs(node.id)

    const size = statSync(logPath).size
    expect(size).toBeLessThanOrEqual(LOG_MAX_BYTES)
    expect(size).toBeLessThanOrEqual(LOG_KEEP_BYTES)
    expect(size).toBeGreaterThan(0)
    const text = readFileSync(logPath, 'utf8')
    expect(text.endsWith('FINAL-MARKER\n')).toBe(true)
    expect(text.startsWith('a'.repeat(4095))).toBe(true)
  })

  it('cuts the retained tail on a clean UTF-8 line boundary', async () => {
    const { logPath, output, node } = setup()
    const line = `${'漢'.repeat(1000)}\n`
    const liveNode = makeLiveNode(node.id, logPath)
    output.queueLogWrite(liveNode, line.repeat(400))
    await output.flushPendingLogs(node.id)
    const afterFlush = statSync(logPath).size
    trimOversizedLog(logPath)

    const raw = readFileSync(logPath)
    expect(afterFlush).toBeLessThanOrEqual(LOG_KEEP_BYTES)
    expect(raw.length).toBe(afterFlush)
    expect(raw[0]).toBe(Buffer.from('漢', 'utf8')[0])
    expect(/^[\u6f22\n]+$/.test(raw.toString('utf8'))).toBe(true)
    expect(raw.toString('utf8').endsWith(line)).toBe(true)
  })

  it('keeps totalChars strictly increasing across truncation, hydration, and node restart', async () => {
    const { node, live, output, logPath } = setup()
    const first = makeLiveNode(node.id, logPath)
    live.set(node.id, first)

    const chunk = `${'b'.repeat(4095)}\n`
    for (let i = 0; i < 300; i += 1) emitChunk(output, first, chunk)
    await output.flushPendingLogs(node.id)
    expect(statSync(logPath).size).toBeLessThanOrEqual(LOG_KEEP_BYTES)
    const offsetBeforeStop = first.totalCharOffset
    expect(offsetBeforeStop).toBeGreaterThan(LOG_MAX_BYTES)

    live.delete(node.id)
    const hydrated = await output.diskSnapshot(node)
    expect(hydrated.total_chars).toBe(offsetBeforeStop)

    const restarted = makeLiveNode(node.id, logPath, output.offsets.get(node.id) ?? 0)
    live.set(node.id, restarted)
    const seen = [hydrated.total_chars]
    for (const text of ['after-restart-1\n', 'after-restart-2\n']) {
      emitChunk(output, restarted, text)
      seen.push(restarted.totalCharOffset)
    }
    for (let i = 1; i < seen.length; i += 1) {
      expect(seen[i]).toBeGreaterThan(seen[i - 1] ?? 0)
    }
    await output.flushPendingLogs(node.id)
  })

  it('drops no post-restart output in renderer baseOffset dedup after a trim (same kernel)', async () => {
    const { node, live, emitted, output, logPath } = setup()
    const first = makeLiveNode(node.id, logPath)
    live.set(node.id, first)
    for (let i = 0; i < 300; i += 1) emitChunk(output, first, `${'c'.repeat(4095)}\n`)
    await output.flushPendingLogs(node.id)
    live.delete(node.id)

    const renderer: TerminalBootOffsets = {
      bootId: output.bootId,
      consumedCharOffset: 0,
      queuedEndOffset: 0,
    }
    const snapshot = await output.diskSnapshot(node)
    syncTerminalBootId(renderer, snapshot.boot_id)
    renderer.consumedCharOffset = snapshot.total_chars
    renderer.queuedEndOffset = snapshot.total_chars

    emitted.length = 0
    const restarted = makeLiveNode(node.id, logPath, output.offsets.get(node.id) ?? 0)
    live.set(node.id, restarted)
    emitChunk(output, restarted, 'POST-RESTART-LINE\n')
    output.flushTerminalEmit(restarted)

    expect(drainRenderer(renderer, emitted)).toBe('POST-RESTART-LINE\n')
    await output.flushPendingLogs(node.id)
  })

  it('drops no post-restart output after a kernel restart rehydrates a trimmed log', async () => {
    const { db, node, live, output, logPath } = setup()
    const first = makeLiveNode(node.id, logPath)
    live.set(node.id, first)
    for (let i = 0; i < 300; i += 1) emitChunk(output, first, `${'d'.repeat(4095)}\n`)
    await output.flushPendingLogs(node.id)
    live.delete(node.id)
    expect(statSync(logPath).size).toBeLessThanOrEqual(LOG_KEEP_BYTES)

    const renderer: TerminalBootOffsets = {
      bootId: output.bootId,
      consumedCharOffset: first.totalCharOffset,
      queuedEndOffset: first.totalCharOffset,
    }

    const rebootedLive = new Map<string, LiveNode>()
    const rebootedEmits: Array<{ data: string; endCharOffset: number }> = []
    const rebooted = new PtyOutputPipeline(
      db,
      (_nodeId, data, totalChars) => rebootedEmits.push({ data, endCharOffset: totalChars }),
      (nodeId) => rebootedLive.get(nodeId)
    )
    const snapshot = await rebooted.diskSnapshot(node)
    expect(snapshot.total_chars).toBeGreaterThan(0)
    expect(syncTerminalBootId(renderer, snapshot.boot_id)).toBe(true)
    renderer.consumedCharOffset = snapshot.total_chars
    renderer.queuedEndOffset = snapshot.total_chars

    const respawned = makeLiveNode(node.id, logPath, rebooted.offsets.get(node.id) ?? 0)
    rebootedLive.set(node.id, respawned)
    emitChunk(rebooted, respawned, 'AFTER-KERNEL-RESTART\n')
    rebooted.flushTerminalEmit(respawned)

    expect(drainRenderer(renderer, rebootedEmits)).toBe('AFTER-KERNEL-RESTART\n')
    await rebooted.flushPendingLogs(node.id)
  })

  it('hydrates the identical tail window and base offset before and after a trim', async () => {
    const { db, node, logPath } = setup()
    writeFileSync(logPath, `${'e'.repeat(4095)}\n`.repeat(300))
    expect(statSync(logPath).size).toBeGreaterThan(LOG_MAX_BYTES)

    const before = await new PtyOutputPipeline(
      db,
      () => {},
      () => undefined
    ).diskSnapshot(node)
    trimOversizedLog(logPath)
    const after = await new PtyOutputPipeline(
      db,
      () => {},
      () => undefined
    ).diskSnapshot(node)

    expect(after.total_chars).toBe(before.total_chars)
    expect(after.data).toBe(before.data)
  })
})
