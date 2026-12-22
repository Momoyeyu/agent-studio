import { DatabaseSync } from 'node:sqlite'
import { type AgyStepRow, parseAgyStepRow } from './chat-parser-agy.ts'
import { type OpenCodeRow, parseOpenCodeMessages } from './chat-parser-opencode.ts'
import {
  asObject,
  asString,
  type JsonObject,
  type ParsedChatItem,
  READ_WINDOW_BYTES,
  safeJsonParse,
} from './chat-parser-utils.ts'

const MAX_ROWS = 160
const MAX_PARTS = 320
const MAX_ROW_BYTES = 128 * 1024

interface Evidence {
  items: ParsedChatItem[]
  sampled: boolean
}

interface WindowQuery {
  table: string
  columns: Set<string>
  fields: string[]
  order: string[]
  where: string
  values: string[]
  limit: number
}

const columnsOf = (db: DatabaseSync, table: string) =>
  new Set(
    db
      .prepare('SELECT name FROM pragma_table_info(?)')
      .all(table)
      .map((r) => String(r.name))
  )

// Sort keys only. Even on a schema without a matching index, large payloads stay out of the sort.
// All identifiers come from the fixed table and field lists below.
const readWindow = (db: DatabaseSync, query: WindowQuery) => {
  const { table, columns, fields, order, where, values, limit } = query
  const sort = order.find((name) => columns.has(name))
  const keys = (direction: 'ASC' | 'DESC', count: number) => {
    const prefix = sort ? `${sort} ${direction},` : ''
    return db
      .prepare(
        `SELECT rowid AS rid FROM "${table}" WHERE ${where}
         ORDER BY ${prefix} rowid ${direction} LIMIT ?`
      )
      .all(...values, count) as Array<{ rid: number }>
  }
  const recent = keys('DESC', limit + 1)
  let sampled = recent.length > limit
  const selected = sampled
    ? [...keys('ASC', limit / 4), ...recent.slice(0, (limit * 3) / 4).reverse()]
    : recent.reverse()

  const names = fields.filter((name) => columns.has(name))
  const size = names.map((name) => `coalesce(octet_length(${name}), 0)`).join(' + ')
  const getRow = db.prepare(
    `SELECT rowid AS rid, ${names.join(', ')}, ${size} AS bytes FROM "${table}"
     WHERE rowid = ? AND (${size}) <= ?`
  )
  // Spend each budget from the outside in so a burst of large records cannot crowd out either end.
  const read = (ids: typeof selected, budget: number) => {
    let remaining = budget
    const rows = []
    for (const { rid } of ids) {
      const row = getRow.get(rid, Math.min(remaining, MAX_ROW_BYTES))
      if (!row) {
        sampled = true
        continue
      }
      remaining -= Number(row.bytes)
      rows.push(row)
    }
    return rows
  }
  const split = Math.ceil(selected.length / 4)
  const head = read(selected.slice(0, split), READ_WINDOW_BYTES / 4)
  const tail = read(selected.slice(split).reverse(), (READ_WINDOW_BYTES * 3) / 4)
  return { rows: [...head, ...tail.reverse()], sampled }
}

const jsonRecord = (raw: unknown): JsonObject | null => {
  if (raw instanceof Uint8Array) return safeJsonParse(Buffer.from(raw).toString('utf8'))
  return safeJsonParse(asString(raw))
}

const hidden = (data: JsonObject): boolean =>
  data.synthetic === true ||
  data.ignored === true ||
  data.hidden === true ||
  data.thought === true ||
  data.phase === 'analysis'

const publicText = (raw: unknown): string => {
  if (!Array.isArray(raw)) return asString(raw)
  const text: string[] = []
  for (const value of raw) {
    if (typeof value === 'string') text.push(value)
    const part = asObject(value)
    if (!part || hidden(part)) continue
    if (part.type == null || ['text', 'input_text', 'output_text'].includes(asString(part.type))) {
      text.push(asString(part.text))
    }
  }
  return text.filter(Boolean).join('\n')
}

const readOpenCode = (db: DatabaseSync, sessionId: string): Evidence => {
  let sampled = false
  for (const [table, partTable] of [
    ['message', 'part'],
    ['session_message', 'session_part'],
  ] as const) {
    const columns = columnsOf(db, table)
    if (!columns.has('session_id') || !columns.has('data')) continue
    const page = readWindow(db, {
      table,
      columns,
      fields: ['id', 'time_created', 'data'],
      order: ['time_created'],
      where: 'session_id = ?',
      values: [sessionId],
      limit: MAX_ROWS,
    })
    sampled ||= page.sampled
    const messages: OpenCodeRow[] = []
    const legacy: OpenCodeRow[] = []
    const ids: string[] = []
    for (const row of page.rows) {
      const data = jsonRecord(row.data)
      if (!data || hidden(data)) continue
      const role = asString(data.role).toLowerCase()
      // The chat parser treats every non-user message as assistant. Only pass public roles.
      if (role !== 'user' && role !== 'assistant') continue
      if (data.type && data.type !== 'message' && data.type !== 'text') continue
      const id = row.id == null ? `message:${row.rid}` : String(row.id)
      if (row.id != null) ids.push(id)
      messages.push({ id, data: { role, time: data.time } })
      const text = publicText(data.content ?? data.parts ?? data.text)
      if (text) {
        legacy.push({
          message_id: id,
          data: { type: 'text', text, time: data.time, time_created: row.time_created },
        })
      }
    }
    if (!messages.length) continue
    const parts = readOpenCodeParts(db, table, partTable, sessionId, ids)
    sampled ||= parts.sampled
    const withParts = new Set(parts.rows.map((part) => String(part.message_id)))
    const visible: OpenCodeRow[] = []
    for (const part of parts.rows) {
      const data = jsonRecord(part.data)
      if (!data || hidden(data) || (data.type !== 'text' && data.type !== 'step-finish')) continue
      visible.push({ ...part, message_id: String(part.message_id), data })
    }
    visible.push(...legacy.filter((part) => !withParts.has(asString(part.message_id))))
    const items = parseOpenCodeMessages(messages, visible)
    if (items.length) return { items, sampled }
  }
  return { items: [], sampled }
}

