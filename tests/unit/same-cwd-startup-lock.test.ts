import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const dbs: StudioDb[] = []
const dirs: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const setup = () => {
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const cwd = mkdtempSync(join(tmpdir(), 'studio-lock-cwd-'))
  const otherCwd = mkdtempSync(join(tmpdir(), 'studio-lock-other-'))
  const configDir = mkdtempSync(join(tmpdir(), 'studio-lock-claude-'))
  dirs.push(cwd, otherCwd, configDir)
  vi.stubEnv('CLAUDE_CONFIG_DIR', configDir)
  const writeTranscript = (sessionId: string | null, nodeCwd: string) => {
    if (!sessionId) return
    const slug = nodeCwd.replace(/[^a-zA-Z0-9]/g, '-')
    const dir = join(configDir, 'projects', slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${sessionId}.jsonl`), '')
  }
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
    status: 'stopped',
    session_id: 'sess-root',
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
    'auth'
  )
  writeTranscript(root.session_id, cwd)
  const addPeer = (
    id: string,
    sessionId: string | null,
    peerCwd = cwd,
    status: AgentNode['status'] = 'stopped'
  ) => {
    writeTranscript(sessionId, peerCwd)
    return db.createNode({
      id,
      task_id: 't-1',
      parent_id: root.id,
      name: id,
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd: peerCwd,
      status,
      session_id: sessionId,
      last_active_at: null,
      exit_code: null,
    }).node
  }
  const live = new Map<string, LiveNode>()
  const arbiter = new SessionBindingArbiter(
    db,
    live,
    () => '',
    () => undefined
  )
  return { db, cwd, otherCwd, root, addPeer, live, arbiter }
}

describe('SessionBindingArbiter.needsSameCwdStartupLock', () => {
  it('skips the 8s lock when self and all active same-cwd peers hold distinct session_ids', () => {
    const { cwd, otherCwd, root, addPeer, live, arbiter } = setup()
    const peer = addPeer('n-peer', 'sess-peer', cwd, 'idle')
    addPeer('n-stopped', null)
    addPeer('n-other-cwd', null, otherCwd)
    live.set(peer.id, {
      nodeId: peer.id,
      boundSessionId: 'sess-peer',
      expectedInitialSessionId: null,
      capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
    } as unknown as LiveNode)
    expect(arbiter.needsSameCwdStartupLock(root)).toBe(false)
  })

  it('keeps the lock when self or an active same-cwd peer lacks a session_id', () => {
    const { cwd, root, addPeer, live, arbiter } = setup()
    addPeer('n-active', 'sess-peer', cwd, 'running')
    expect(arbiter.needsSameCwdStartupLock({ ...root, session_id: null })).toBe(true)

    const unbound = addPeer('n-unbound', null, cwd, 'starting')
    live.set(unbound.id, {
      nodeId: unbound.id,
      boundSessionId: null,
      expectedInitialSessionId: null,
      capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
    } as unknown as LiveNode)
    expect(arbiter.needsSameCwdStartupLock(root)).toBe(true)
  })

  it('keeps the lock when two active same-cwd nodes share the same session_id', () => {
    const { cwd, root, addPeer, arbiter } = setup()
    addPeer('n-dup', 'sess-root', cwd, 'idle')
    expect(arbiter.needsSameCwdStartupLock(root)).toBe(true)
  })

  it('treats pending recovery peers in the same cwd as active participants', () => {
    const { db, cwd, root, addPeer, arbiter } = setup()
    const unboundPending = addPeer('n-pending', null)
    const boundPending = addPeer('n-bound', 'sess-bound')
    const now = Date.now()
    const entryFor = (node: AgentNode) => ({
      node_id: node.id,
      task_id: node.task_id,
      project_id: db.listProjects()[0]?.id ?? '',
      node_name: node.name,
      source: 'shutdown' as const,
      was_status: 'running' as const,
      needs_continue: true,
      had_interaction: false,
      session_id: node.session_id,
      priority: 100,
      state: 'pending' as const,
      error: null,
      captured_at: now,
      continued_at: null,
      updated_at: now,
    })
    db.replaceRecoveryEntries([entryFor(root), entryFor(boundPending)])
    expect(arbiter.needsSameCwdStartupLock(root)).toBe(false)

    db.replaceRecoveryEntries([entryFor(root), entryFor(boundPending), entryFor(unboundPending)])
    expect(arbiter.needsSameCwdStartupLock(root)).toBe(true)
    expect(cwd).toBeTruthy()
  })

  it('serializes startup lock execution across tasks sharing a cwd while allowing other cwds in parallel', async () => {
    const { cwd, otherCwd, arbiter } = setup()
    const events: string[] = []
    let releaseFirst!: () => void
    const firstStarted = new Promise<void>((r) => {
      const first = arbiter.withSameCwdStartupLock('node-task-a', cwd, async () => {
        events.push('first:start')
        r()
        await new Promise<void>((done) => {
          releaseFirst = done
        })
        events.push('first:end')
      })
      void first
    })
    await firstStarted
    const secondDone = arbiter
      .withSameCwdStartupLock('node-task-b', cwd, async () => {
        events.push('second:start')
      })
      .then(() => events.push('second:done'))
    const parallelDone = arbiter
      .withSameCwdStartupLock('node-task-c', otherCwd, async () => {
        events.push('other-cwd:start')
      })
      .then(() => events.push('other-cwd:done'))
    await parallelDone
    await new Promise<void>((r) => setTimeout(r, 30))
    expect(events).toEqual(['first:start', 'other-cwd:start', 'other-cwd:done'])
    releaseFirst()
    await secondDone
    expect(events).toEqual([
      'first:start',
      'other-cwd:start',
      'other-cwd:done',
      'first:end',
      'second:start',
      'second:done',
    ])
  })
})
