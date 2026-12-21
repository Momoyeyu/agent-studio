import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ChatBrandParser,
  MAX_PARTIAL_BYTES,
  type ParsedChatItem,
  READ_WINDOW_BYTES,
  safeJsonParse,
} from '../../src/kernel/chat-parsers.ts'
import type { SafeTranscriptFile } from '../../src/kernel/chat-source.ts'
import { type TailIncrement, TranscriptTailer } from '../../src/kernel/chat-tailer.ts'

type Reset = TailIncrement['reset']
type StatPatch = Partial<SafeTranscriptFile['stat']>

const fsHooks = vi.hoisted(() => ({
  prefix: '',
  liveFds: new Set<number>(),
  opens: 0,
  closes: 0,
  openedPaths: [] as string[],
  onOpen: null as ((path: string) => void) | null,
  onRead: null as ((length: number) => void) | null,
  statOverride: null as { dev: bigint; ino: bigint } | null,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  type AnyStat = NonNullable<ReturnType<typeof actual.statSync>>
  const inRoot = (p: string) => fsHooks.prefix !== '' && p.startsWith(fsHooks.prefix)
  const patchBig = (st: AnyStat): AnyStat => {
    const o = fsHooks.statOverride
    if (!o || typeof st.ino !== 'bigint') return st
    return Object.assign(Object.create(Object.getPrototypeOf(st)) as typeof st, st, o)
  }
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      const target = String(args[0])
      if (!inRoot(target)) return actual.openSync(...args)
      fsHooks.onOpen?.(target)
      const fd = actual.openSync(...args)
      fsHooks.liveFds.add(fd)
      fsHooks.opens += 1
      fsHooks.openedPaths.push(target)
      return fd
    },
    closeSync: (fd: number): void => {
      if (fsHooks.liveFds.delete(fd)) fsHooks.closes += 1
      actual.closeSync(fd)
    },
    readSync: (...args: Parameters<typeof actual.readSync>): number => {
      if (fsHooks.liveFds.has(args[0])) fsHooks.onRead?.(Number((args as unknown[])[3]))
      return actual.readSync(...args)
    },
    statSync: (...args: Parameters<typeof actual.statSync>) => {
      const st = actual.statSync(...args)
      return st && args[1]?.bigint && inRoot(String(args[0])) ? patchBig(st) : st
    },
    fstatSync: (...args: Parameters<typeof actual.fstatSync>) => {
      const st = actual.fstatSync(...args)
      return args[1]?.bigint && fsHooks.liveFds.has(args[0]) ? patchBig(st) : st
    },
  }
})

