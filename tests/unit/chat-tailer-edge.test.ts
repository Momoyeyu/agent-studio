import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type ChatBrandParser,
  MAX_PARTIAL_BYTES,
  READ_WINDOW_BYTES,
  safeJsonParse,
} from '../../src/kernel/chat-parsers.ts'
import { readJsonlWindowBackwards, TranscriptTailer } from '../../src/kernel/chat-tailer.ts'

const item = (sourceId: string, text = sourceId) => ({
  sourceId,
  kind: 'user' as const,
  created_at: null,
  text,
})
const makeParser = (raw?: string[]): ChatBrandParser => ({
  parseLine: (line) => {
    raw?.push(line)
    const o = safeJsonParse(line)
    return typeof o?.id === 'string' && typeof o.text === 'string' ? [item(o.id, o.text)] : []
  },
})
const parser = makeParser()
const jsonLine = (id: string, text = id): string => `${JSON.stringify({ id, text })}\n`
const ids = (inc: { items: Array<{ sourceId: string }> }): string[] =>
  inc.items.map((entry) => entry.sourceId)
const bumpMtime = (path: string, deltaMs = 5000) => {
  const next = new Date(Math.max(Date.now(), fs.statSync(path).mtimeMs) + deltaMs)
  fs.utimesSync(path, next, next)
}

