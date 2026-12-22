import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { READ_WINDOW_BYTES } from '../../src/kernel/chat-parser-utils.ts'
import { readHandoffSqlite } from '../../src/kernel/handoff-sqlite.ts'
import { extractTranscriptDigest } from '../../src/kernel/handoff-transcript.ts'

const sessionId = 'ses_target'
const agyId = '11111111-2222-4333-8444-555555555555'
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'studio-handoff-sqlite-'))
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

const fixture = (name: string, seed: (db: DatabaseSync) => void): string => {
  const file = join(dir, name)
  const db = new DatabaseSync(file)
  try {
    db.exec('BEGIN')
    seed(db)
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  return file
}

const openCodeTables = (db: DatabaseSync, v2 = false) => {
  const msgTable = v2 ? 'session_message' : 'message'
  const partTable = v2 ? 'session_part' : 'part'
  db.exec(`
    CREATE TABLE ${msgTable} (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE ${partTable} (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
  `)
  const addMessage = db.prepare(`INSERT INTO ${msgTable} VALUES (?, ?, ?, ?)`)
  const addPart = db.prepare(`INSERT INTO ${partTable} VALUES (?, ?, ?, ?, ?)`)
  let nextId = 0
  return {
    message: (id: string, time: number, data: object, session = sessionId) =>
      addMessage.run(id, session, time, JSON.stringify(data)),
    part: (id: string, time: number, data: object, session = sessionId) =>
      addPart.run(`part-${nextId++}`, id, session, time, JSON.stringify(data)),
  }
}

describe('OpenCode native handoff evidence', () => {
  it.each([
    'v1',
    'v2',
  ])('keeps the initial goal and newest final in a long %s session', (version) => {
    const file = fixture('opencode.db', (db) => {
      if (version === 'v2') openCodeTables(db).message('old', 1, { role: 'user' }, 'other')
      const { message, part } = openCodeTables(db, version === 'v2')
      // Neither rowid alone nor the latest chat page contains the correct pair of endpoints.
      message('last', 3, { role: 'assistant', time: { completed: 4 } })
      part('last', 3, { type: 'text', text: 'Released the fix' })
      message('first', 1, { role: 'user', content: 'obsolete inline copy' })
      part('first', 1, { type: 'text', text: 'Fix the release' })
      for (let i = 0; i < 500; i++) {
        message(`m${i}`, 2, { role: 'assistant' })
        part(`m${i}`, 2, { type: 'text', text: `update ${i}` })
      }
      message('other', 4, { role: 'user', text: 'wrong session' }, 'other')
      part('last', 5, { type: 'text', text: 'wrong part session' }, 'other')
    })
    const before = statSync(file).mtimeMs
    const { items, sampled } = readHandoffSqlite(file, 'opencode', sessionId)
    expect(sampled).toBe(true)
    expect(items.length).toBeLessThan(502)
    expect(items[0]).toMatchObject({ kind: 'user', text: 'Fix the release' })
    expect(items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'Released the fix',
      turnRole: 'final',
    })
    const updates = items.slice(1, -1).map((item) => Number(item.text.split(' ')[1]))
    expect(updates).toEqual([...new Set(updates)].sort((a, b) => a - b))
    expect(updates).toContain(499)
    expect(JSON.stringify(items)).not.toMatch(/wrong|obsolete/)
    const digest = extractTranscriptDigest({
      brand: 'opencode',
      sessionId,
      transcriptPaths: [file],
    })
    expect(digest.turns[0]).toMatchObject({ kind: 'user', text: 'Fix the release' })
    expect(digest.turns.at(-1)).toMatchObject({ kind: 'final', text: 'Released the fix' })
    expect(digest.sampled).toBe(true)
    expect(statSync(file).mtimeMs).toBe(before)
    expect(readHandoffSqlite(file, 'opencode', '').items).toEqual([])
  })

  it('keeps team attribution and ordered public parts without exposing hidden fields or roles', () => {
    const file = fixture('opencode.db', (db) => {
      const { message, part } = openCodeTables(db)
      message('goal', 1, { role: 'user' })
      part('goal', 1, {
        type: 'text',
        text: '<studio-message from="Lead" kind="send">Verify the patch</studio-message>',
      })
      message('tool', 2, { role: 'tool' })
      part('tool', 2, { type: 'text', text: 'private tool message' })
      message('thought', 2, { role: 'assistant', type: 'reasoning' })
      part('thought', 2, { type: 'text', text: 'private thought message' })
      message('a', 3, { role: 'assistant' })
      for (const hidden of [
        { type: 'reasoning', text: 'private reasoning' },
        { type: 'tool', state: { status: 'completed', output: 'private result' } },
        { type: 'text', ignored: true, text: 'ignored' },
        { type: 'text', synthetic: true, text: 'synthetic' },
        { type: 'text', thought: true, text: 'thought' },
        { type: 'file', filename: 'private file' },
      ]) {
        part('a', 3, hidden)
      }
      part('a', 5, { type: 'text', text: 'All green' })
      part('a', 4, { type: 'text', text: 'Running tests' })
      part('a', 6, { type: 'step-finish' })
    })
    const digest = extractTranscriptDigest({
      brand: 'opencode',
      sessionId,
      transcriptPaths: [file],
    })
    expect(digest.sampled).toBe(false)
    expect(digest.turns).toMatchObject([
      { kind: 'send', from: 'Lead', text: 'Verify the patch' },
      { kind: 'progress', text: 'Running tests' },
      { kind: 'final', text: 'All green' },
    ])
    expect(digest.recentUserPrompts).toEqual([])
    expect(JSON.stringify(readHandoffSqlite(file, 'opencode', sessionId))).not.toContain('private')
  })

  it('reads legacy message.data without a part table or message ID and ignores malformed data', () => {
    const file = fixture('legacy.sqlite', (db) => {
      db.exec('CREATE TABLE message (session_id TEXT, time_created INTEGER, data TEXT)')
      const add = db.prepare('INSERT INTO message VALUES (?, ?, ?)')
      add.run(sessionId, 1, JSON.stringify({ role: 'user', content: 'Original request' }))
      add.run(sessionId, 2, '{unfinished')
      add.run(sessionId, 3, JSON.stringify({ role: 'system', text: 'system instruction' }))
      add.run(
        sessionId,
        4,
        JSON.stringify({
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'private' },
            { type: 'tool_result', text: 'tool output' },
            { type: 'text', text: 'Public result' },
          ],
        })
      )
      add.run(sessionId, 5, JSON.stringify({ role: 'user', text: 'Latest instruction' }))
      add.run('other', 6, JSON.stringify({ role: 'user', text: 'other session' }))
    })
    const page = readHandoffSqlite(file, 'opencode', sessionId)
    expect(page.sampled).toBe(false)
    expect(page.items.map((item) => item.text)).toEqual([
      'Original request',
      'Public result',
      'Latest instruction',
    ])
  })

  it('bounds a single message with many parts and accepts older parts without session_id', () => {
    const file = fixture('parts.db', (db) => {
      db.exec(`
        CREATE TABLE message (id TEXT, session_id TEXT, data TEXT);
        CREATE TABLE part (message_id TEXT, data TEXT);
      `)
      const add = db.prepare('INSERT INTO part VALUES (?, ?)')
      const addMessage = db.prepare('INSERT INTO message VALUES (?, ?, ?)')
      addMessage.run('m', sessionId, '{"role":"assistant"}')
      addMessage.run('shared', sessionId, '{"role":"user"}')
      addMessage.run('shared', 'other', '{"role":"user"}')
      add.run('shared', '{"type":"text","text":"ambiguous session"}')
      for (let i = 0; i < 1000; i++) add.run('m', JSON.stringify({ type: 'text', text: String(i) }))
      add.run('unrelated', '{"type":"text","text":"other message"}')
    })
    const { sampled, items } = readHandoffSqlite(file, 'opencode', sessionId)
    expect(sampled).toBe(true)
    expect(items.length).toBeLessThan(1000)
    expect(items[0]?.text).toBe('0')
    expect(items.at(-1)?.text).toBe('999')
    expect(items.some((item) => item.text === 'ambiguous session')).toBe(false)
  })

  it('skips oversized messages and parts without dropping adjacent WAL-only text', () => {
    const file = join(dir, 'wal.db')
    const writer = new DatabaseSync(file)
    try {
      writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
      const { message, part } = openCodeTables(writer)
      writer.prepare("INSERT INTO message VALUES ('big', ?, 2, zeroblob(2000000))").run(sessionId)
      expect(readHandoffSqlite(file, 'opencode', sessionId)).toEqual({ items: [], sampled: true })
      message('goal', 1, { role: 'user' })
      part('goal', 1, { type: 'text', text: 'Early goal' })
      message('answer', 3, { role: 'assistant' })
      part('answer', 3, { type: 'text', text: 'oversized'.repeat(100000) })
      part('answer', 4, { type: 'text', text: 'Latest reply' })
      const { items, sampled } = readHandoffSqlite(file, 'opencode', sessionId)
      expect(items.map((item) => item.text)).toEqual(['Early goal', 'Latest reply'])
      expect(sampled).toBe(true)
    } finally {
      writer.close()
    }
  })
})

