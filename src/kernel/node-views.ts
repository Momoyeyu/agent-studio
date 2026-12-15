import type { NodeViewKind, NodeViewMap } from '../shared/diff-types.ts'
import type { StudioDb } from './db.ts'

const NODE_VIEWS_KEY = 'node_views'

export const getNodeViews = (db: StudioDb): NodeViewMap => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(NODE_VIEWS_KEY) as
    | { value?: string }
    | undefined
  if (!row?.value) return {}
  try {
    const parsed = JSON.parse(row.value) as Record<string, unknown>
    const views: NodeViewMap = {}
    for (const [nodeId, view] of Object.entries(parsed)) {
      if (view === 'terminal' || view === 'chat') views[nodeId] = view
    }
    return views
  } catch {
    return {}
  }
}

export const setNodeView = (
  db: StudioDb,
  nodeId: string,
  view: NodeViewKind | null
): NodeViewMap => {
  const next = getNodeViews(db)
  if (view === null) delete next[nodeId]
  else next[nodeId] = view
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(NODE_VIEWS_KEY, JSON.stringify(next), Date.now())
  return next
}
