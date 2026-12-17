import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { detectInteractivePrompt } from '../../src/kernel/input-writer.ts'
import { buildNodeLaunch } from '../../src/kernel/presets.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const createHarness = (startNodes = false) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-proj-'))
  tempDirs.push(rootDir)
  const db = new StudioDb(':memory:')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  if (!startNodes) {
    pty.start = async () => {}
  }
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  return { rootDir, db, pty, service }
}

describe('StudioService hierarchy & workspace isolation', () => {
  it('isolates multiple tasks in one directory and keeps git status clean', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const t1 = await service.createTask({
        project_id: project.id,
        name: 'artifact',
        preset_id: 'codex',
      })
      const t2 = await service.createTask({
        project_id: project.id,
        name: 'refactor',
        preset_id: 'claude',
      })
      expect(t1.task.id).not.toBe(t2.task.id)
      expect(existsSync(join(rootDir, '.agent-studio', 'tasks', t1.task.id, 'logs'))).toBe(true)
      expect(existsSync(join(rootDir, '.agent-studio', 'tasks', t2.task.id, 'logs'))).toBe(true)
      expect(readFileSync(join(rootDir, '.agent-studio', '.gitignore'), 'utf8')).toBe('*\n')
      expect(t1.root.role).toBe('worker')
    } finally {
      db.close()
    }
  })

  it('defaults the first node name to "worker" with topology-derived role and respects explicit names', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const omitted = await service.createTask({
        project_id: project.id,
        name: 'artifact',
        preset_id: 'claude',
      })
      expect(omitted.root.name).toBe('worker')
      expect(omitted.root.role).toBe('worker')

      const blank = await service.createTask({
        project_id: project.id,
        name: 'refactor',
        root_name: '   ',
        preset_id: 'codex',
      })
      expect(blank.root.name).toBe('worker')
      expect(blank.root.role).toBe('worker')

      const named = await service.createTask({
        project_id: project.id,
        name: 'review',
        root_name: 'architect',
        preset_id: 'claude',
      })
      expect(named.root.name).toBe('architect')
    } finally {
      db.close()
    }
  })

  it('persists first-class session_id on createTask and recruit and composes launch resume args', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const sessionId = '11111111-2222-4333-8444-555555555555'
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      db.upsertPreset({
        id: 'team-claude',
        base_preset_id: 'claude',
        display_name: 'Team Claude',
        command: 'claude-wrapper',
        args: [],
      })

      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'resume-root',
        preset_id: 'team-claude',
        mode: 'auto',
        model: 'claude-sonnet-4-5',
        session_id: `  ${sessionId}  `,
      })
      expect(root.session_id).toBe(sessionId)
      expect(db.getNode(root.id)?.session_id).toBe(sessionId)
      expect(buildNodeLaunch(db, root)).toMatchObject({
        command: 'claude-wrapper',
        args: ['--permission-mode', 'acceptEdits', '--resume', sessionId],
      })
      expect(buildNodeLaunch(db, root, { applyModelOverride: true }).args).toEqual([
        '--permission-mode',
        'acceptEdits',
        '--model',
        'claude-sonnet-4-5',
        '--resume',
        sessionId,
      ])

      const codexWorker = await service.recruit(
        {
          task_id: task.id,
          parent_id: root.id,
          name: 'codex-worker',
          preset_id: 'codex',
          mode: 'full-access',
          session_id: sessionId,
        },
        root.id
      )
      expect(codexWorker.session_id).toBe(sessionId)
      expect(buildNodeLaunch(db, codexWorker).args).toEqual([
        '--dangerously-bypass-approvals-and-sandbox',
        'resume',
        sessionId,
      ])

      const kimiWorker = await service.recruit(
        {
          task_id: task.id,
          parent_id: root.id,
          name: 'kimi-worker',
          preset_id: 'kimi',
          mode: 'default',
          session_id: 'session_9876543210abcdef',
        },
        root.id
      )
      expect(buildNodeLaunch(db, kimiWorker).args).toEqual([
        '--session',
        'session_9876543210abcdef',
      ])

      const blankSession = await service.recruit(
        {
          task_id: task.id,
          parent_id: root.id,
          name: 'fresh-worker',
          preset_id: 'claude',
          mode: 'default',
          session_id: '   ',
        },
        root.id
      )
      expect(blankSession.session_id).toBeNull()
      expect(buildNodeLaunch(db, blankSession).args).toEqual([
        '--session-id',
        expect.stringMatching(/^[0-9a-f-]{36}$/i),
      ])

      const customCmdWorker = await service.recruit(
        {
          task_id: task.id,
          parent_id: root.id,
          name: 'custom-cmd-worker',
          preset_id: 'claude',
          startup_command: 'claude --model opus',
          session_id: sessionId,
        },
        root.id
      )
      expect(customCmdWorker.session_id).toBeNull()
      expect(customCmdWorker.model).toBeNull()

      const customCmdTask = await service.createTask({
        project_id: project.id,
        name: 'custom-cmd-task',
        preset_id: 'claude',
        startup_command: 'claude --model opus',
        session_id: sessionId,
      })
      expect(customCmdTask.root.session_id).toBeNull()
    } finally {
      db.close()
    }
  })

  it('builds multi-level subtrees via --parent and auto-promotes leaders', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'artifact',
        preset_id: 'codex',
      })

      const leader3d = await service.recruit(
        { task_id: task.id, name: '3d', preset_id: 'codex' },
        root.id
      )
      const worker3d = await service.recruit(
        { task_id: task.id, parent_id: '@3d', name: '3d-worker', preset_id: 'codex' },
        root.id
      )
      const pm = await service.recruit(
        { task_id: task.id, parent_id: worker3d.id, name: 'pm', preset_id: 'claude' },
        root.id
      )

      expect(worker3d.parent_id).toBe(leader3d.id)
      expect(db.getNode(worker3d.id)?.role).toBe('leader')
      expect(pm.parent_id).toBe(worker3d.id)

      expect(service.resolveNode(task.id, `@${worker3d.id}`, root.id).id).toBe(worker3d.id)
      expect(service.resolveNode(task.id, 'parent', pm.id).id).toBe(worker3d.id)
      expect(service.resolveTargets(task.id, 'children', leader3d.id).map((n) => n.id)).toEqual([
        worker3d.id,
      ])

      await expect(service.deleteNode(task.id, '3d', { callerId: root.id })).rejects.toThrow(
        /child nodes/
      )

      const deleted = await service.deleteNode(task.id, '@3d', {
        recursive: true,
        callerId: root.id,
      })
      expect(deleted.deleted_ids).toHaveLength(3)
      expect(service.db.listNodes(task.id)).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('cascades task and project deletion across multi-level trees without FK errors', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'artifact',
        preset_id: 'codex',
      })
      const a = await service.recruit({ task_id: task.id, name: 'a', preset_id: 'codex' }, root.id)
      await service.recruit(
        { task_id: task.id, parent_id: a.id, name: 'b', preset_id: 'codex' },
        root.id
      )
      await service.deleteTask(task.id)
      expect(db.listNodes(task.id)).toHaveLength(0)

      const t2 = await service.createTask({
        project_id: project.id,
        name: 'second',
        preset_id: 'codex',
      })
      await service.recruit({ task_id: t2.task.id, name: 'x', preset_id: 'codex' }, t2.root.id)
      await service.deleteProject(project.id)
      expect(db.listProjects()).toHaveLength(0)
      expect(db.listTasks()).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it('reparents subtrees, updates leader/worker roles, guards cycles, and syncs task.json metadata', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'reorg',
        preset_id: 'codex',
      })

      const alpha = await service.recruit(
        { task_id: task.id, name: 'alpha', preset_id: 'codex' },
        root.id
      )
      const leaf = await service.recruit(
        { task_id: task.id, parent_id: alpha.id, name: 'leaf', preset_id: 'codex' },
        root.id
      )
      const beta = await service.recruit(
        { task_id: task.id, name: 'beta', preset_id: 'claude' },
        root.id
      )

      expect(db.getNode(alpha.id)?.role).toBe('leader')
      expect(db.getNode(beta.id)?.role).toBe('worker')

      // Move leaf from alpha -> beta: promotes beta to leader and demotes alpha back to worker.
      const move1 = service.moveNode(task.id, leaf.id, beta.id, root.id)
      expect(move1.promoted_root).toBe(false)
      expect(move1.node.parent_id).toBe(beta.id)
      expect(db.getNode(beta.id)?.role).toBe('leader')
      expect(db.getNode(alpha.id)?.role).toBe('worker')

      // Guard against cycles & self-moves.
      expect(() => service.moveNode(task.id, beta.id, leaf.id, root.id)).toThrow(/descendant/i)
      expect(() => service.moveNode(task.id, beta.id, beta.id, root.id)).toThrow(/itself/i)

      // Move subtree (beta + leaf) under alpha: alpha becomes leader again, leaf stays under beta.
      const move2 = service.moveNode(task.id, '@beta', '@alpha', root.id)
      expect(move2.promoted_root).toBe(false)
      expect(db.getNode(beta.id)?.parent_id).toBe(alpha.id)
      expect(db.getNode(leaf.id)?.parent_id).toBe(beta.id)
      expect(db.getNode(alpha.id)?.role).toBe('leader')
      expect(db.getNode(beta.id)?.role).toBe('leader')

      const manifestPath = join(rootDir, '.agent-studio', 'tasks', task.id, 'task.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        root_node_id: string
        nodes: Array<{ id: string; parent_id: string | null; role: string }>
      }
      expect(manifest.root_node_id).toBe(root.id)
      const byId = new Map(manifest.nodes.map((n) => [n.id, n]))
      expect(byId.get(alpha.id)).toMatchObject({ parent_id: root.id, role: 'leader' })
      expect(byId.get(beta.id)).toMatchObject({ parent_id: alpha.id, role: 'leader' })
      expect(byId.get(leaf.id)).toMatchObject({ parent_id: beta.id, role: 'worker' })
    } finally {
      db.close()
    }
  })

  it('rejects descendant cycles, moves top-level trees under other trees, and migrates root_node_id', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'forest-reorg',
        preset_id: 'codex',
      })

      const alpha = await service.recruit(
        { task_id: task.id, name: 'alpha', preset_id: 'codex' },
        root.id
      )
      const beta = await service.recruit(
        { task_id: task.id, parent_id: alpha.id, name: 'beta', preset_id: 'claude' },
        root.id
      )
      const leaf = await service.recruit(
        { task_id: task.id, parent_id: beta.id, name: 'leaf', preset_id: 'codex' },
        root.id
      )
      const peerRoot = await service.recruit(
        { task_id: task.id, root: true, name: 'peer-root', preset_id: 'codex' },
        root.id
      )
      expect(peerRoot.parent_id).toBeNull()
      expect(peerRoot.role).toBe('worker')

      // Moving any node under its own descendant is a cycle and must be rejected.
      expect(() => service.moveNode(task.id, root.id, beta.id, root.id)).toThrow(/descendant/i)
      expect(() => service.moveNode(task.id, alpha.id, leaf.id, root.id)).toThrow(/descendant/i)

      // Move the first top-level tree (root + alpha + beta + leaf) under the peer top-level node.
      const moved = service.moveNode(task.id, root.id, peerRoot.id, root.id)
      expect(moved.promoted_root).toBe(false)
      expect(moved.task.root_node_id).toBe(peerRoot.id)
      expect(db.getTask(task.id)?.root_node_id).toBe(peerRoot.id)

      expect(db.getNode(peerRoot.id)).toMatchObject({ parent_id: null, role: 'leader' })
      expect(db.getNode(root.id)).toMatchObject({ parent_id: peerRoot.id, role: 'leader' })
      expect(db.getNode(alpha.id)).toMatchObject({ parent_id: root.id, role: 'leader' })
      expect(db.getNode(beta.id)).toMatchObject({ parent_id: alpha.id, role: 'leader' })
      expect(db.getNode(leaf.id)).toMatchObject({ parent_id: beta.id, role: 'worker' })

      // Verify zero cycles: every node reaches peerRoot (the sole remaining top-level node).
      const all = db.listNodes(task.id)
      const byId = new Map(all.map((n) => [n.id, n]))
      for (const n of all) {
        const seen = new Set<string>()
        let cur = n
        while (cur.parent_id) {
          expect(seen.has(cur.id)).toBe(false)
          seen.add(cur.id)
          const parent = byId.get(cur.parent_id)
          if (!parent) throw new Error(`Missing parent ${cur.parent_id}`)
          cur = parent
        }
        expect(cur.id).toBe(peerRoot.id)
      }

      const manifestPath = join(rootDir, '.agent-studio', 'tasks', task.id, 'task.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        root_node_id: string
        nodes: Array<{ id: string; parent_id: string | null; role: string }>
      }
      expect(manifest.root_node_id).toBe(peerRoot.id)
      const manifestById = new Map(manifest.nodes.map((n) => [n.id, n]))
      expect(manifestById.get(peerRoot.id)).toMatchObject({ parent_id: null, role: 'leader' })
      expect(manifestById.get(root.id)).toMatchObject({ parent_id: peerRoot.id, role: 'leader' })
      expect(manifestById.get(leaf.id)).toMatchObject({ parent_id: beta.id, role: 'worker' })
    } finally {
      db.close()
    }
  })

  it('does not clobber live node statuses when another StudioDb handle opens the same file', async () => {
    const { rootDir } = createHarness()
    const dbFile = join(rootDir, 'studio-shared.db')
    const primary = new StudioDb(dbFile, { resetActiveStatuses: true })
    try {
      const pty = new PtyManager(
        primary,
        { onTerminal: () => {}, onNodesChanged: () => {} },
        () => ({})
      )
      pty.start = async () => {}
      const service = new StudioService(primary, pty, {
        projects: () => {},
        tasks: () => {},
        nodes: () => {},
        presets: () => {},
      })
      const project = service.createProject({ name: 'shared', root_dir: rootDir })
      const { root } = await service.createTask({
        project_id: project.id,
        name: 'live-task',
        preset_id: 'claude',
      })
      primary.updateNode(root.id, { status: 'running' })

      // Secondary DB reader (default options) must preserve active statuses.
      const reader = new StudioDb(dbFile)
      try {
        expect(reader.getNode(root.id)?.status).toBe('running')
      } finally {
        reader.close()
      }
      expect(primary.getNode(root.id)?.status).toBe('running')

      // Explicit kernel boot with resetActiveStatuses resets stale active statuses.
      const rebooted = new StudioDb(dbFile, { resetActiveStatuses: true })
      try {
        expect(rebooted.getNode(root.id)?.status).toBe('stopped')
      } finally {
        rebooted.close()
      }
    } finally {
      primary.close()
    }
  })

  it('sorts siblings alphabetically, reparents and promotes nodes, and syncs task.json', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'alphabetical',
        preset_id: 'claude',
      })

      await service.recruit({ task_id: task.id, name: 'worker-10', preset_id: 'codex' }, root.id)
      const w2 = await service.recruit(
        { task_id: task.id, name: 'Worker-2', preset_id: 'codex' },
        root.id
      )
      const alpha = await service.recruit(
        { task_id: task.id, name: 'alpha', preset_id: 'codex' },
        root.id
      )

      const childNames = (parentId: string | null) =>
        db
          .listNodes(task.id)
          .filter((n) => n.parent_id === parentId)
          .map((n) => n.name)

      expect(childNames(root.id)).toEqual(['alpha', 'Worker-2', 'worker-10'])
      expect(db.listChildren(root.id).map((n) => n.name)).toEqual([
        'alpha',
        'Worker-2',
        'worker-10',
      ])

      await service.renameNode(task.id, 'worker-10', 'Beta')
      expect(childNames(root.id)).toEqual(['alpha', 'Beta', 'Worker-2'])

      // Reparent alpha under Worker-2; reparenting onto the same parent is a no-op.
      const moved = service.moveNode(task.id, alpha.id, w2.id, root.id)
      expect(moved.promoted_root).toBe(false)
      expect(childNames(w2.id)).toEqual(['alpha'])
      expect(childNames(root.id)).toEqual(['Beta', 'Worker-2'])
      expect(db.getNode(w2.id)?.role).toBe('leader')
      service.moveNode(task.id, alpha.id, w2.id, root.id)
      expect(childNames(w2.id)).toEqual(['alpha'])

      // Cycle and self-move guards.
      expect(() => service.moveNode(task.id, w2.id, alpha.id, root.id)).toThrow(/descendant/i)
      expect(() => service.moveNode(task.id, w2.id, w2.id, root.id)).toThrow(/itself/i)

      // Promote alpha to the top-level forest.
      const promoted = service.moveNode(task.id, alpha.id, null, root.id)
      expect(promoted.promoted_root).toBe(true)
      expect(db.getNode(w2.id)?.role).toBe('worker')
      expect(childNames(null)).toEqual(['alpha', root.name])
      expect(db.getTask(task.id)?.root_node_id).toBe(root.id)

      const manifestPath = join(rootDir, '.agent-studio', 'tasks', task.id, 'task.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        root_node_id: string
        nodes: Array<{ name: string; parent_id: string | null }>
      }
      expect(manifest.root_node_id).toBe(root.id)
      expect(manifest.nodes.map((n) => n.name)).toEqual(['alpha', 'Beta', root.name, 'Worker-2'])
    } finally {
      db.close()
    }
  })
})

