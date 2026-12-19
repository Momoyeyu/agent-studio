import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { parseAgyLine } from '../../src/kernel/chat-parser-agy.ts'
import { parserForSegment } from '../../src/kernel/chat-parsers.ts'
import { locateSegmentTranscript } from '../../src/kernel/chat-source.ts'
import { readSqliteChatDocument, sqliteHasSession } from '../../src/kernel/chat-sqlite.ts'
import { resolveDocumentReader, TranscriptTailer } from '../../src/kernel/chat-tailer.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { ensureNodeSessionSegment } from '../../src/kernel/db-session-segments.ts'

const AGY_SID = '11111111-2222-4333-8444-555555555555'
const OC_SID = 'ses_synthetic_0001'
const OTHER_SID = 'ses_synthetic_9999'

const sandboxes: string[] = []
const openDbs: StudioDb[] = []

const cleanSandbox = (dir: string): void => {
  const real = realpathSync(dir)
  if (!real.startsWith(join(realpathSync(tmpdir()), 'as-v079-')))
    throw new Error(`Unsafe rm: ${real}`)
  rmSync(real, { recursive: true, force: true })
}

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of sandboxes.splice(0)) cleanSandbox(dir)
})

const newSandbox = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `as-v079-${label}-`))
  sandboxes.push(dir)
  return dir
}

const varint = (value: number): number[] => {
  const out: number[] = []
  let v = value
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80)
    v = Math.floor(v / 128)
  }
  out.push(v)
  return out
}

const pInt = (field: number, n: number): number[] => [...varint((field << 3) | 0), ...varint(n)]
const pBytes = (field: number, bytes: Uint8Array | number[]): number[] => [
  ...varint((field << 3) | 2),
  ...varint(bytes.length),
  ...bytes,
]
const pStr = (field: number, s: string): number[] => pBytes(field, Buffer.from(s, 'utf8'))

const kv = (key: string, value: string): number[] => [...pStr(1, key), ...pStr(2, value)]

const createAgyFixture = (dbPath: string): void => {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)'
    )
    const meta = Buffer.from(pBytes(1, pInt(1, 1_765_900_000)))
    const insert = db.prepare(
      'INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)'
    )
    const userPayload = Buffer.from([
      ...pInt(1, 14),
      ...pInt(4, 3),
      ...pBytes(19, [
        ...pStr(
          2,
          '<USER_SETTINGS_CHANGE>{"theme":"dark"}</USER_SETTINGS_CHANGE>\n<USER_REQUEST>请运行单测</USER_REQUEST>'
        ),
      ]),
    ])
    const callBlob = [
      ...pStr(1, 'call-agy-1'),
      ...pStr(2, 'Bash'),
      ...pStr(3, '{"command":"pnpm test:ci"}'),
    ]
    const plannerPayload = Buffer.from([
      ...pInt(1, 15),
      ...pInt(4, 3),
      ...pBytes(20, [
        ...pStr(1, '准备执行'),
        ...pStr(3, '先检查脚本'),
        ...pStr(6, 'msg-1'),
        ...pBytes(7, callBlob),
      ]),
    ])
    const toolPayload = Buffer.from([
      ...pInt(1, 132),
      ...pInt(4, 3),
      ...pBytes(140, [
        ...pBytes(1, kv('toolCallId', 'call-agy-1')),
        ...pBytes(1, kv('name', 'Bash')),
        ...pBytes(2, pStr(1, '42 passed')),
      ]),
    ])
    const errorPayload = Buffer.from([
      ...pInt(1, 132),
      ...pInt(4, 7),
      ...pBytes(140, [
        ...pBytes(1, kv('toolCallId', 'call-agy-2')),
        ...pBytes(2, pStr(1, 'exit code 1')),
      ]),
    ])
    insert.run(1, 14, 3, meta, userPayload)
    insert.run(2, 15, 3, meta, plannerPayload)
    insert.run(3, 132, 3, meta, toolPayload)
    insert.run(4, 132, 7, meta, errorPayload)
  } finally {
    db.close()
  }
}

