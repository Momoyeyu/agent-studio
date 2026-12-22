import type { DatabaseSync } from 'node:sqlite'

let savepointSeq = 0

/**
 * Runs `fn` atomically. At top level it opens an IMMEDIATE transaction; nested inside another
 * transaction it uses a savepoint, so composed state transitions commit or roll back as one unit.
 */
export const runAtomic = <T>(db: DatabaseSync, fn: () => T): T => {
  if (!db.isTransaction) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  savepointSeq += 1
  const name = `studio_atomic_${savepointSeq}`
  db.exec(`SAVEPOINT ${name}`)
  try {
    const result = fn()
    db.exec(`RELEASE ${name}`)
    return result
  } catch (error) {
    db.exec(`ROLLBACK TO ${name}`)
    db.exec(`RELEASE ${name}`)
    throw error
  }
}