describe('StudioService interaction escalation state', () => {
  const trustScreen = (selected: 1 | 2) =>
    [
      'Do you trust the files in this folder?',
      '/Users/dev/project',
      `${selected === 1 ? '❯' : ' '} 1. Yes, I trust this folder`,
      `${selected === 2 ? '❯' : ' '} 2. No, exit`,
      'Enter to confirm · Esc to exit',
    ].join('\r\n')

  it('keeps escalation state across dialog updates without auto-injecting into the parent PTY', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'artifact',
        preset_id: 'codex',
      })
      const worker = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'worker', preset_id: 'codex' },
        root.id
      )

      const initial = detectInteractivePrompt(trustScreen(1), { preRendered: true })
      expect(initial?.kind).toBe('trust')
      service.handleInteractionChange(worker.id, initial)
      const originalId = service.getInteraction(worker.id)?.id
      expect(originalId).toBeTruthy()
      expect(service.getInteraction(worker.id)?.notified_parent_at).toBeNull()

      const escalated = service.escalateInteraction(
        task.id,
        worker.id,
        '请确认是否信任该目录',
        root.id
      )
      expect(escalated.escalated_to_user).toBe(true)
      expect(escalated.escalation_note).toBe('请确认是否信任该目录')

      const escalationsBefore = db
        .listMessages(task.id, worker.id)
        .filter((m) => m.body.includes('[交互上报用户]')).length
      expect(escalationsBefore).toBe(1)

      const moved = detectInteractivePrompt(trustScreen(2), { preRendered: true })
      expect(moved?.kind).toBe('trust')
      expect(moved?.excerpt).not.toBe(initial?.excerpt)
      service.handleInteractionChange(worker.id, moved)

      const after = service.getInteraction(worker.id)
      expect(after?.escalated_to_user).toBe(true)
      expect(after?.escalation_note).toBe('请确认是否信任该目录')
      expect(after?.id).toBe(originalId)
      expect(after?.notified_parent_at).toBeNull()
      const parentAutoAlerts = db
        .listMessages(task.id, root.id)
        .filter((m) => m.kind === 'system' && m.body.includes('[Agent Studio 交互待处理]')).length
      expect(parentAutoAlerts).toBe(0)
    } finally {
      db.close()
    }
  })

  it('restricts sendNodeKeys and escalateInteraction to descendant nodes while allowing desktop master access', async () => {
    const { rootDir, db, service, pty } = createHarness()
    try {
      pty.sendKeys = async () => ({ sent_steps: 1, screen_after: '' })
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'artifact',
        preset_id: 'codex',
      })
      const team = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'team', preset_id: 'codex' },
        root.id
      )
      const leaf = await service.recruit(
        { task_id: task.id, parent_id: team.id, name: 'leaf', preset_id: 'codex' },
        root.id
      )
      const sibling = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'sibling', preset_id: 'codex' },
        root.id
      )

      await expect(
        service.sendNodeKeys(task.id, leaf.id, { keys: ['enter'] }, team.id)
      ).resolves.toMatchObject({ node_id: leaf.id, sent_steps: 1 })
      expect(
        service.escalateInteraction(task.id, leaf.id, 'need user', team.id).escalated_to_user
      ).toBe(true)

      for (const forbiddenTarget of [root.id, team.id, sibling.id, leaf.id]) {
        await expect(
          service.sendNodeKeys(task.id, forbiddenTarget, { keys: ['enter'] }, leaf.id)
        ).rejects.toThrow(/descendant/i)
        expect(() => service.escalateInteraction(task.id, forbiddenTarget, 'bad', leaf.id)).toThrow(
          /descendant/i
        )
      }
      await expect(
        service.sendNodeKeys(task.id, leaf.id, { keys: ['enter'] }, sibling.id)
      ).rejects.toThrow(/descendant/i)
      expect(() => service.escalateInteraction(task.id, leaf.id, 'bad', sibling.id)).toThrow(
        /descendant/i
      )

      await expect(
        service.sendNodeKeys(task.id, leaf.id, { keys: ['enter'] }, null)
      ).resolves.toMatchObject({ sent_steps: 1 })
      expect(
        service.escalateInteraction(task.id, root.id, 'desktop check', null).escalated_to_user
      ).toBe(true)
    } finally {
      db.close()
    }
  })

  it('restricts startNode, stopNode, and restartNode to descendants and cancels wakes before restart', async () => {
    const { rootDir, db, service, pty } = createHarness()
    try {
      const calls: string[] = []
      vi.spyOn(pty.wakes, 'cancel').mockImplementation((nodeId) => {
        calls.push(`cancel:${nodeId}`)
      })
      const stopSpy = vi.spyOn(pty, 'stop').mockImplementation(async (nodeId) => {
        calls.push(`stop:${nodeId}`)
      })
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'lifecycle-acl',
        preset_id: 'codex',
      })
      const team = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'team', preset_id: 'codex' },
        root.id
      )
      const leaf = await service.recruit(
        { task_id: task.id, parent_id: team.id, name: 'leaf', preset_id: 'codex' },
        root.id
      )
      const sibling = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'sibling', preset_id: 'codex' },
        root.id
      )

      for (const forbiddenTarget of [root.id, team.id, sibling.id, leaf.id]) {
        await expect(service.startNode(task.id, forbiddenTarget, leaf.id)).rejects.toThrow(
          /descendant/i
        )
        await expect(service.stopNode(task.id, forbiddenTarget, leaf.id)).rejects.toThrow(
          /descendant/i
        )
        await expect(service.restartNode(task.id, forbiddenTarget, leaf.id)).rejects.toThrow(
          /descendant/i
        )
      }
      await expect(service.startNode(task.id, team.id, sibling.id)).rejects.toThrow(/descendant/i)
      await expect(service.stopNode(task.id, leaf.id, leaf.id)).rejects.toThrow(/yourself/i)
      expect(stopSpy).not.toHaveBeenCalled()

      await expect(service.startNode(task.id, leaf.id, team.id)).resolves.toMatchObject({
        id: leaf.id,
      })
      await expect(service.stopNode(task.id, leaf.id, root.id)).resolves.toMatchObject({
        id: leaf.id,
        user_stopped: 1,
      })

      calls.length = 0
      await expect(service.restartNode(task.id, leaf.id, root.id)).resolves.toMatchObject({
        id: leaf.id,
      })
      expect(calls).toEqual([`cancel:${leaf.id}`, `stop:${leaf.id}`])

      for (const desktopCaller of [null, undefined]) {
        await expect(service.startNode(task.id, root.id, desktopCaller)).resolves.toMatchObject({
          id: root.id,
        })
        await expect(
          service.restartNode(task.id, sibling.id, desktopCaller)
        ).resolves.toMatchObject({ id: sibling.id })
        await expect(service.stopNode(task.id, root.id, desktopCaller)).resolves.toMatchObject({
          id: root.id,
          user_stopped: 1,
        })
      }
    } finally {
      vi.restoreAllMocks()
      db.close()
    }
  })
})