// The fixture uses short protobuf length-delimited fields (single-byte lengths).
const field = (tag: number, value: string | Buffer): Buffer => {
  const data = Buffer.from(value)
  const key = tag * 8 + 2
  const prefix = key < 128 ? [key] : [(key & 127) | 128, key >> 7]
  return Buffer.concat([Buffer.from([...prefix, data.length]), data])
}

describe('AGY native handoff evidence', () => {
  it('decodes public protobuf text from the first and last steps, excluding tool output and thoughts', () => {
    const file = fixture(`${agyId}.db`, (db) => {
      db.exec(
        'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)'
      )
      const add = db.prepare('INSERT INTO steps VALUES (?, ?, 3, ?)')
      add.run(0, 14, field(19, field(2, '<USER_REQUEST>Original goal</USER_REQUEST>')))
      for (let i = 1; i < 400; i++) {
        add.run(i, 132, field(140, field(3, 'private tool result')))
      }
      add.run(
        400,
        15,
        field(20, Buffer.concat([field(3, 'private reasoning'), field(1, 'Shipped')]))
      )
    })
    const { items, sampled } = readHandoffSqlite(file, 'agy', agyId)
    expect(sampled).toBe(true)
    expect(items).toMatchObject([
      { kind: 'user', text: 'Original goal' },
      { kind: 'assistant', text: 'Shipped', turnRole: 'final' },
    ])
    expect(JSON.stringify(items)).not.toContain('private')
  })

  it('scopes AGY JSON records and skips oversized or private steps', () => {
    const file = fixture('steps.sqlite3', (db) => {
      db.exec('CREATE TABLE steps (session_id TEXT, idx INTEGER, step_payload BLOB)')
      const add = db.prepare('INSERT INTO steps VALUES (?, ?, ?)')
      add.run(
        agyId,
        4,
        Buffer.from(
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            response: 'Ready',
            thinking: 'private',
          })
        )
      )
      add.run(agyId, 1, JSON.stringify({ type: 'USER_INPUT', content: 'Build it' }))
      add.run(
        agyId,
        2,
        JSON.stringify({ type: 'TOOL_RESULT', content: 'result', thinking: 'private' })
      )
      add.run(agyId, 3, JSON.stringify({ role: 'assistant', content: 'x'.repeat(600000) }))
      add.run(
        agyId,
        5,
        JSON.stringify({
          type: 'USER_INPUT',
          userInput: {
            items: [
              { text: 'One more check' },
              { type: 'tool_result', text: 'tool output' },
              { type: 'reasoning', text: 'private thought' },
            ],
          },
        })
      )
      add.run('other', 5, JSON.stringify({ role: 'user', text: 'wrong conversation' }))
    })
    const { items, sampled } = readHandoffSqlite(file, 'agy', agyId)
    expect(items.map((item) => item.text)).toEqual(['Build it', 'Ready', 'One more check'])
    expect(sampled).toBe(true)
    expect(readHandoffSqlite(file, 'agy', '').items).toEqual([])
  })

  it('spends a bounded byte budget on both ends of a conversation even below the row limit', () => {
    const file = fixture('conversation.db', (db) => {
      db.exec(
        'CREATE TABLE conversation_steps (conversation_id TEXT, created_at INTEGER, role TEXT, content TEXT)'
      )
      const add = db.prepare('INSERT INTO conversation_steps VALUES (?, ?, ?, ?)')
      add.run(agyId, 1, 'user', 'First request')
      for (let i = 2; i < 120; i++) add.run(agyId, i, 'assistant', 'x'.repeat(24000))
      add.run(agyId, 120, 'assistant', 'Last response')
      add.run('other', 121, 'user', 'Wrong conversation')
    })
    const { items, sampled } = readHandoffSqlite(file, 'agy', agyId)
    expect(sampled).toBe(true)
    expect(items[0]?.text).toBe('First request')
    expect(items.at(-1)?.text).toBe('Last response')
    expect(items.reduce((n, item) => n + Buffer.byteLength(item.text), 0)).toBeLessThanOrEqual(
      READ_WINDOW_BYTES
    )
  })

  it('falls through missing, corrupt and locked databases to a readable companion', () => {
    const missing = join(dir, 'missing.db')
    const corrupt = join(dir, 'bad.db')
    writeFileSync(corrupt, 'not SQLite')
    const locked = join(dir, 'busy.db')
    const companion = join(dir, 'transcript.jsonl')
    writeFileSync(companion, JSON.stringify({ type: 'USER_INPUT', content: 'Companion goal' }))
    const writer = new DatabaseSync(locked)
    try {
      writer.exec(
        "CREATE TABLE steps (role TEXT, content TEXT); INSERT INTO steps VALUES ('user', 'locked'); BEGIN EXCLUSIVE"
      )
      for (const file of [missing, corrupt, locked]) {
        expect(readHandoffSqlite(file, 'agy', agyId).items).toEqual([])
        const digest = extractTranscriptDigest({
          brand: 'agy',
          sessionId: agyId,
          transcriptPaths: [file, companion],
        })
        expect(digest.sourceFile).toBe(companion)
        expect(digest.recentUserPrompts).toEqual(['Companion goal'])
      }
      expect(existsSync(missing)).toBe(false)
    } finally {
      writer.close()
    }
  })
})
