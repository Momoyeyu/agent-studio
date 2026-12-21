import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatTimelineService } from '../../src/kernel/chat-timeline.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { ensureNodeSessionSegment } from '../../src/kernel/db-session-segments.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { StudioEvent } from '../../src/shared/types.ts'

const fds = vi.hoisted(() => {
  const dirs: Array<{ raw: string; canonical: string }> = []
  const liveFds = new Map<number, string>()
  const opens = new Map<string, number>()
  const closes = new Map<string, number>()
  const normalize = (filePath: string): string | null => {
    for (const { raw, canonical } of dirs) {
      for (const prefix of [canonical, raw]) {
        if (filePath === prefix) return canonical
        if (filePath.startsWith(`${prefix}/`) || filePath.startsWith(`${prefix}\\`)) {
          return `${canonical}${filePath.slice(prefix.length)}`
        }
      }
    }
    return null
  }
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1)
  return { dirs, liveFds, opens, closes, normalize, bump, maxConcurrentFds: 0 }
})

// Regression guard for the Windows MoveFileExW EPERM bug: POSIX lets renameSync replace an open
// file, so these tests assert directly that subscriptions never keep a transcript fd open.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const openSync: typeof actual.openSync = (file, flags, mode) => {
    const fd = actual.openSync(file, flags, mode)
    const key = fds.normalize(String(file))
    if (key !== null) {
      fds.liveFds.set(fd, key)
      fds.bump(fds.opens, key)
      fds.maxConcurrentFds = Math.max(fds.maxConcurrentFds, fds.liveFds.size)
    }
    return fd
  }
  const closeSync: typeof actual.closeSync = (fd) => {
    const key = fds.liveFds.get(fd)
    if (key !== undefined) {
      fds.liveFds.delete(fd)
      fds.bump(fds.closes, key)
    }
    actual.closeSync(fd)
  }
  return { ...actual, openSync, closeSync }
})

const SESSION_ID = '11111111-2222-4333-8444-555555555555'
const TS = '2026-12-14T10:00:00.000Z'
const services: ChatTimelineService[] = []
const cleanups: Array<() => void> = []
const noop = () => {}

const resetFds = () => {
  fds.dirs.length = 0
  fds.liveFds.clear()
  fds.opens.clear()
  fds.closes.clear()
  fds.maxConcurrentFds = 0
}
// chat-tailer opens realPath, which resolves symlinks such as macOS /var -> /private/var.
const transcriptCounts = (file: string) => {
  const key = fds.normalize(file) ?? file
  return { opens: fds.opens.get(key) ?? 0, closes: fds.closes.get(key) ?? 0 }
}

beforeEach(() => {
  resetFds()
  vi.useFakeTimers()
})
afterEach(() => {
  for (const timeline of services.splice(0)) timeline.dispose()
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  resetFds()
})

const claudeUser = (uuid: string, text: string) =>
  `${JSON.stringify({ type: 'user', uuid, timestamp: TS, message: { role: 'user', content: text } })}\n`
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const deltaItems = (events: readonly StudioEvent[]) =>
  events.flatMap((event) => (event.type === 'chat_delta' ? event.items : []))
const resetReasons = (events: readonly StudioEvent[]) =>
  events.flatMap((event) => (event.type === 'chat_reset' ? [event.reason] : []))
const expectNoOpenFd = () => {
  expect(fds.liveFds.size).toBe(0)
  expect(fds.maxConcurrentFds).toBeLessThanOrEqual(1)
}

const createHarness = async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-tailer-svc-'))
  cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }))
  fds.dirs.push({ raw: rootDir, canonical: realpathSync(rootDir) })
  const sandboxHome = join(rootDir, 'home')
  const claudeConfig = join(rootDir, 'claude')
  for (const dir of [sandboxHome, claudeConfig]) mkdirSync(dir, { recursive: true })

  const db = new StudioDb(':memory:')
  cleanups.push(() => db.close())
  const env = { HOME: sandboxHome, CLAUDE_CONFIG_DIR: claudeConfig }
  db.upsertPreset({ id: 'ct', base_preset_id: 'claude', display_name: 'CT', command: 'echo', env })
  const pty = new PtyManager(db, { onTerminal: noop, onNodesChanged: noop }, () => ({}))
  pty.start = async () => {}
  const handlers = { projects: noop, tasks: noop, nodes: noop, presets: noop }
  const service = new StudioService(db, pty, handlers)
  const project = service.createProject({ name: 'fds', root_dir: rootDir })
  const taskInput = { project_id: project.id, name: 'fds', preset_id: 'ct' }
  const { root } = await service.createTask(taskInput)
  const events: StudioEvent[] = []
  const timeline = new ChatTimelineService(service, (event) => events.push(event))
  services.push(timeline)

  const subscribeTo = async (initial: string) => {
    const node = service.requireNode(root.id)
    db.db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?').run(SESSION_ID, root.id)
    ensureNodeSessionSegment(db.db, { ...node, session_id: SESSION_ID })
    const slug = node.cwd.replace(/[^a-zA-Z0-9]/g, '-')
    const file = join(claudeConfig, 'projects', slug, `${SESSION_ID}.jsonl`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, initial)
    const sub = await timeline.subscribe(root.id)
    events.length = 0
    return { file, sub }
  }
  return { root, timeline, events, subscribeTo }
}