const item = (sourceId: string, text = sourceId): ParsedChatItem => ({
  sourceId,
  kind: 'user',
  created_at: null,
  text,
})
const jsonLine = (id: string, text = id): string => `${JSON.stringify({ id, text })}\n`
const parser: ChatBrandParser = {
  parseLine: (line) => {
    const o = safeJsonParse(line)
    return typeof o?.id === 'string' && typeof o.text === 'string' ? [item(o.id, o.text)] : []
  },
}
const ids = (inc: TailIncrement): string[] => inc.items.map((entry) => entry.sourceId)
const opensOf = (path: string): number => fsHooks.openedPaths.filter((p) => p === path).length
// win32 skips the statSync fast path (NTFS directory entries can lag a writer's open handle),
// so an idle poll there performs one balanced short open instead of zero opens.
const IDLE_OPENS = process.platform === 'win32' ? 1 : 0
const expectPoll = (tailer: TranscriptTailer, reset: Reset, expected?: string[], path?: string) => {
  const inc = tailer.readIncrement()
  expect(fsHooks.liveFds.size).toBe(0)
  expect(fsHooks.opens).toBe(fsHooks.closes)
  expect(inc.reset).toBe(reset)
  if (expected) expect(ids(inc)).toEqual(expected)
  if (path) expect(tailer.currentOffset).toBe(fs.statSync(path).size)
  return inc
}
const expectIdle = (tailer: TranscriptTailer, path: string) => {
  fsHooks.openedPaths = []
  expectPoll(tailer, undefined, [])
  expect(opensOf(path)).toBe(IDLE_OPENS)
}
const makeFile = (path: string, patch: StatPatch = {}): SafeTranscriptFile => {
  const st = fs.statSync(path)
  const stat = Object.assign(Object.create(Object.getPrototypeOf(st)) as typeof st, st, patch)
  return { path, realPath: path, stat }
}
const bulkLines = (prefix: string, minBytes: number) => {
  const lineLen = jsonLine(`${prefix}000000`, 'x'.repeat(30)).length
  const count = Math.ceil(minBytes / lineLen)
  const at = (i: number) => jsonLine(`${prefix}${String(i).padStart(6, '0')}`, 'x'.repeat(30))
  return { text: Array.from({ length: count }, (_, i) => at(i)).join(''), count, lineLen }
}
const atomicReplace = (path: string, content: string) => {
  fs.writeFileSync(`${path}.tmp`, content)
  fs.renameSync(`${path}.tmp`, path)
}
const pinAndRemove = (path: string): string => {
  fs.linkSync(path, `${path}.pin`)
  fs.rmSync(path)
  return `${path}.pin`
}
const bumpMtime = (path: string, deltaMs = 5000) => {
  const next = new Date(Math.max(Date.now(), fs.statSync(path).mtimeMs) + deltaMs)
  fs.utimesSync(path, next, next)
}
const onOpenOnce = (target: string, fn: () => void) => {
  fsHooks.onOpen = (opened) => {
    if (opened !== target) return
    fsHooks.onOpen = null
    fn()
  }
}
const INO_ROUNDED = (1n << 60n) + 12345n
const INO_EXACT = (1n << 60n) + 12288n
const INO_PAIRS = [
  [INO_ROUNDED, INO_EXACT],
  [INO_EXACT, INO_ROUNDED],
] as const

