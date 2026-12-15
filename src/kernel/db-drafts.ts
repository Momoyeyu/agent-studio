import type { DatabaseSync } from 'node:sqlite'

const DRAFT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export interface StoredNodeDraft {
  node_id: string
  task_id: string
  content: string
  updated_at: number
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
  db.prepare("DELETE FROM node_drafts WHERE updated_at < ? OR content = ''").run(
    Date.now() - DRAFT_RETENTION_MS
  )
}

export const getNodeDraft = (db: DatabaseSync, nodeId: string): StoredNodeDraft | null => {
  const row = db
    .prepare('SELECT node_id, task_id, content, updated_at FROM node_drafts WHERE node_id = ?')
    .get(nodeId) as StoredNodeDraft | undefined
  return row?.content ? row : null
}

export const hasNodeDraft = (db: DatabaseSync, nodeId: string): boolean =>
  Boolean(
    db.prepare("SELECT 1 FROM node_drafts WHERE node_id = ? AND content != '' LIMIT 1").get(nodeId)
  )

export const upsertNodeDraft = (
  db: DatabaseSync,
  nodeId: string,
  taskId: string,
  content: string,
  now = Date.now()
): void => {
  if (!content) {
    deleteNodeDraft(db, nodeId)
    return
  }
  db.prepare(
    `INSERT INTO node_drafts (node_id, task_id, content, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`
  ).run(nodeId, taskId, content, now)
}

export const deleteNodeDraft = (db: DatabaseSync, nodeId: string): void => {
  db.prepare('DELETE FROM node_drafts WHERE node_id = ?').run(nodeId)
}
