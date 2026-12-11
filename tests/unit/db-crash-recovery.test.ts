import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'

const COMMITTED_BEFORE_KILL = 25
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const killWriterMidLoop = (dbPath: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const dbUrl = new URL('../../src/kernel/db.ts', import.meta.url).href
    const script = `
      import { StudioDb } from ${JSON.stringify(dbUrl)};
      const db = new StudioDb(process.argv[1]);
      for (let i = 0; i < ${COMMITTED_BEFORE_KILL}; i++) {
        db.createProject({ name: 'project-' + i, root_dir: '/tmp/project-' + i });
      }
      process.stdout.write('ready\\n');
      for (let i = ${COMMITTED_BEFORE_KILL}; ; i++) {
        db.createProject({ name: 'project-' + i, root_dir: '/tmp/project-' + i });
      }
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dbPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    let killTimer: NodeJS.Timeout | undefined
    const clearTimers = () => {
      clearTimeout(timeout)
      if (killTimer) clearTimeout(killTimer)
    }
    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Timed out waiting for writer child: ${stderr}`))
    }, 5000)
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.stdout.once('data', () => {
      killTimer = setTimeout(() => child.kill('SIGKILL'), 15)
    })
    child.on('error', (err) => {
      clearTimers()
      reject(err)
    })
    child.on('exit', (code, signal) => {
      clearTimers()
      // Windows TerminateProcess reports exit code 1 instead of a POSIX signal.
      if (signal === 'SIGKILL' || (process.platform === 'win32' && code === 1)) {
        resolve()
        return
      }
      reject(new Error(`Writer exited unexpectedly (code=${code}, signal=${signal}): ${stderr}`))
    })
  })

describe('StudioDb WAL crash consistency', () => {
  it('preserves committed rows and passes integrity_check after SIGKILL during active writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-crash-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'studio.db')

    await killWriterMidLoop(dbPath)

    const db = new StudioDb(dbPath)
    try {
      expect(db.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
      expect(db.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      const names = db.listProjects().map((p) => p.name)
      for (let i = 0; i < COMMITTED_BEFORE_KILL; i++) {
        expect(names).toContain(`project-${i}`)
      }
      const rows = db.db
        .prepare('SELECT name, root_dir FROM projects ORDER BY rowid ASC')
        .all() as Array<{ name: string; root_dir: string }>
      expect(rows.length).toBeGreaterThanOrEqual(COMMITTED_BEFORE_KILL)
      for (let i = 0; i < rows.length; i++) {
        expect(rows[i]?.name).toBe(`project-${i}`)
        expect(rows[i]?.root_dir).toBe(`/tmp/project-${i}`)
      }
    } finally {
      db.close()
    }
  })
})
