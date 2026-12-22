import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSegmentCursor,
  readSegmentCursorWindow,
} from '../../src/kernel/chat-history-cursor.ts'
import { parseCodexLine } from '../../src/kernel/chat-parser-codex.ts'
import {
  capField,
  createChatParser,
  GEMINI_DOC_WINDOW_BYTES,
} from '../../src/kernel/chat-parsers.ts'
import { readGeminiDocumentWindow, TranscriptTailer } from '../../src/kernel/chat-tailer.ts'
import { buildChatTurns } from '../../src/renderer/src/components/chat/chat-turns.ts'
import type { ChatSessionSegment, ChatTimelineItem } from '../../src/shared/chat-types.ts'

const dirs: string[] = []
const fixture = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-chat-remaining-'))
  dirs.push(dir)
  return join(dir, name)
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const fileInfo = (path: string) => ({ path, realPath: path, stat: statSync(path) })
const segment = (brand: string) =>
  ({ id: 's', preset_id: brand, session_id: 'test' }) as ChatSessionSegment
const line = (type: string, payload: unknown) => JSON.stringify({ type, payload })
const completion = (text: string) =>
  line('event_msg', { type: 'task_complete', last_agent_message: text })
const response = (id: string, text: string, phase?: string) =>
  line('response_item', {
    type: 'message',
    role: 'assistant',
    id,
    content: [{ type: 'output_text', text }],
    phase,
  })

describe('complete assistant answers', () => {
  it('keeps the actual completion text even when the previous message was commentary or missing', () => {
    const parse = parseCodexLine()
    expect(parse(completion('first'))[0]).toMatchObject({
      kind: 'assistant',
      text: 'first',
      turnRole: 'final',
    })
    const process = parse(response('m1', 'checking', 'commentary'))[0]
    const final = parse(completion('result'))[0]
    expect(process?.turnRole).toBe('process')
    expect(final).toMatchObject({ kind: 'assistant', text: 'result', turnRole: 'final' })
    expect(process?.sourceId).not.toBe(final?.sourceId)
  })
  it('only pairs mirrors from opposite streams and the same role, preserving final metadata', () => {
    const parse = parseCodexLine()
    expect(parse(line('event_msg', { type: 'user_message', message: 'yes' }))).toHaveLength(1)
    const answer = parse(line('event_msg', { type: 'agent_message', message: 'yes' }))
    expect(answer[0]?.kind).toBe('assistant')
    expect(parse(response('answer', 'yes', 'final_answer'))[0]).toMatchObject({
      sourceId: answer[0]!.sourceId,
      turnRole: 'final',
    })
    expect(parse(response('answer-2', 'yes', 'final_answer'))[0]?.sourceId).toBe('answer-2')
    expect(parse(response('answer-3', 'yes', 'final_answer'))[0]?.sourceId).toBe('answer-3')
  })
  it('uses the same reply id when completion arrives after history hydration', () => {
    const path = fixture('codex.jsonl')
    writeFileSync(path, `${response('msg', 'end')}\n`)
    const cursor = createSegmentCursor(segment('codex'), fileInfo(path))
    const initial = readSegmentCursorWindow(cursor, 50)
    expect(initial[0]?.sourceId).toBe('msg')
    const tailer = new TranscriptTailer(fileInfo(path), cursor.liveParser!, cursor.readUpToOffset)
    appendFileSync(path, `${completion('end')}\n`)
    expect(tailer.readIncrement().items[0]).toMatchObject({ sourceId: 'msg', turnRole: 'final' })
    tailer.close()
  })
  it('displays a valid final JSON object once even when its newline is delayed', () => {
    const path = fixture('quiet.jsonl')
    writeFileSync(path, '')
    const tailer = new TranscriptTailer(fileInfo(path), createChatParser('claude'), 0)
    appendFileSync(
      path,
      JSON.stringify({
        type: 'assistant',
        uuid: 'a',
        message: { content: '完整答复', stop_reason: 'end_turn' },
      })
    )
    expect(tailer.readIncrement().items).toEqual([])
    expect(tailer.readIncrement().items[0]).toMatchObject({ turnRole: 'final', text: '完整答复' })
    appendFileSync(path, '\n')
    expect(tailer.readIncrement().items).toEqual([])
    tailer.close()
  })
  it('keeps the closing words of a long multi-byte answer within the existing cap', () => {
    const summary = capField(`开始${'雪'.repeat(23000)}最后一步完成`)
    expect(summary.truncated).toBe(true)
    expect(summary.text.startsWith('开始')).toBe(true)
    expect(summary.text.endsWith('最后一步完成')).toBe(true)
    expect(summary.text).not.toContain('�')
  })
  it('never hides the tail of a settled reply inside the work disclosure', () => {
    const items = [
      { id: 'a', segment_id: 's', seq: 1, kind: 'thinking', text: 'working' },
      { id: 'b', segment_id: 's', seq: 2, kind: 'assistant', text: 'answer', turn_role: 'process' },
    ] as ChatTimelineItem[]
    const tail = buildChatTurns(items)[0]?.blocks.at(-1)
    expect(tail).toMatchObject({
      kind: 'entry',
      entry: { kind: 'item', item: { id: 'b', text: 'answer' } },
    })
  })
})

