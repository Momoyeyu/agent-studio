import { DatabaseSync } from 'node:sqlite'
import { type AgyStepRow, parseAgyStepRow } from './chat-parser-agy.ts'
import { type OpenCodeRow, parseOpenCodeMessages } from './chat-parser-opencode.ts'
import type { ParsedChatItem } from './chat-parser-utils.ts'

export const isSqliteChatPath = (filePath: string): boolean =>
  /\.(?:db|sqlite|sqlite3)$/i.test(filePath)

const SQLITE_MAX_ROWS = 5000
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

const readOpenCodeDb = (db: DatabaseSync, sessionId: string): ParsedChatItem[] => {
  if (!sessionId) return []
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
    const orderCol = msgCols.has('time_created') ? 'time_created' : 'rowid'
    const partOrder = partCols.has('time_created') ? 'time_created' : 'rowid'
    const partFilter = partCols.has('session_id')
      ? { sql: 'session_id = ?', args: [sessionId] as const }
      : {
          sql: `message_id IN (SELECT id FROM "${msgTable}" WHERE session_id = ?)`,
          args: [sessionId] as const,
        }
    const messages = db
      .prepare(`SELECT * FROM "${msgTable}" WHERE session_id = ? ORDER BY ${orderCol} ASC LIMIT ?`)
      .all(sessionId, SQLITE_MAX_ROWS) as unknown as OpenCodeRow[]
    const parts = db
      .prepare(
        `SELECT * FROM "${partTable}" WHERE ${partFilter.sql} ORDER BY ${partOrder} ASC LIMIT ?`
      )
      .all(partFilter.args[0], SQLITE_MAX_ROWS * 3) as unknown as OpenCodeRow[]
    return parseOpenCodeMessages(messages, parts)
  }
  return []
}

const readAgyDb = (db: DatabaseSync): ParsedChatItem[] => {
  const tables = listTables(db)
  if (tables.has('steps')) {
    const rows = db
      .prepare('SELECT * FROM steps ORDER BY idx ASC LIMIT ?')
      .all(SQLITE_MAX_ROWS * 2) as unknown as AgyStepRow[]
    return rows.flatMap(parseAgyStepRow)
  }
  for (const table of tables) {
    if (table.startsWith('sqlite_')) continue
    const cols = listColumns(db, table)
    if (!cols.has('content') && !cols.has('text') && !cols.has('step_payload')) continue
    let orderCol = 'rowid'
    if (cols.has('idx')) orderCol = 'idx'
    else if (cols.has('created_at')) orderCol = 'created_at'
    const rows = db
      .prepare(`SELECT * FROM "${table}" ORDER BY ${orderCol} ASC LIMIT ?`)
      .all(SQLITE_MAX_ROWS) as unknown as AgyStepRow[]
    const items = rows.flatMap(parseAgyStepRow)
    if (items.length > 0) return items
  }
  return []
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

export const readSqliteChatDocument = (
  realPath: string,
  brand: string,
  sessionId: string
): ParsedChatItem[] =>
  withReadOnlyDb(
    realPath,
    (db) => {
      if (brand === 'opencode') return readOpenCodeDb(db, sessionId)
      if (brand === 'agy') return readAgyDb(db)
      return []
    },
    []
  )