describe('TranscriptTailer', () => {
  let root = ''
  const setup = (initial: string, name = 't.jsonl', statPatch?: StatPatch, lineParser = parser) => {
    const path = join(root, name)
    fs.writeFileSync(path, initial)
    const tailer = new TranscriptTailer(makeFile(path, statPatch), lineParser, 0)
    return {
      path,
      tailer,
      poll: (reset: Reset, expected?: string[]) => expectPoll(tailer, reset, expected, path),
      idle: () => expectIdle(tailer, path),
    }
  }
  const overrideIno = (ino: bigint) => {
    fsHooks.statOverride = { dev: fs.statSync(root, { bigint: true }).dev, ino }
  }

  beforeEach(() => {
    root = fs.mkdtempSync(join(tmpdir(), 'studio-tailer-'))
    fsHooks.liveFds.clear()
    const zero = { opens: 0, closes: 0, openedPaths: [], onOpen: null, onRead: null }
    Object.assign(fsHooks, zero, { prefix: `${root}${sep}`, statOverride: null })
  })
  afterEach(() => {
    for (const fd of fsHooks.liveFds) fs.closeSync(fd)
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('closes fds across polls and read errors, skips idle opens, and polls after close()', () => {
    const f = setup(jsonLine('a'))
    f.poll(undefined, ['a'])
    fsHooks.openedPaths = []
    for (let i = 0; i < 5; i += 1) f.poll(undefined, [])
    expect(opensOf(f.path)).toBe(5 * IDLE_OPENS)
    fs.appendFileSync(f.path, jsonLine('b'))
    f.poll(undefined, ['b'])
    atomicReplace(f.path, jsonLine('c', 'compacted-body-longer-than-d'))
    f.poll('compact', ['c'])
    fs.truncateSync(f.path, 0)
    fs.writeFileSync(f.path, jsonLine('d'))
    f.poll('truncated', ['d'])
    fs.appendFileSync(f.path, jsonLine('e'))
    let reads = 0
    fsHooks.onRead = () => {
      reads += 1
      if (reads < 2) return
      fsHooks.onRead = null
      throw Object.assign(new Error('injected EIO'), { code: 'EIO' })
    }
    const opensBeforeError = fsHooks.opens
    expectPoll(f.tailer, undefined, [])
    expect(fsHooks.onRead).toBeNull()
    f.poll(undefined, ['e'])
    expect(fsHooks.opens).toBe(opensBeforeError + 2)
    f.tailer.close()
    f.tailer.close()
    fs.appendFileSync(f.path, jsonLine('f'))
    f.poll(undefined, ['f'])
  })

  it('uses a 4 KiB EOF anchor and expands only for a long unfinished line', () => {
    const bulk = bulkLines('initial-', MAX_PARTIAL_BYTES + 4096).text
    const complete = join(root, 'complete.jsonl')
    fs.writeFileSync(complete, bulk)
    const reads: number[] = []
    fsHooks.onRead = (length) => reads.push(length)
    const completedTailer = new TranscriptTailer(
      makeFile(complete),
      parser,
      Buffer.byteLength(bulk)
    )
    expectPoll(completedTailer, undefined, [])
    expect(reads).toEqual([4096])

    const partial = join(root, 'partial.jsonl')
    const suffix = `{"id":"long","text":"${'x'.repeat(5000)}`
    fs.writeFileSync(partial, bulk + suffix)
    reads.length = 0
    const partialTailer = new TranscriptTailer(
      makeFile(partial),
      parser,
      Buffer.byteLength(bulk + suffix)
    )
    expectPoll(partialTailer, undefined, [])
    expect(reads).toEqual([4096, MAX_PARTIAL_BYTES + 1])
    fs.appendFileSync(partial, '"}\n')
    expect(expectPoll(partialTailer, undefined, ['long']).items[0]?.text).toBe('x'.repeat(5000))
  })

  it('appends monotonically, buffers split partials, and crosses READ_WINDOW_BYTES once', () => {
    const f = setup(jsonLine('1'))
    let prevOffset = 0
    const step = (expected: string[]) => {
      f.poll(undefined, expected)
      expect(f.tailer.currentOffset).toBeGreaterThan(prevOffset)
      prevOffset = f.tailer.currentOffset
    }
    step(['1'])
    fs.appendFileSync(f.path, jsonLine('2'))
    step(['2'])
    const third = jsonLine('3', 'split-across-polls')
    const cut = Math.floor(third.length / 2)
    fs.appendFileSync(f.path, third.slice(0, cut))
    step([])
    fs.appendFileSync(f.path, `${third.slice(cut)}${jsonLine('4')}`)
    step(['3', '4'])
    const bulk = bulkLines('m-', READ_WINDOW_BYTES + 64 * 1024)
    expect(READ_WINDOW_BYTES % bulk.lineLen).not.toBe(0)
    fs.appendFileSync(f.path, bulk.text)
    const seen: string[] = []
    let polls = 0
    while (f.tailer.currentOffset < fs.statSync(f.path).size) {
      const before = f.tailer.currentOffset
      seen.push(...ids(expectPoll(f.tailer, undefined)))
      expect(f.tailer.currentOffset).toBeGreaterThan(before)
      polls += 1
    }
    expect(polls).toBe(2)
    expect(seen).toHaveLength(bulk.count)
    expect(seen.every((id, i) => id === `m-${String(i).padStart(6, '0')}`)).toBe(true)
  })

  it.each(['smaller', 'same', 'larger'] as const)('atomic compact (%s)', (sizeKind) => {
    const f = setup(`${jsonLine('o1', 'original-one')}${jsonLine('o2', 'original-two')}`)
    f.poll(undefined, ['o1', 'o2'])
    const oldSize = fs.statSync(f.path).size
    const variants = {
      smaller: jsonLine('n1'),
      same: jsonLine('n1', 'S'.repeat(oldSize - jsonLine('n1', '').length)),
      larger: `${jsonLine('n1', 'L'.repeat(oldSize))}${jsonLine('n2')}`,
    }
    atomicReplace(f.path, variants[sizeKind])
    if (sizeKind === 'same') expect(fs.statSync(f.path).size).toBe(oldSize)
    f.poll('compact', sizeKind === 'larger' ? ['n1', 'n2'] : ['n1'])
    f.idle()
  })

  it('detects truncate-regrow and same-size rewrites via anchor, and ignores touch', () => {
    const f = setup(`${jsonLine('a')}{"id":"stale","te`)
    const oldOffset = fs.statSync(f.path).size
    f.poll(undefined, ['a'])
    fs.truncateSync(f.path, 0)
    fs.writeFileSync(f.path, `${jsonLine('n1', 'R'.repeat(oldOffset + 40))}${jsonLine('n2')}`)
    expect(fs.statSync(f.path).size).toBeGreaterThan(oldOffset)
    const inc = f.poll('truncated', ['n1', 'n2'])
    expect(inc.items.some((entry) => entry.text.includes('stale'))).toBe(false)
    fs.appendFileSync(f.path, jsonLine('n3'))
    f.poll(undefined, ['n3'])
    const g = setup(jsonLine('a', 'AAAA'), 'same.jsonl')
    g.poll(undefined, ['a'])
    const size = fs.statSync(g.path).size
    fs.writeFileSync(g.path, jsonLine('b', 'BBBB'))
    expect(fs.statSync(g.path).size).toBe(size)
    bumpMtime(g.path)
    g.poll('truncated', ['b'])
    fsHooks.openedPaths = []
    bumpMtime(g.path, 10_000)
    g.poll(undefined, [])
    expect(opensOf(g.path)).toBe(1)
    g.idle()
  })

  it('handles an observed delete and a delete+recreate between polls as one compact reset', () => {
    const seen = setup(`${jsonLine('a')}${jsonLine('b')}`, 'seen.jsonl')
    seen.poll(undefined, ['a', 'b'])
    const offset = seen.tailer.currentOffset
    const pin = pinAndRemove(seen.path)
    fsHooks.openedPaths = []
    expectPoll(seen.tailer, undefined, [])
    expect(opensOf(seen.path)).toBe(0)
    expect(seen.tailer.currentOffset).toBe(offset)
    fs.writeFileSync(seen.path, jsonLine('c'))
    fs.rmSync(pin)
    seen.poll('compact', ['c'])
    seen.idle()
    const raced = setup(jsonLine('a'), 'raced.jsonl')
    raced.poll(undefined, ['a'])
    const racedPin = pinAndRemove(raced.path)
    fs.writeFileSync(raced.path, jsonLine('b'))
    fs.rmSync(racedPin)
    raced.poll('compact', ['b'])
    raced.idle()
  })

  it.each([0n, 777n])('falls back to anchor when inode is unreliable (ino=%s)', (ino) => {
    fsHooks.statOverride = { dev: 42n, ino }
    const f = setup(jsonLine('a', 'A'.repeat(5000)), 't.jsonl', { dev: 42, ino: Number(ino) })
    f.poll(undefined, ['a'])
    fs.appendFileSync(f.path, jsonLine('b'))
    f.poll(undefined, ['b'])
    const pin = pinAndRemove(f.path)
    fs.writeFileSync(f.path, `${jsonLine('x', 'B'.repeat(5000))}${jsonLine('y')}${jsonLine('z')}`)
    fs.rmSync(pin)
    f.poll('truncated', ['x', 'y', 'z'])
  })

  it.each(INO_PAIRS)('large ino > 2^53 (%s -> %s)', (from, to) => {
    expect(Number(from)).toBe(Number(to))
    overrideIno(from)
    const f = setup(jsonLine('a'), 't.jsonl', { ino: Number(from) })
    f.poll(undefined, ['a'])
    f.idle()
    atomicReplace(f.path, jsonLine('a'))
    overrideIno(to)
    f.poll('compact', ['a'])
    f.idle()
  })

  it('handles replacement and deletion between statSync and openSync (TOCTOU)', () => {
    const swapped = setup(`${jsonLine('old1')}${jsonLine('old2')}`, 's.jsonl')
    swapped.poll(undefined, ['old1', 'old2'])
    fs.appendFileSync(swapped.path, jsonLine('old3'))
    const replacement = jsonLine('new1', 'N'.repeat(swapped.tailer.currentOffset + 60))
    fs.writeFileSync(`${swapped.path}.next`, replacement)
    onOpenOnce(swapped.path, () => fs.renameSync(`${swapped.path}.next`, swapped.path))
    swapped.poll('compact', ['new1'])
    expect(fsHooks.onOpen).toBeNull()
    expect(swapped.tailer.currentOffset).toBe(Buffer.byteLength(replacement))
    swapped.idle()
    const vanished = setup(jsonLine('a'), 'v.jsonl')
    vanished.poll(undefined, ['a'])
    const oldOffset = vanished.tailer.currentOffset
    atomicReplace(vanished.path, jsonLine('b'))
    onOpenOnce(vanished.path, () => fs.rmSync(vanished.path))
    expectPoll(vanished.tailer, undefined, [])
    expect(fsHooks.onOpen).toBeNull()
    expect(vanished.tailer.currentOffset).toBe(oldOffset)
    fs.writeFileSync(vanished.path, jsonLine('c'))
    vanished.poll('compact', ['c'])
    vanished.idle()
  })

  it('tails doc-mode transcripts (sqlite + wal, and .json parseDocument)', () => {
    const dbPath = join(root, 'chat.db')
    fs.writeFileSync(dbPath, 'sqlite-v1')
    const readDoc = vi.fn<() => ParsedChatItem[]>(() => [item('d1', 'hello')])
    const dbTailer = new TranscriptTailer(makeFile(dbPath), parser, 0, readDoc)
    expectPoll(dbTailer, undefined, ['d1'])
    for (let i = 0; i < 2; i += 1) expectPoll(dbTailer, undefined, [])
    expect(readDoc).toHaveBeenCalledTimes(1)
    readDoc.mockReturnValue([item('d1', 'hello'), item('d2', 'world')])
    fs.writeFileSync(`${dbPath}-wal`, 'wal-1')
    expectPoll(dbTailer, undefined, ['d2'])
    expect(readDoc).toHaveBeenCalledTimes(2)
    readDoc.mockReturnValue([item('d1', 'hello'), item('d2', 'world'), item('d3', 'swapped')])
    overrideIno(fs.statSync(dbPath, { bigint: true }).ino + 1n)
    expectPoll(dbTailer, 'compact', ['d1', 'd2', 'd3'])
    expectPoll(dbTailer, undefined, [])
    expect(readDoc).toHaveBeenCalledTimes(3)
    readDoc.mockReturnValueOnce([])
    readDoc.mockReturnValue([item('d4', 'after-transient-empty')])
    overrideIno(fs.statSync(dbPath, { bigint: true }).ino + 1n)
    expectPoll(dbTailer, 'compact', [])
    expectPoll(dbTailer, undefined, ['d4'])
    expectPoll(dbTailer, undefined, [])
    expect(readDoc).toHaveBeenCalledTimes(5)
    expect(fsHooks.opens).toBe(0)
    fsHooks.statOverride = null
    const jp = join(root, 'session.json')
    const g1 = { id: 'g1', text: 'hi' }
    const writeDoc = (msgs: object[]) => fs.writeFileSync(jp, JSON.stringify({ messages: msgs }))
    writeDoc([g1])
    const parseDocument = vi.fn((text: string): ParsedChatItem[] => {
      const doc = JSON.parse(text) as { messages: Array<{ id: string; text: string }> }
      return doc.messages.map((msg) => item(msg.id, msg.text))
    })
    const docParser: ChatBrandParser = { parseLine: () => [], parseDocument }
    const jsonTailer = new TranscriptTailer(makeFile(jp), docParser, 0)
    expectPoll(jsonTailer, undefined, ['g1'])
    expectPoll(jsonTailer, undefined, [])
    expect(parseDocument).toHaveBeenCalledTimes(1)
    writeDoc([g1, { id: 'g2', text: 'there' }])
    expectPoll(jsonTailer, undefined, ['g2'])
    atomicReplace(jp, JSON.stringify({ messages: [{ id: 'g3', text: 'replaced' }] }))
    expectPoll(jsonTailer, 'compact', ['g3'])
    expectPoll(jsonTailer, undefined, [])
    expect(parseDocument).toHaveBeenCalledTimes(3)
    expect(fsHooks.opens).toBe(3)
  })
})