const createOpenCodeFixture = (dbPath: string, sessionId: string, v2 = false): void => {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    const sTable = v2 ? 'session_v2' : 'session'
    const mTable = v2 ? 'session_message' : 'message'
    const pTable = v2 ? 'session_part' : 'part'
    db.exec(`
      CREATE TABLE ${sTable} (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE ${mTable} (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE ${pTable} (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    db.prepare(`INSERT INTO ${sTable} VALUES (?, '/tmp/proj', NULL, 1, 2)`).run(sessionId)
    db.prepare(`INSERT INTO ${sTable} VALUES (?, '/tmp/proj', NULL, 1, 2)`).run(OTHER_SID)
    const addMsg = db.prepare(`INSERT INTO ${mTable} VALUES (?, ?, ?, ?, ?)`)
    const addPart = db.prepare(`INSERT INTO ${pTable} VALUES (?, ?, ?, ?, ?, ?)`)
    addMsg.run('m-user', sessionId, 10, 10, JSON.stringify({ role: 'user', time: { created: 10 } }))
    addPart.run(
      'p-u1',
      'm-user',
      sessionId,
      10,
      10,
      JSON.stringify({ type: 'text', text: '帮我看这张图' })
    )
    addPart.run(
      'p-u2',
      'm-user',
      sessionId,
      11,
      11,
      JSON.stringify({
        type: 'file',
        mime: 'image/png',
        filename: 'shot.png',
        url: 'data:image/png;base64,SECRET_OC_IMAGE',
      })
    )
    addPart.run(
      'p-u3',
      'm-user',
      sessionId,
      12,
      12,
      JSON.stringify({ type: 'text', text: 'synthetic noise', synthetic: true })
    )
    addMsg.run(
      'm-asst',
      sessionId,
      20,
      30,
      JSON.stringify({ role: 'assistant', time: { created: 20, completed: 30 } })
    )
    addPart.run(
      'p-a1',
      'm-asst',
      sessionId,
      20,
      20,
      JSON.stringify({ type: 'reasoning', text: '思考方案' })
    )
    addPart.run(
      'p-a2',
      'm-asst',
      sessionId,
      21,
      21,
      JSON.stringify({
        type: 'tool',
        callID: 'call-oc-1',
        tool: 'bash',
        state: { status: 'completed', input: { command: 'ls' }, output: 'a.ts\nb.ts' },
      })
    )
    addPart.run(
      'p-a3',
      'm-asst',
      sessionId,
      22,
      22,
      JSON.stringify({
        type: 'tool',
        callID: 'call-oc-2',
        tool: 'bash',
        state: { status: 'error', input: { command: 'false' }, error: 'failed' },
      })
    )
    addPart.run(
      'p-a4',
      'm-asst',
      sessionId,
      23,
      23,
      JSON.stringify({ type: 'subtask', description: '调研', prompt: '查明原因', agent: 'explore' })
    )
    addPart.run(
      'p-a5',
      'm-asst',
      sessionId,
      24,
      24,
      JSON.stringify({ type: 'text', text: '已完成修复' })
    )
  } finally {
    db.close()
  }
}

const makeSegmentNode = (
  sandboxHome: string,
  presetId: string,
  sessionId: string,
  env: Record<string, string>
) => {
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  db.upsertPreset({
    id: `alias-${presetId}`,
    base_preset_id: presetId,
    display_name: presetId,
    command: 'echo',
    env: { HOME: sandboxHome, ...env },
  })
  const project = db.createProject({ name: 'p', root_dir: sandboxHome })
  db.db
    .prepare(
      "INSERT INTO tasks (id, project_id, name, root_node_id, created_at, updated_at) VALUES ('t-1', ?, 't', 'n-1', 1, 1)"
    )
    .run(project.id)
  const { node } = db.createNode({
    id: 'n-1',
    task_id: 't-1',
    parent_id: null,
    name: 'root',
    role: 'leader',
    emoji: null,
    preset_id: `alias-${presetId}`,
    model: null,
    mode: 'bypassPermissions',
    startup_command: null,
    status: 'idle',
    last_active_at: 1,
    session_id: sessionId,
    exit_code: null,
    cwd: join(sandboxHome, 'proj'),
  })
  const segment = ensureNodeSessionSegment(db.db, node)
  return { db, node, segment }
}

describe('AGY read-only SQLite + transcript.jsonl', () => {
  it('decodes protobuf steps from conversations/<sid>.db via read-only DatabaseSync', () => {
    const sandbox = newSandbox('agy')
    const dbPath = join(sandbox, '.gemini', 'antigravity-cli', 'conversations', `${AGY_SID}.db`)
    createAgyFixture(dbPath)
    const before = statSync(dbPath).mtimeMs

    expect(sqliteHasSession(dbPath, 'agy', AGY_SID)).toBe(true)
    const items = readSqliteChatDocument(dbPath, 'agy', AGY_SID)
    expect(items.map((i) => i.kind)).toEqual([
      'user',
      'thinking',
      'assistant',
      'tool_call',
      'tool_call',
      'tool_call',
    ])
    expect(items[0]).toMatchObject({
      kind: 'user',
      text: '请运行单测',
      created_at: 1_765_900_000_000,
    })
    expect(items[1]?.text).toBe('先检查脚本')
    expect(items[3]?.tool).toMatchObject({ name: 'Bash', status: 'running' })
    expect(items[4]).toMatchObject({ isToolResult: true, toolUseId: 'call-agy-1' })
    expect(items[4]?.tool).toMatchObject({ status: 'done', output_tail: '42 passed' })
    expect(items[5]?.tool).toMatchObject({ status: 'error', output_tail: 'exit code 1' })
    expect(statSync(dbPath).mtimeMs).toBe(before)
  })

  it('prefers conversations/<sid>.db over brain transcript*.jsonl and tails SQLite increments', () => {
    const sandbox = newSandbox('agy-src')
    const base = join(sandbox, '.gemini', 'antigravity-cli')
    const dbPath = join(base, 'conversations', `${AGY_SID}.db`)
    createAgyFixture(dbPath)
    const logsDir = join(base, 'brain', AGY_SID, '.system_generated', 'logs')
    mkdirSync(logsDir, { recursive: true })
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>来自日志的重复输入</USER_REQUEST>' })}\n`
    )
    const { db, node, segment } = makeSegmentNode(sandbox, 'agy', AGY_SID, {})
    const file = locateSegmentTranscript(db, node, segment)
    if (!file) throw new Error('expected synthetic AGY db to be located')
    expect(file.realPath).toBe(realpathSync(dbPath))

    const parser = parserForSegment(segment.preset_id, segment.base_preset_id)
    const readDoc = resolveDocumentReader(file, parser, 'agy', AGY_SID)
    const tailer = new TranscriptTailer(file, parser, 0, readDoc)
    try {
      const first = tailer.readIncrement()
      expect(first.items.some((i) => i.text === '请运行单测')).toBe(true)
      expect(first.items.some((i) => i.text.includes('来自日志'))).toBe(false)
      expect(tailer.readIncrement().items).toEqual([])
    } finally {
      tailer.close()
    }
  })

  it('parses brain transcript*.jsonl events and ignores system/conversation history noise', () => {
    const user = parseAgyLine(
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>修复样式</USER_REQUEST>',
      })
    )
    expect(user[0]).toMatchObject({ kind: 'user', text: '修复样式' })
    const planner = parseAgyLine(
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        content: '正在修改',
        thinking: '先定位',
        tool_calls: [{ id: 'c1', name: 'Edit', args: { path: 'a.ts' } }],
      })
    )
    expect(planner.map((i) => i.kind)).toEqual(['thinking', 'assistant', 'tool_call'])
    expect(parseAgyLine(JSON.stringify({ type: 'CONVERSATION_HISTORY', content: 'old' }))).toEqual(
      []
    )
  })

  it('degrades gracefully on corrupted or missing SQLite files', () => {
    const sandbox = newSandbox('agy-bad')
    const bad = join(sandbox, 'broken.db')
    writeFileSync(bad, 'not a sqlite database at all')
    expect(sqliteHasSession(bad, 'agy', AGY_SID)).toBe(false)
    expect(readSqliteChatDocument(bad, 'agy', AGY_SID)).toEqual([])
    expect(readSqliteChatDocument(join(sandbox, 'missing.db'), 'agy', AGY_SID)).toEqual([])
  })
})