describe('StudioService message envelope noise reduction (v0.5.0)', () => {
  it('keeps the <studio-message> header while dropping reply prompts on reports and discouraging ACKs on sends', async () => {
    const { rootDir, db, service, pty } = createHarness()
    const delivered: string[] = []
    pty.isLive = () => true
    pty.submitPrompt = async (_nodeId, payload) => {
      delivered.push(payload)
      return 'delivered'
    }
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'envelope',
        preset_id: 'claude',
      })
      const lead = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'dev-lead', preset_id: 'claude' },
        root.id
      )
      const worker = await service.recruit(
        { task_id: task.id, parent_id: lead.id, name: 'impl', preset_id: 'claude' },
        root.id
      )

      await service.send({
        task_id: task.id,
        from_node_id: worker.id,
        targets: [lead.id],
        kind: 'report',
        body: 'Done: kernel input ready.',
      })
      await service.send({
        task_id: task.id,
        from_node_id: lead.id,
        targets: [worker.id],
        kind: 'send',
        body: 'Please run the gates.',
      })

      expect(delivered).toHaveLength(2)
      expect(delivered[0]).toContain(
        `<studio-message from="impl" from_id="${worker.id}" kind="report">`
      )
      expect(delivered[0]).toContain('Done: kernel input ready.')
      expect(delivered[0]).toContain('No reply needed unless action is required.')
      expect(delivered[0]).not.toContain('Reply to')
      expect(delivered[0]).not.toContain('studio send')

      expect(delivered[1]).toContain(
        `<studio-message from="dev-lead" from_id="${lead.id}" kind="send">`
      )
      expect(delivered[1]).toContain('no ACKs')
      expect(delivered[1]).toContain(`studio send ${lead.id} "..."`)
      expect(delivered[1]).not.toContain('Reply to')
    } finally {
      db.close()
    }
  })
})
