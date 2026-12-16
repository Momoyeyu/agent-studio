import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import {
  isAbnormalExitStatus,
  isExpectedExitCode,
  normalizePtyExitCode,
} from '../../src/shared/node-status.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const dirs: string[] = []
const dbs: StudioDb[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

describe('isExpectedExitCode', () => {
  it('treats clean exit, SIGHUP, SIGTERM, and missing codes as expected', () => {
    for (const code of [0, 129, 143, null, undefined]) {
      expect(isExpectedExitCode(code)).toBe(true)
      expect(isAbnormalExitStatus('exited', code)).toBe(false)
    }
  })

  it('flags crashes, spawn failures, and SIGKILL as abnormal only when status is exited', () => {
    for (const code of [1, 2, -1, 127, 130, 137, 139]) {
      expect(isExpectedExitCode(code)).toBe(false)
      expect(isAbnormalExitStatus('exited', code)).toBe(true)
      expect(isAbnormalExitStatus('stopped', code)).toBe(false)
      expect(isAbnormalExitStatus('running', code)).toBe(false)
    }
  })
})

describe('normalizePtyExitCode', () => {
  it('maps POSIX signal exits reported as exitCode 0 into 128 + signal', () => {
    expect(normalizePtyExitCode(0, 9)).toBe(137)
    expect(normalizePtyExitCode(0, 15)).toBe(143)
    expect(normalizePtyExitCode(0, 1)).toBe(129)
    expect(normalizePtyExitCode(0, 'SIGKILL')).toBe(137)
    expect(normalizePtyExitCode(0, 'SIGTERM')).toBe(143)
    expect(normalizePtyExitCode(0, 'SIGHUP')).toBe(129)
    expect(normalizePtyExitCode(0, '15')).toBe(143)
  })

  it('preserves explicit non-zero exit codes and plain zero exits', () => {
    expect(normalizePtyExitCode(1, 0)).toBe(1)
    expect(normalizePtyExitCode(-1, undefined)).toBe(-1)
    expect(normalizePtyExitCode(0, 0)).toBe(0)
    expect(normalizePtyExitCode(0, undefined)).toBe(0)
    expect(normalizePtyExitCode(undefined, undefined)).toBeNull()
  })

  it('persists normalized macOS signal exit codes from PtyManager.onExit', async () => {
    vi.stubEnv('HOME', makeDir('studio-exit-home-'))
    const cwd = makeDir('studio-exit-cwd-')
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const project = db.createProject({ name: 'p', root_dir: cwd })
    const now = Date.now()
    const root: AgentNode = {
      id: 'n-root',
      task_id: 't-1',
      parent_id: null,
      name: 'root',
      role: 'leader',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd,
      status: 'starting',
      session_id: null,
      sort_order: 0,
      unread_count: 0,
      last_active_at: null,
      exit_code: null,
      created_at: now,
      updated_at: now,
    }
    db.insertTaskWithRoot(
      {
        id: 't-1',
        project_id: project.id,
        name: 't',
        root_node_id: root.id,
        created_at: now,
        updated_at: now,
      },
      root,
      'token'
    )
    const workers = ['sigkill', 'sigterm', 'code1'].map(
      (name) =>
        db.createNode({
          id: `n-${name}`,
          task_id: 't-1',
          parent_id: root.id,
          name,
          role: 'worker',
          emoji: null,
          preset_id: 'claude',
          model: null,
          mode: 'default',
          startup_command: null,
          cwd,
          status: 'starting',
          session_id: null,
          last_active_at: null,
          exit_code: null,
        }).node
    )

    const exitHooks = new Map<string, (ev: { exitCode: number; signal?: number }) => void>()
    let spawnIndex = 0
    const spawnedIds = [root.id, ...workers.map((w) => w.id)]
    const pty = new PtyManager(
      db,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      () => ({})
    )
    ;(pty as unknown as { processes: unknown }).processes = {
      spawn: vi.fn(async () => {
        const id = spawnedIds[spawnIndex++]
        const proc = {
          pid: 990000 + spawnIndex,
          cols: 80,
          rows: 24,
          write: () => undefined,
          resize: () => undefined,
          kill: () => undefined,
          onData: () => ({ dispose: () => undefined }),
          onExit: (cb: (ev: { exitCode: number; signal?: number }) => void) => {
            if (id) exitHooks.set(id, cb)
            return { dispose: () => undefined }
          },
        }
        return proc as unknown as IPty
      }),
      killOrphan: () => undefined,
      stop: async () => undefined,
    }

    for (const id of spawnedIds) await pty.start(id)
    exitHooks.get('n-sigkill')?.({ exitCode: 0, signal: 9 })
    exitHooks.get('n-sigterm')?.({ exitCode: 0, signal: 15 })
    exitHooks.get('n-code1')?.({ exitCode: 1, signal: 0 })

    expect(db.getNode('n-sigkill')).toMatchObject({ status: 'exited', exit_code: 137 })
    expect(db.getNode('n-sigterm')).toMatchObject({ status: 'exited', exit_code: 143 })
    expect(db.getNode('n-code1')).toMatchObject({ status: 'exited', exit_code: 1 })
    expect(isAbnormalExitStatus('exited', db.getNode('n-sigkill')?.exit_code)).toBe(true)
    expect(isAbnormalExitStatus('exited', db.getNode('n-sigterm')?.exit_code)).toBe(false)
    expect(isAbnormalExitStatus('exited', db.getNode('n-code1')?.exit_code)).toBe(true)

    await pty.stopAll({ graceful: false, waitMs: 5 })
  })
})