describe('OpenCode read-only SQLite', () => {
  it('maps session/message/part (v1), redacts image data URLs, and skips unrelated sessions', () => {
    const sandbox = newSandbox('oc-v1')
    const xdg = join(sandbox, 'xdg')
    const dbPath = join(xdg, 'opencode', 'opencode-1.19.6.db')
    createOpenCodeFixture(dbPath, OC_SID)

    expect(sqliteHasSession(dbPath, 'opencode', OC_SID)).toBe(true)
    expect(sqliteHasSession(dbPath, 'opencode', 'ses_missing')).toBe(false)
    const items = readSqliteChatDocument(dbPath, 'opencode', OC_SID)
    const texts = items.map((i) => i.text)
    expect(texts).toContain('帮我看这张图')
    expect(texts).toContain('[图片] shot.png')
    expect(texts).not.toContain('synthetic noise')
    expect(JSON.stringify(items)).not.toContain('SECRET_OC_IMAGE')
    expect(items.some((i) => i.isToolResult && i.toolUseId === 'call-oc-1')).toBe(true)
    expect(items.some((i) => i.tool?.name === 'Task')).toBe(true)
    expect(items.find((i) => i.text === '已完成修复')?.turnRole).toBe('final')

    const { db, node, segment } = makeSegmentNode(sandbox, 'opencode', OC_SID, {
      XDG_DATA_HOME: xdg,
    })
    expect(locateSegmentTranscript(db, node, segment)?.realPath).toBe(realpathSync(dbPath))

    const missing = makeSegmentNode(sandbox, 'opencode', 'ses_absent', { XDG_DATA_HOME: xdg })
    expect(locateSegmentTranscript(missing.db, missing.node, missing.segment)).toBeNull()
  })

  it('supports v2 session_v2 / session_message / session_part tables', () => {
    const sandbox = newSandbox('oc-v2')
    const dbPath = join(sandbox, 'opencode-dev.db')
    createOpenCodeFixture(dbPath, OC_SID, true)
    expect(sqliteHasSession(dbPath, 'opencode', OC_SID)).toBe(true)
    const items = readSqliteChatDocument(dbPath, 'opencode', OC_SID)
    expect(items.some((i) => i.text === '帮我看这张图')).toBe(true)
    expect(items.find((i) => i.text === '已完成修复')?.turnRole).toBe('final')
  })
})