describe('document history paging', () => {
  it('reads a large JSON document across escaped delimiters, nested parts and multibyte text', () => {
    const path = fixture('session.json')
    const messages = [
      { type: 'user', content: [{ text: '问题' }] },
      {
        type: 'model',
        content: '进度',
        toolCalls: [
          { name: 'read', args: { large: '雪'.repeat(Math.ceil(GEMINI_DOC_WINDOW_BYTES / 3)) } },
        ],
      },
      {
        type: 'model',
        content: { parts: [{ text: '这里有括号 }] 和 "引号"' }, { text: '尾部答案' }] },
      },
    ]
    writeFileSync(path, JSON.stringify({ messages }))
    const items = readGeminiDocumentWindow(path, createChatParser('gemini'))
    expect(items[0]?.text).toBe('问题')
    expect(items.at(-1)).toMatchObject({
      text: '这里有括号 }] 和 "引号"\n尾部答案',
      turnRole: 'final',
    })
  })
  it('preserves the newest document page while backfilling older records and live appends', () => {
    const path = fixture('session.json')
    const write = (length: number) =>
      writeFileSync(
        path,
        JSON.stringify({
          messages: Array.from({ length }, (_, i) => ({
            type: 'user',
            id: `m${i}`,
            content: `line ${i}`,
          })),
        })
      )
    write(305)
    const cursor = createSegmentCursor(segment('gemini'), fileInfo(path))
    const page = readSegmentCursorWindow(cursor, 50)
    const tailer = new TranscriptTailer(
      fileInfo(path),
      createChatParser('gemini'),
      0,
      cursor.readDoc,
      cursor.docItems
    )
    expect(tailer.readIncrement().items).toEqual([])
    write(306)
    expect(tailer.readIncrement().items.map((item) => item.text)).toEqual(['line 305'])
    while (!cursor.reachedStart) page.unshift(...readSegmentCursorWindow(cursor, 50))
    expect(page.map((item) => item.text)).toEqual(
      Array.from({ length: 305 }, (_, i) => `line ${i}`)
    )
    tailer.close()
  })
  it('pages SQLite from its newest rows and keeps earlier boundaries stable across a burst', () => {
    const path = fixture('session.db')
    const db = new DatabaseSync(path)
    try {
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_payload TEXT)')
      const insert = db.prepare('INSERT INTO steps VALUES (?,?)')
      const add = (start: number, end: number) => {
        db.exec('BEGIN')
        for (let i = start; i < end; i++)
          insert.run(i, JSON.stringify({ type: 'PLANNER_RESPONSE', content: `answer ${i}` }))
        db.exec('COMMIT')
      }
      add(0, 10020)
      const cursor = createSegmentCursor(segment('agy'), fileInfo(path))
      const page = readSegmentCursorWindow(cursor, 50)
      expect(page.at(-1)?.text).toBe('answer 10019')
      const tailer = new TranscriptTailer(
        fileInfo(path),
        createChatParser('agy'),
        0,
        cursor.readDoc,
        cursor.docItems
      )
      expect(tailer.readIncrement().items).toEqual([])
      add(10020, 10420)
      const delta = tailer.readIncrement()
      expect(delta.items.map((i) => i.text)).toEqual(
        Array.from({ length: 400 }, (_, i) => `answer ${i + 10020}`)
      )
      while (!cursor.reachedStart) page.unshift(...readSegmentCursorWindow(cursor, 50))
      expect(page.map((i) => i.text)).toEqual(
        Array.from({ length: 10020 }, (_, i) => `answer ${i}`)
      )
      tailer.close()
    } finally {
      db.close()
    }
  })
})

it('retains the public reply when an image makes its JSONL record too large', () => {
  const path = fixture('with-media.jsonl')
  const answer = line('response_item', {
    id: 'public',
    type: 'message',
    role: 'assistant',
    phase: 'final_answer',
    content: [
      { type: 'output_image', image_url: `data:image/png;base64,${'X'.repeat(600000)}` },
      { type: 'output_text', text: 'release complete' },
    ],
  })
  writeFileSync(path, `${answer}\n`)
  const cursor = createSegmentCursor(segment('codex'), fileInfo(path))
  const items = readSegmentCursorWindow(cursor, 50)
  expect(items).toHaveLength(1)
  expect(items[0]).toMatchObject({ kind: 'assistant', text: 'release complete', turnRole: 'final' })
})

it('loads all OpenCode pages with tied timestamps, ordered text and no cross-session parts', () => {
  const path = fixture('opencode.db')
  const db = new DatabaseSync(path)
  try {
    db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);
   CREATE TABLE part (id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,time_created INTEGER,data TEXT);`)
    const insert = db.prepare('INSERT INTO message VALUES (?,?,1,?)')
    const insertPart = db.prepare('INSERT INTO part VALUES (?,?,?,1,?)')
    db.exec('BEGIN')
    for (let i = 0; i < 5020; i++) {
      insert.run(`m${i}`, 'test', JSON.stringify({ role: 'assistant', time: { completed: 1000 } }))
      insertPart.run(`p${i}`, `m${i}`, 'test', JSON.stringify({ type: 'text', text: `reply ${i}` }))
    }
    insertPart.run(
      'different-session',
      'm5019',
      'unrelated',
      JSON.stringify({ type: 'text', text: 'unrelated text' })
    )
    db.exec('COMMIT')
    const cursor = createSegmentCursor(segment('opencode'), fileInfo(path))
    const items = readSegmentCursorWindow(cursor, 50)
    expect(items.at(-1)).toMatchObject({ text: 'reply 5019', turnRole: 'final' })
    while (!cursor.reachedStart) items.unshift(...readSegmentCursorWindow(cursor, 50))
    expect(items.map((i) => i.text)).toEqual(Array.from({ length: 5020 }, (_, i) => `reply ${i}`))
  } finally {
    db.close()
  }
})