describe('TranscriptTailer edge cases', () => {
  let root = ''
  beforeEach(() => {
    root = fs.mkdtempSync(join(tmpdir(), 'studio-tailer-edge-'))
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  const open = (
    content: string | Buffer,
    startOffset = 0,
    lineParser = parser,
    name = 't.jsonl'
  ) => {
    const path = join(root, name)
    fs.writeFileSync(path, content)
    const file = { path, realPath: path, stat: fs.statSync(path) }
    return { path, tailer: new TranscriptTailer(file, lineParser, startOffset) }
  }

  it('seeds the anchor when attached at EOF (startOffset > 0) and detects later rewrites', () => {
    const initial = jsonLine('a', 'AAAA')
    const { path, tailer } = open(initial, Buffer.byteLength(initial))
    expect(tailer.readIncrement()).toEqual({ items: [] })
    expect(tailer.readIncrement()).toEqual({ items: [] })

    fs.appendFileSync(path, jsonLine('b', 'BBBB'))
    expect(ids(tailer.readIncrement())).toEqual(['b'])

    const size = fs.statSync(path).size
    fs.writeFileSync(path, jsonLine('x', 'XXXX') + jsonLine('y', 'YYYY'))
    expect(fs.statSync(path).size).toBe(size)
    bumpMtime(path)
    const inc = tailer.readIncrement()
    expect(inc.reset).toBe('truncated')
    expect(ids(inc)).toEqual(['x', 'y'])
  })

  it('decodes complete UTF-8 records across every byte boundary', () => {
    const line = Buffer.from(jsonLine('unicode', '中文🙂'))
    for (let cut = 1; cut < line.length; cut += 1) {
      const { path, tailer } = open('', 0, parser, `split-${cut}.jsonl`)
      fs.appendFileSync(path, line.subarray(0, cut))
      expect(tailer.readIncrement().items).toEqual([])
      fs.appendFileSync(path, line.subarray(cut))
      expect(tailer.readIncrement().items).toEqual([item('unicode', '中文🙂')])
      expect(tailer.readIncrement().items).toEqual([])
    }
  })

  it('completes an unfinished UTF-8 record that predates the first subscription', () => {
    const line = Buffer.from(jsonLine('unicode', '中文🙂'))
    const cut = line.indexOf(Buffer.from('中')) + 1
    const initial = Buffer.concat([Buffer.from(jsonLine('before')), line.subarray(0, cut)])
    const { path, tailer } = open(initial, initial.length)
    expect(ids({ items: readJsonlWindowBackwards(path, initial.length, parser).items })).toEqual([
      'before',
    ])
    expect(tailer.readIncrement().items).toEqual([])
    fs.appendFileSync(path, line.subarray(cut))
    expect(tailer.readIncrement().items).toEqual([item('unicode', '中文🙂')])
  })

  it('does not replay a valid unterminated history record when its newline arrives', () => {
    const initial = jsonLine('already', '中文').trimEnd()
    const { path, tailer } = open(initial, Buffer.byteLength(initial))
    expect(readJsonlWindowBackwards(path, Buffer.byteLength(initial), parser).items).toEqual([
      item('already', '中文'),
    ])
    expect(tailer.readIncrement().items).toEqual([])
    fs.appendFileSync(path, `\n${jsonLine('next')}`)
    expect(ids(tailer.readIncrement())).toEqual(['next'])
  })

  it('bounds unfinished lines before and after attachment and resumes on the next newline', () => {
    const partial = `{"id":"large","text":"${'中'.repeat(MAX_PARTIAL_BYTES)}`
    for (const initialOffset of [0, Buffer.byteLength(partial)]) {
      const { path, tailer } = open(partial, initialOffset, parser, `large-${initialOffset}.jsonl`)
      expect(tailer.readIncrement().items).toEqual([])
      fs.appendFileSync(path, `"}\n${jsonLine('next')}`)
      expect(ids(tailer.readIncrement())).toEqual(['next'])
      expect(tailer.currentOffset).toBe(fs.statSync(path).size)
    }
  })

  it('detects a same-size in-place rewrite even when mtime is restored via utimesSync', () => {
    const fixed = new Date('2026-12-14T10:00:00.000Z')
    const { path, tailer } = open(jsonLine('a', 'AAAA'))
    fs.utimesSync(path, fixed, fixed)
    expect(ids(tailer.readIncrement())).toEqual(['a'])
    const before = fs.statSync(path, { bigint: true })

    fs.writeFileSync(path, jsonLine('b', 'BBBB'))
    // Coarse kernel ctime ticks (e.g. Linux jiffies) may need a nudge to advance.
    const deadline = Date.now() + 500
    do {
      fs.utimesSync(path, fixed, fixed)
    } while (
      fs.statSync(path, { bigint: true }).ctimeNs === before.ctimeNs &&
      Date.now() < deadline
    )
    const after = fs.statSync(path, { bigint: true })
    expect(after.size).toBe(before.size)
    expect(after.mtimeNs).toBe(before.mtimeNs)
    expect(after.ctimeNs).not.toBe(before.ctimeNs)

    const inc = tailer.readIncrement()
    expect(inc.reset).toBe('truncated')
    expect(ids(inc)).toEqual(['b'])
  })

  it('resets cleanly to an empty file on compact and truncate, then reads new growth', () => {
    const { path, tailer } = open(jsonLine('a'))
    expect(ids(tailer.readIncrement())).toEqual(['a'])

    fs.writeFileSync(`${path}.tmp`, '')
    fs.renameSync(`${path}.tmp`, path)
    expect(tailer.readIncrement()).toEqual({ items: [], reset: 'compact' })
    expect(tailer.currentOffset).toBe(0)
    expect(tailer.readIncrement()).toEqual({ items: [] })

    fs.appendFileSync(path, jsonLine('b'))
    expect(ids(tailer.readIncrement())).toEqual(['b'])

    fs.truncateSync(path, 0)
    expect(tailer.readIncrement()).toEqual({ items: [], reset: 'truncated' })
    expect(tailer.currentOffset).toBe(0)
    expect(tailer.readIncrement()).toEqual({ items: [] })

    fs.appendFileSync(path, jsonLine('c'))
    expect(ids(tailer.readIncrement())).toEqual(['c'])
  })

  it('keeps the reset signal and sibling lines when one line throws during a reset', () => {
    const throwing: ChatBrandParser = {
      parseLine: (line) => {
        if (line.includes('"boom"')) throw new Error('parser exploded')
        return parser.parseLine(line)
      },
    }
    const { path, tailer } = open(jsonLine('old'), 0, throwing)
    expect(ids(tailer.readIncrement())).toEqual(['old'])

    fs.writeFileSync(`${path}.tmp`, jsonLine('n1') + jsonLine('boom') + jsonLine('n2'))
    fs.renameSync(`${path}.tmp`, path)
    const inc = tailer.readIncrement()
    expect(inc.reset).toBe('compact')
    expect(ids(inc)).toEqual(['n1', 'n2'])
    expect(tailer.readIncrement()).toEqual({ items: [] })
  })

  it('aligns large reset windows to newlines and drops fragments when none is within 4 KiB', () => {
    const raw: string[] = []
    const replace = (path: string, content: string) => {
      fs.writeFileSync(`${path}.tmp`, content)
      fs.renameSync(`${path}.tmp`, path)
    }
    const bulkLine = (i: number) => jsonLine(`w-${String(i).padStart(6, '0')}`, 'x'.repeat(30))
    const lineLen = bulkLine(0).length
    const count = Math.ceil((READ_WINDOW_BYTES + 32 * 1024) / lineLen)
    const a = open(jsonLine('old'), 0, makeParser(raw))
    expect(ids(a.tailer.readIncrement())).toEqual(['old'])
    raw.length = 0
    replace(a.path, Array.from({ length: count }, (_, i) => bulkLine(i)).join(''))
    const firstWhole = Math.floor((fs.statSync(a.path).size - READ_WINDOW_BYTES) / lineLen) + 1
    const inc = a.tailer.readIncrement()
    expect(inc.reset).toBe('compact')
    expect(a.tailer.currentOffset).toBe(fs.statSync(a.path).size)
    expect(inc.items).toHaveLength(count - firstWhole)
    expect(inc.items[0]?.sourceId).toBe(`w-${String(firstWhole).padStart(6, '0')}`)
    expect(raw.every((line) => line.startsWith('{"id":"w-'))).toBe(true)

    const g = open(jsonLine('old'), 0, makeParser(raw), 'giant.jsonl')
    expect(ids(g.tailer.readIncrement())).toEqual(['old'])
    raw.length = 0
    const giant = jsonLine('giant', 'G'.repeat(20_000))
    const body = jsonLine('t', 'T'.repeat(1000)).repeat(2000)
    const pad = READ_WINDOW_BYTES - 10_000 - body.length - jsonLine('last', '').length
    replace(g.path, `${jsonLine('p')}${giant}${body}${jsonLine('last', 'L'.repeat(pad))}`)
    const start = fs.statSync(g.path).size - READ_WINDOW_BYTES
    expect(jsonLine('p').length + giant.length - start).toBe(10_000)
    const dropped = g.tailer.readIncrement()
    expect(dropped.reset).toBe('compact')
    expect(g.tailer.currentOffset).toBe(fs.statSync(g.path).size)
    expect(dropped.items).toHaveLength(2001)
    expect(dropped.items.at(-1)?.sourceId).toBe('last')
    expect(raw.every((line) => line.startsWith('{"id":"'))).toBe(true)
    fs.appendFileSync(g.path, jsonLine('after'))
    expect(ids(g.tailer.readIncrement())).toEqual(['after'])
  })

  it('aligns backward history windows by raw newline bytes across split multi-byte UTF-8', () => {
    const path = join(root, 'history.jsonl')
    const lineA = jsonLine('a')
    const lineB = jsonLine('b', '中')
    const lineC = jsonLine('c')
    fs.writeFileSync(path, lineA + lineB + lineC)
    const size = fs.statSync(path).size
    const lineCStart = Buffer.byteLength(lineA + lineB)
    // Byte 41 is the second byte of '中' (0xE4 0xB8 0xAD at 40..42) inside lineB.
    const splitStart = Buffer.byteLength(lineA) + Buffer.byteLength('{"id":"b","text":"') + 1

    const win = readJsonlWindowBackwards(path, size, parser, size - splitStart)
    expect(win.windowStart).toBe(splitStart)
    expect(win.nextOffset).toBe(lineCStart)
    expect(win.reachedStart).toBe(false)
    expect(ids(win)).toEqual(['c'])

    const older = readJsonlWindowBackwards(path, win.nextOffset, parser)
    expect(older.reachedStart).toBe(true)
    expect(ids(older)).toEqual(['a', 'b'])
  })
})
