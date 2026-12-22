import { DatabaseSync } from 'node:sqlite'
import { type AgyStepRow, parseAgyStepRow } from './chat-parser-agy.ts'
import { type OpenCodeRow, parseOpenCodeMessages } from './chat-parser-opencode.ts'
import type { ParsedChatItem } from './chat-parser-utils.ts'

export const isSqliteChatPath = (filePath: string): boolean =>
  /\.(?:db|sqlite|sqlite3)$/i.test(filePath)

const SQL_PAGE_ROWS = 160
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const withReadOnlyDb = <T>(realPath: string, read: (db: DatabaseSync) => T, fallback: T): T => {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(realPath, { readOnly: true })
    return read(db)
  } catch {
    return fallback
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close failures on read-only handles.
    }
  }
}

const listTables = (db: DatabaseSync): Set<string> => {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name?: string
  }>
  return new Set(rows.map((r) => r.name).filter((n): n is string => typeof n === 'string'))
}

const listColumns = (db: DatabaseSync, table: string): Set<string> => {
  if (!IDENT_RE.test(table)) return new Set()
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name?: string }>
  return new Set(rows.map((r) => r.name).filter((n): n is string => typeof n === 'string'))
}

const hasOpenCodeSession = (db: DatabaseSync, tables: Set<string>, sessionId: string): boolean => {
  for (const table of ['session', 'session_v2']) {
    if (!tables.has(table)) continue
    const cols = listColumns(db, table)
    if (!cols.has('id')) continue
    const row = db.prepare(`SELECT 1 AS hit FROM "${table}" WHERE id = ? LIMIT 1`).get(sessionId)
    if (row) return true
  }
  return false
}

interface SqlKey {
  sort: number | string
  row: number
}

interface SqlPage {
  items: ParsedChatItem[]
  before?: SqlKey
  head?: SqlKey
}

interface OrderedRow extends Record<string, unknown>, OpenCodeRow {
  chat_sort: number | string
  chat_row: number
}

// Anchor on the actual oldest row, not an OFFSET that changes on live inserts.
const readRows = (
  db: DatabaseSync,
  table: string,
  order: string,
  before: SqlKey | undefined,
  sessionId?: string
) => {
  const scope = sessionId === undefined ? '1' : 'session_id = ?'
  const filter = before ? ` AND (${order}, rowid) < (?, ?)` : ''
  const params: (number | string)[] = sessionId === undefined ? [] : [sessionId]
  if (before) params.push(before.sort, before.row)
  const rows = db
    .prepare(
      `SELECT *, ${order} AS chat_sort, rowid AS chat_row FROM "${table}"
     WHERE ${scope}${filter} ORDER BY ${order} DESC, rowid DESC LIMIT ?`
    )
    .all(...params, SQL_PAGE_ROWS + 1) as unknown as OrderedRow[]
  const more = rows.length > SQL_PAGE_ROWS
  if (more) rows.pop()
  rows.reverse()
  const oldest = rows[0]
  const next = more && oldest ? { sort: oldest.chat_sort, row: oldest.chat_row } : undefined
  const head = rows.at(-1)
  return { rows, before: next, head: head && { sort: head.chat_sort, row: head.chat_row } }
}