describe('ChatTimelineService transcript descriptors', () => {
  it('holds no fd after subscribe and skips openSync on idle polls via the stat fast path', async () => {
    const { events, subscribeTo } = await createHarness()
    const { file, sub } = await subscribeTo(claudeUser('u-0', 'hello'))
    expect(sub.capability).toBe('jsonl')
    expectNoOpenFd()
    // Proves the wrapper tracks this transcript's realPath (history read + tailer seed).
    expect(transcriptCounts(file).opens).toBeGreaterThanOrEqual(2)
    for (let i = 0; i < 10; i += 1) {
      await tick(500)
      expectNoOpenFd()
    }
    const settledOpens = transcriptCounts(file).opens
    for (let i = 0; i < 5; i += 1) {
      await tick(500)
      expect(fds.liveFds.size).toBe(0)
    }
    // win32 always fstats a short-lived descriptor (NTFS directory entries can lag writers).
    const idleOpens = process.platform === 'win32' ? 5 : 0
    expect(transcriptCounts(file)).toEqual({
      opens: settledOpens + idleOpens,
      closes: settledOpens + idleOpens,
    })
    expect(deltaItems(events)).toEqual([])
  })

  it('streams complete and partial appends with balanced transcript opens and closes', async () => {
    const { events, subscribeTo } = await createHarness()
    const { file } = await subscribeTo(claudeUser('u-0', 'start'))

    appendFileSync(file, claudeUser('u-1', 'first'))
    await tick(600)
    expect(fds.liveFds.size).toBe(0)

    const second = claudeUser('u-2', 'second')
    appendFileSync(file, second.slice(0, 40))
    await tick(600)
    expect(fds.liveFds.size).toBe(0)
    expect(deltaItems(events).map((item) => item.text)).toEqual(['first'])

    appendFileSync(file, `${second.slice(40)}${claudeUser('u-3', 'third')}`)
    await tick(600)
    expect(fds.liveFds.size).toBe(0)

    const delivered = deltaItems(events)
    expect(delivered.map((item) => item.text)).toEqual(['first', 'second', 'third'])
    expect(new Set(delivered.map((item) => item.id)).size).toBe(delivered.length)
    const { opens, closes } = transcriptCounts(file)
    expect(opens).toBeGreaterThan(0)
    expect(opens).toBe(closes)
    expectNoOpenFd()
  })

  it('recovers a half-written row from before subscribe and a split UTF-8 append', async () => {
    const { events, subscribeTo } = await createHarness()
    const first = claudeUser('u-1', 'first')
    const second = claudeUser('u-2', '中文')
    const cut = second.indexOf('中文')
    const { file, sub } = await subscribeTo(first + second.slice(0, cut))
    expect(sub.page.items.map((item) => item.text)).toEqual(['first'])
    const rest = Buffer.from(second.slice(cut))
    appendFileSync(file, rest.subarray(0, 1))
    await tick(600)
    expect(deltaItems(events)).toEqual([])
    appendFileSync(file, rest.subarray(1))
    await tick(600)
    expect(deltaItems(events).map((item) => item.text)).toEqual(['中文'])
    expectNoOpenFd()
  })

  it('handles atomic compact replacement without holding an fd on the destination', async () => {
    const { root, timeline, events, subscribeTo } = await createHarness()
    const { file } = await subscribeTo(claudeUser('u-old', 'before compact'))

    const compactedPath = `${file}.tmp`
    writeFileSync(compactedPath, claudeUser('u-new', 'after compact'))
    renameSync(compactedPath, file)
    expectNoOpenFd()

    await tick(1200)
    expectNoOpenFd()
    const resets = events.filter((event) => event.type === 'chat_reset')
    expect(resets).toMatchObject([{ node_id: root.id, reason: 'compact' }])
    expect(deltaItems(events).filter((item) => item.text === 'after compact')).toHaveLength(1)

    const history = await timeline.history(root.id, undefined, 50)
    expect(history.items.some((item) => item.text === 'before compact')).toBe(true)
    expect(history.items.filter((item) => item.text === 'after compact')).toHaveLength(1)
    expect(new Set(history.items.map((item) => item.id)).size).toBe(history.items.length)

    const opensAfterCompact = transcriptCounts(file).opens
    events.length = 0
    await tick(1200)
    expect(resetReasons(events)).toEqual([])
    const afterIdle = transcriptCounts(file)
    expect(afterIdle.opens).toBe(afterIdle.closes)
    if (process.platform !== 'win32') expect(afterIdle.opens).toBe(opensAfterCompact)
    expectNoOpenFd()
  })

  it('emits a truncated reset on in-place truncation without holding an fd', async () => {
    const { root, timeline, events, subscribeTo } = await createHarness()
    const longLine = claudeUser('u-0', 'initial message deliberately longer than the fresh line')
    const { file } = await subscribeTo(longLine + claudeUser('u-1', 'second initial line'))

    truncateSync(file, 0)
    appendFileSync(file, claudeUser('u-t', 'fresh'))
    expect(fds.liveFds.size).toBe(0)

    await tick(1200)
    expectNoOpenFd()
    expect(resetReasons(events)).toEqual(['truncated'])
    const history = await timeline.history(root.id, undefined, 50)
    expect(history.items.filter((item) => item.text === 'fresh')).toHaveLength(1)
    expect(transcriptCounts(file).opens).toBe(transcriptCounts(file).closes)
  })

  it('leaves no open fds or timers after unsubscribe and dispose', async () => {
    const { root, timeline, subscribeTo } = await createHarness()
    const { file } = await subscribeTo(claudeUser('u-0', 'start'))

    appendFileSync(file, claudeUser('u-1', 'pending flush'))
    await tick(500)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    await timeline.unsubscribe(root.id)
    expectNoOpenFd()
    expect(vi.getTimerCount()).toBe(0)

    expect((await timeline.subscribe(root.id)).capability).toBe('jsonl')
    appendFileSync(file, claudeUser('u-2', 'before dispose'))
    await tick(500)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    timeline.dispose()
    expectNoOpenFd()
    expect(vi.getTimerCount()).toBe(0)
    expect(transcriptCounts(file).opens).toBe(transcriptCounts(file).closes)
  })
})
