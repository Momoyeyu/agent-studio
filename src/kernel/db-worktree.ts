import type { DatabaseSync } from 'node:sqlite'

const WORKTREE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['worktree_managed', 'INTEGER'],
  ['worktree_branch', 'TEXT'],
  ['worktree_base', 'TEXT'],
]

export const migrateWorktreeColumns = (db: DatabaseSync): void => {
  const cols = db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>
  const existing = new Set(cols.map((col) => col.name))
  for (const [name, type] of WORKTREE_COLUMNS) {
    if (!existing.has(name)) db.exec(`ALTER TABLE nodes ADD COLUMN ${name} ${type}`)
  }
}