const readOpenCodeDb = (db: DatabaseSync, sessionId: string, before?: SqlKey): SqlPage => {
  if (!sessionId) return { items: [] }
  const tables = listTables(db)
  const pairs: Array<[string, string]> = [
    ['message', 'part'],
    ['session_message', 'session_part'],
  ]
  for (const [msgTable, partTable] of pairs) {
    if (!tables.has(msgTable) || !tables.has(partTable)) continue
    const msgCols = listColumns(db, msgTable)
    const partCols = listColumns(db, partTable)
    if (!msgCols.has('data') || !msgCols.has('session_id') || !partCols.has('data')) continue
    const order = msgCols.has('time_created') ? 'time_created' : 'rowid'
    const partOrder = partCols.has('time_created') ? 'time_created' : 'rowid'
    const page = readRows(db, msgTable, order, before, sessionId)
    const ids = page.rows.map((row) => String(row.id))
    if (!ids.length) return { items: [] }
    const scoped = partCols.has('session_id')
    const fields = ids.map(() => '?').join(',')
    const parts = db
      .prepare(
        `SELECT * FROM "${partTable}" WHERE message_id IN (${fields})${scoped ? ' AND session_id = ?' : ''}
       ORDER BY ${partOrder}, rowid`
      )
      .all(...ids, ...(scoped ? [sessionId] : [])) as unknown as OpenCodeRow[]
    return { items: parseOpenCodeMessages(page.rows, parts), before: page.before, head: page.head }
  }
  return { items: [] }
}

const readAgyDb = (db: DatabaseSync, before?: SqlKey): SqlPage => {
  const tables = listTables(db)
  for (const table of tables.has('steps') ? ['steps'] : tables) {
    if (table.startsWith('sqlite_')) continue
    const cols = listColumns(db, table)
    if (!cols.has('content') && !cols.has('text') && !cols.has('step_payload')) continue
    let orderCol = 'rowid'
    if (cols.has('idx')) orderCol = 'idx'
    else if (cols.has('created_at')) orderCol = 'created_at'
    const page = readRows(db, table, orderCol, before)
    const items = page.rows.flatMap((row: AgyStepRow) =>
      parseAgyStepRow(row.idx === undefined ? { ...row, idx: Number(row.chat_row) } : row)
    )
    if (items.length || page.before || table === 'steps')
      return { items, before: page.before, head: page.head }
  }
  return { items: [] }
}

export const sqliteHasSession = (realPath: string, brand: string, sessionId: string): boolean =>
  withReadOnlyDb(
    realPath,
    (db) => {
      const tables = listTables(db)
      if (brand === 'opencode') return hasOpenCodeSession(db, tables, sessionId)
      if (brand === 'agy') {
        if (!tables.has('steps')) return tables.size > 0
        return Boolean(db.prepare('SELECT 1 AS hit FROM steps LIMIT 1').get())
      }
      return true
    },
    false
  )

export interface SqliteChatPage {
  items: ParsedChatItem[]
  head?: SqlKey
  before?: SqlKey
  older?: () => SqliteChatPage
}

export const readSqliteChatPage = (
  realPath: string,
  brand: string,
  sessionId: string,
  before?: SqlKey
): SqliteChatPage => {
  const page = withReadOnlyDb<SqlPage>(
    realPath,
    (db) => {
      if (brand === 'opencode') return readOpenCodeDb(db, sessionId, before)
      if (brand === 'agy') return readAgyDb(db, before)
      return { items: [] }
    },
    { items: [] }
  )
  const next = page.before
  return {
    ...page,
    older: next ? () => readSqliteChatPage(realPath, brand, sessionId, next) : undefined,
  }
}

export const readSqliteChatDocument = (
  realPath: string,
  brand: string,
  sessionId: string
): ParsedChatItem[] => readSqliteChatPage(realPath, brand, sessionId).items

// If more than one page arrived between polls, walk back as far as the previous head.
// An overlap is intentional: a model can finish editing the last message in place.
export const sqliteLiveReader = (
  readLatest: () => SqliteChatPage,
  initial: SqliteChatPage
): (() => ParsedChatItem[]) => {
  let head = initial.head
  return () => {
    const latest = readLatest()
    let page = latest
    const parts = [page.items]
    while (
      page.older &&
      page.before &&
      (!head ||
        page.before.sort > head.sort ||
        (page.before.sort === head.sort && page.before.row > head.row))
    ) {
      page = page.older()
      parts.push(page.items)
    }
    if (latest.head) head = latest.head
    return parts.length === 1 ? latest.items : parts.reverse().flat()
  }
}
