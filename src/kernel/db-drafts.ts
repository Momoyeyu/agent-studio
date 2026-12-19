import type { DatabaseSync } from 'node:sqlite'

const DRAFT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export interface StoredNodeDraft {
  node_id: string
  task_id: string
  content: string
  updated_at: number
}

const hasTableColumn = (db: DatabaseSync, table: string, column: string): boolean => {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return columns.some((item) => item.name === column)
}

export const migrateNodeDrafts = (db: DatabaseSync): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS node_drafts (
      node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
  if (!hasTableColumn(db, 'node_drafts', 'has_chat_draft')) {
    db.exec('ALTER TABLE node_drafts ADD COLUMN has_chat_draft INTEGER NOT NULL DEFAULT 0')
  }
  db.prepare(
    "DELETE FROM node_drafts WHERE updated_at < ? OR (content = '' AND has_chat_draft = 0)"
  ).run(Date.now() - DRAFT_RETENTION_MS)
}

// TUI content only: a Chat-only row must never be restored into a CLI prompt.
export const getNodeDraft = (db: DatabaseSync, nodeId: string): StoredNodeDraft | null => {
  const row = db
    .prepare('SELECT node_id, task_id, content, updated_at FROM node_drafts WHERE node_id = ?')
    .get(nodeId) as StoredNodeDraft | undefined
  return row?.content ? row : null
}

export const hasNodeDraft = (db: DatabaseSync, nodeId: string): boolean =>
  Boolean(
    db
      .prepare(
        "SELECT 1 FROM node_drafts WHERE node_id = ? AND (content != '' OR has_chat_draft = 1) LIMIT 1"
      )
      .get(nodeId)
  )

export const clearNodeDraftContent = (db: DatabaseSync, nodeId: string): void => {
  db.prepare('DELETE FROM node_drafts WHERE node_id = ? AND has_chat_draft = 0').run(nodeId)
  db.prepare("UPDATE node_drafts SET content = '' WHERE node_id = ? AND content != ''").run(nodeId)
}

export const upsertNodeDraft = (
  db: DatabaseSync,
  nodeId: string,
  taskId: string,
  content: string,
  now = Date.now()
): void => {
  if (!content) {
    clearNodeDraftContent(db, nodeId)
    return
  }
  db.prepare(
    `INSERT INTO node_drafts (node_id, task_id, content, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`
  ).run(nodeId, taskId, content, now)
}

// Presence only (never draft text); shares the row with TUI content without overwriting it.
export const setChatDraftPresence = (
  db: DatabaseSync,
  nodeId: string,
  taskId: string,
  present: boolean,
  now = Date.now()
): void => {
  if (!present) {
    db.prepare(
      'UPDATE node_drafts SET has_chat_draft = 0 WHERE node_id = ? AND has_chat_draft != 0'
    ).run(nodeId)
    db.prepare(
      "DELETE FROM node_drafts WHERE node_id = ? AND content = '' AND has_chat_draft = 0"
    ).run(nodeId)
    return
  }
  db.prepare(
    `INSERT INTO node_drafts (node_id, task_id, content, has_chat_draft, updated_at)
     VALUES (?, ?, '', 1, ?)
     ON CONFLICT(node_id) DO UPDATE SET has_chat_draft = 1, updated_at = excluded.updated_at`
  ).run(nodeId, taskId, now)
}

// Startup reconcile (nodeId -> taskId): renderer sessionStorage is empty after a full app quit,
// so any Chat marker absent from presentNodes is stale. TUI content is never modified.
export const reconcileChatDraftPresence = (
  db: DatabaseSync,
  presentNodes: ReadonlyMap<string, string>,
  now = Date.now()
): void => {
  const marked = db
    .prepare('SELECT node_id FROM node_drafts WHERE has_chat_draft != 0')
    .all() as Array<{ node_id: string }>
  for (const row of marked) {
    if (presentNodes.has(row.node_id)) continue
    db.prepare('UPDATE node_drafts SET has_chat_draft = 0 WHERE node_id = ?').run(row.node_id)
  }
  for (const [nodeId, taskId] of presentNodes) {
    setChatDraftPresence(db, nodeId, taskId, true, now)
  }
  db.prepare("DELETE FROM node_drafts WHERE content = '' AND has_chat_draft = 0").run()
}

export const deleteNodeDraft = (db: DatabaseSync, nodeId: string): void => {
  db.prepare('DELETE FROM node_drafts WHERE node_id = ?').run(nodeId)
}