const readOpenCodeParts = (
  db: DatabaseSync,
  messageTable: string,
  table: string,
  sessionId: string,
  ids: string[]
) => {
  const columns = columnsOf(db, table)
  if (!ids.length || !columns.has('message_id') || !columns.has('data')) {
    return { rows: [], sampled: false }
  }
  const scoped = columns.has('session_id')
  const placeholders = ids.map(() => '?').join(',')
  // Old parts without a session key are usable only when their parent is unambiguous.
  const where = scoped
    ? `message_id IN (${placeholders}) AND session_id = ?`
    : `message_id IN (SELECT id FROM "${messageTable}" WHERE id IN (${placeholders})
       GROUP BY id HAVING count(*) = 1)`
  return readWindow(db, {
    table,
    columns,
    fields: ['id', 'message_id', 'time_created', 'data'],
    order: ['time_created'],
    where,
    values: scoped ? [...ids, sessionId] : ids,
    limit: MAX_PARTS,
  })
}

const parseStep = (row: AgyStepRow): ParsedChatItem[] => {
  const payload = row.step_payload
  if (payload instanceof Uint8Array && payload[0] !== 123) return parseAgyStepRow(row)
  const data = payload == null ? row : jsonRecord(payload)
  if (!data || hidden(data)) return []
  const type = asString(data.type).toUpperCase()
  const role = asString(data.role).toLowerCase()
  if (type && !['USER_INPUT', 'PLANNER_RESPONSE', 'MESSAGE'].includes(type)) return []
  if (role && role !== 'user' && role !== 'assistant') return []
  if (!role && type !== 'USER_INPUT' && type !== 'PLANNER_RESPONSE') return []
  if (asString(data.source).toUpperCase() === 'SYSTEM') return []
  const userInput = asObject(data.userInput)
  const content =
    publicText(data.content) ||
    publicText(data.response ?? data.parts) ||
    asString(userInput?.userResponse) ||
    publicText(userInput?.items) ||
    asString(data.text)
  // The native parser also accepts untyped userInput.items. Pass only the filtered text.
  return parseAgyStepRow({ ...row, ...data, step_payload: null, userInput: null, content })
}

const readAgy = (db: DatabaseSync, sessionId: string): Evidence => {
  for (const table of ['steps', 'conversation_steps']) {
    const columns = columnsOf(db, table)
    if (!['step_payload', 'content', 'text', 'response'].some((name) => columns.has(name))) continue
    // Native conversations/<id>.db files are single-session. Scope shared tables explicitly.
    const scope = ['session_id', 'conversation_id'].find((name) => columns.has(name))
    if (scope && !sessionId) continue
    const page = readWindow(db, {
      table,
      columns,
      fields: [
        'idx',
        'step_index',
        'step_type',
        'status',
        'metadata',
        'step_payload',
        'created_at',
        'timestamp',
        'id',
        'role',
        'type',
        'source',
        'content',
        'text',
        'response',
      ],
      order: ['idx', 'step_index', 'created_at', 'timestamp'],
      where: scope ? `${scope} = ?` : '1',
      values: scope ? [sessionId] : [],
      limit: MAX_ROWS,
    })
    const items = page.rows.flatMap((row) => parseStep({ ...row, idx: Number(row.idx ?? row.rid) }))
    return { items, sampled: page.sampled }
  }
  return { items: [], sampled: false }
}

/** Read both ends of one native session in the same SQLite snapshot. */
export const readHandoffSqlite = (file: string, brand: string, sessionId: string): Evidence => {
  if (brand !== 'agy' && (brand !== 'opencode' || !sessionId)) return { items: [], sampled: false }
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(file, { readOnly: true })
    db.exec('BEGIN')
    const page = brand === 'agy' ? readAgy(db, sessionId) : readOpenCode(db, sessionId)
    const items = page.items.filter(
      (item) => item.kind === 'user' || item.kind === 'assistant' || item.deliveries?.length
    )
    return { items, sampled: page.sampled || items.some((item) => item.truncated) }
  } catch {
    // The handoff can still use a companion database or transcript.
    return { items: [], sampled: false }
  } finally {
    db?.close()
  }
}
