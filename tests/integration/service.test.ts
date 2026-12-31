import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { listUnconfirmedUserMessages } from '../../src/kernel/db-user-messages.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { detectInteractivePrompt } from '../../src/kernel/input-writer.ts'
import { resolveTaskStorageDir } from '../../src/kernel/paths.ts'
import { buildNodeLaunch } from '../../src/kernel/presets.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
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
      expect(existsSync(join(resolveTaskStorageDir(t1.task), 'logs'))).toBe(true)
      expect(existsSync(join(resolveTaskStorageDir(t2.task), 'logs'))).toBe(true)
      expect(existsSync(join(rootDir, '.agent-studio'))).toBe(false)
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
        args: [
          '--permission-mode',
          'acceptEdits',
          '--model',
          'claude-sonnet-4-5',
          '--resume',
          sessionId,
        ],
      })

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
      await service.deleteProject(project.id, true)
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

      const move1 = service.moveNode(task.id, leaf.id, beta.id, root.id)
      expect(move1.promoted_root).toBe(false)
      expect(move1.node.parent_id).toBe(beta.id)
      expect(db.getNode(beta.id)?.role).toBe('leader')
      expect(db.getNode(alpha.id)?.role).toBe('worker')

      expect(() => service.moveNode(task.id, beta.id, leaf.id, root.id)).toThrow(/descendant/i)
      expect(() => service.moveNode(task.id, beta.id, beta.id, root.id)).toThrow(/itself/i)

      const move2 = service.moveNode(task.id, '@beta', '@alpha', root.id)
      expect(move2.promoted_root).toBe(false)
      expect(db.getNode(beta.id)?.parent_id).toBe(alpha.id)
      expect(db.getNode(leaf.id)?.parent_id).toBe(beta.id)
      expect(db.getNode(alpha.id)?.role).toBe('leader')
      expect(db.getNode(beta.id)?.role).toBe('leader')

      const manifestPath = join(resolveTaskStorageDir(task), 'task.json')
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

      expect(() => service.moveNode(task.id, root.id, beta.id, root.id)).toThrow(/descendant/i)
      expect(() => service.moveNode(task.id, alpha.id, leaf.id, root.id)).toThrow(/descendant/i)

      const moved = service.moveNode(task.id, root.id, peerRoot.id, root.id)
      expect(moved.promoted_root).toBe(false)
      expect(moved.task.root_node_id).toBe(peerRoot.id)
      expect(db.getTask(task.id)?.root_node_id).toBe(peerRoot.id)

      expect(db.getNode(peerRoot.id)).toMatchObject({ parent_id: null, role: 'leader' })
      expect(db.getNode(root.id)).toMatchObject({ parent_id: peerRoot.id, role: 'leader' })
      expect(db.getNode(alpha.id)).toMatchObject({ parent_id: root.id, role: 'leader' })
      expect(db.getNode(beta.id)).toMatchObject({ parent_id: alpha.id, role: 'leader' })
      expect(db.getNode(leaf.id)).toMatchObject({ parent_id: beta.id, role: 'worker' })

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

      const manifestPath = join(resolveTaskStorageDir(task), 'task.json')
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

      const reader = new StudioDb(dbFile)
      try {
        expect(reader.getNode(root.id)?.status).toBe('running')
      } finally {
        reader.close()
      }
      expect(primary.getNode(root.id)?.status).toBe('running')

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

      const moved = service.moveNode(task.id, alpha.id, w2.id, root.id)
      expect(moved.promoted_root).toBe(false)
      expect(childNames(w2.id)).toEqual(['alpha'])
      expect(childNames(root.id)).toEqual(['Beta', 'Worker-2'])
      expect(db.getNode(w2.id)?.role).toBe('leader')
      service.moveNode(task.id, alpha.id, w2.id, root.id)
      expect(childNames(w2.id)).toEqual(['alpha'])

      expect(() => service.moveNode(task.id, w2.id, alpha.id, root.id)).toThrow(/descendant/i)
      expect(() => service.moveNode(task.id, w2.id, w2.id, root.id)).toThrow(/itself/i)

      const promoted = service.moveNode(task.id, alpha.id, null, root.id)
      expect(promoted.promoted_root).toBe(true)
      expect(db.getNode(w2.id)?.role).toBe('worker')
      expect(childNames(null)).toEqual(['alpha', root.name])
      expect(db.getTask(task.id)?.root_node_id).toBe(root.id)

      const manifestPath = join(resolveTaskStorageDir(task), 'task.json')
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

  it('suppresses a dismissed prompt until it leaves the screen', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { root } = await service.createTask({
        project_id: project.id,
        name: 'trust',
        preset_id: 'claude',
      })
      const prompt = detectInteractivePrompt(trustScreen(1), { preRendered: true })
      expect(prompt?.kind).toBe('trust')
      service.handleInteractionChange(root.id, prompt)
      const original = service.getInteraction(root.id)
      expect(original?.id).toBeTruthy()

      service.dismissInteraction(root.id)
      service.handleInteractionChange(root.id, prompt)
      expect(service.getInteraction(root.id)).toBeNull()
      expect(service.snapshot().interactions).toEqual([])

      service.handleInteractionChange(root.id, null, prompt)
      service.handleInteractionChange(root.id, prompt)
      expect(service.getInteraction(root.id)).toMatchObject({ kind: 'trust' })
      expect(service.getInteraction(root.id)?.id).not.toBe(original?.id)
    } finally {
      db.close()
    }
  })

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
      expect(escalated.label).toBe('Workspace trust')
      expect(service.getInteraction(worker.id)?.label).toBe(initial?.label)
      expect(escalated.escalation_note).toBe('请确认是否信任该目录')

      const escalationsBefore = db
        .listMessages(task.id, worker.id)
        .filter((m) => m.body.includes('[interaction:escalated]')).length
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

  it('restricts startNode and restartNode to descendants and cancels wakes before restart', async () => {
    const { rootDir, db, service, pty } = createHarness()
    try {
      const calls: string[] = []
      vi.spyOn(pty.wakes, 'cancel').mockImplementation((nodeId) => {
        calls.push(`cancel:${nodeId}`)
      })
      const stopSpy = vi.spyOn(pty, 'stop').mockImplementation(async (nodeId) => {
        calls.push(`stop:${nodeId}`)
      })
      pty.start = async (nodeId) => {
        pty.liveNodes.set(nodeId, {
          status: 'running',
          userStopped: false,
          disposed: true,
        } as unknown as LiveNode)
      }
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
        await expect(service.restartNode(task.id, forbiddenTarget, leaf.id)).rejects.toThrow(
          /descendant/i
        )
      }
      await expect(service.startNode(task.id, team.id, sibling.id)).rejects.toThrow(/descendant/i)
      await expect(service.restartNode(task.id, leaf.id, leaf.id)).rejects.toThrow(/yourself/i)
      expect(stopSpy).not.toHaveBeenCalled()

      await expect(service.startNode(task.id, leaf.id, team.id)).resolves.toMatchObject({
        id: leaf.id,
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
      }
    } finally {
      vi.restoreAllMocks()
      db.close()
    }
  })
})

describe('interrupt/steer delivery over real kernel + PTY + studio CLI', () => {
  const execFileAsync = promisify(execFile)
  const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
  const cliEntry = resolve(import.meta.dirname, '../../src/cli/studio.ts')

  const waitFor = async (predicate: () => boolean, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('Timed out waiting for condition')
  }

  const withKernel = async (
    run: (ctx: {
      kernel: Awaited<ReturnType<typeof bootstrapKernel>>
      rootDir: string
      runCli: (nodeId: string, args: string[]) => Promise<string>
      startBusyWorker: (presetId: string) => Promise<{
        taskId: string
        rootId: string
        worker: Awaited<ReturnType<StudioService['recruit']>>
      }>
      peekWorker: (workerId: string) => string
    }) => Promise<void>
  ) => {
    const home = mkdtempSync(join(tmpdir(), 'studio-v081-home-'))
    const rootDir = mkdtempSync(join(tmpdir(), 'studio-v081-root-'))
    tempDirs.push(home, rootDir)
    const prevHome = process.env.AGENT_STUDIO_HOME
    const prevSkillHome = process.env.AGENT_STUDIO_SKILL_HOME
    let kernel: Awaited<ReturnType<typeof bootstrapKernel>> | null = null
    try {
      process.env.AGENT_STUDIO_HOME = home
      process.env.AGENT_STUDIO_SKILL_HOME = join(home, 'skill-home')
      kernel = await bootstrapKernel({
        dbPath: ':memory:',
        masterToken: 'master-test-token',
        autoRestore: false,
      })
      const activeKernel = kernel
      const fakeCliHome = {
        HOME: join(home, 'cli-home'),
        USERPROFILE: join(home, 'cli-home'),
      }
      const presets: Array<[string, string | null, Record<string, string>]> = [
        ['fake-kimi', 'kimi', { FAKE_CLI_FAMILY: 'kimi' }],
        ['fake-kimi-finite', 'kimi', { FAKE_CLI_FAMILY: 'kimi', FAKE_CLI_END_AFTER_STEERS: '2' }],
        ['fake-claude', 'claude', { FAKE_CLI_FAMILY: 'claude' }],
        ['fake-opencode', 'opencode', { FAKE_CLI_FAMILY: 'opencode' }],
        ['fake-qwen', 'qwen', { FAKE_CLI_FAMILY: 'qwen' }],
        ['fake-qwen-plain', 'qwen', { FAKE_CLI_FAMILY: 'qwen', FAKE_CLI_BRACKETED_PASTE: '0' }],
        ['fake-gemini', 'gemini', { FAKE_CLI_FAMILY: 'gemini', FAKE_CLI_BRACKETED_PASTE: '0' }],
        ['fake-stubborn', 'claude', { FAKE_CLI_FAMILY: 'stubborn' }],
      ]
      for (const [id, base, env] of presets) {
        activeKernel.service.upsertPreset({
          id,
          base_preset_id: base,
          display_name: id,
          command: process.execPath,
          args: [fixturePath],
          env: { ...env, ...fakeCliHome },
        })
      }
      const runCli = async (nodeId: string, args: string[]) => {
        const token = activeKernel.db.getNodeAuthToken(nodeId) ?? ''
        const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args], {
          env: {
            ...process.env,
            AGENT_STUDIO_URL: activeKernel.server.url,
            AGENT_STUDIO_TOKEN: token,
            AGENT_STUDIO_NODE_ID: nodeId,
          },
          timeout: 20000,
        })
        return stdout.trim()
      }
      const peekWorker = (workerId: string) => {
        const node = activeKernel.db.getNode(workerId)
        return node ? activeKernel.pty.peek(node, 40) : ''
      }
      const startBusyWorker = async (presetId: string) => {
        const project = activeKernel.service.createProject({
          name: `p-${presetId}`,
          root_dir: rootDir,
        })
        const { task, root } = await activeKernel.service.createTask({
          project_id: project.id,
          name: `t-${presetId}-${Math.random().toString(36).slice(2, 7)}`,
          root_name: 'boss',
          preset_id: 'fake-claude',
        })
        const worker = await activeKernel.service.recruit(
          { task_id: task.id, parent_id: root.id, name: 'worker', preset_id: presetId },
          root.id
        )
        await waitFor(() => peekWorker(worker.id).includes('FAKE READY worker'))
        await activeKernel.pty.submitPrompt(worker.id, 'BUSY')
        await waitFor(() => /Thinking|Working/.test(peekWorker(worker.id)))
        return { taskId: task.id, rootId: root.id, worker }
      }
      await run({ kernel: activeKernel, rootDir, runCli, startBusyWorker, peekWorker })
    } finally {
      if (kernel) await kernel.shutdown()
      if (prevHome === undefined) delete process.env.AGENT_STUDIO_HOME
      else process.env.AGENT_STUDIO_HOME = prevHome
      if (prevSkillHome === undefined) delete process.env.AGENT_STUDIO_SKILL_HOME
      else process.env.AGENT_STUDIO_SKILL_HOME = prevSkillHome
    }
  }

  it('keeps the <studio-message> header without inviting acknowledgments', async () => {
    await withKernel(async ({ kernel, rootDir, runCli }) => {
      const { service, pty } = kernel
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'envelope',
        preset_id: 'fake-claude',
      })
      const lead = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'dev-lead', preset_id: 'fake-claude' },
        root.id
      )
      const worker = await service.recruit(
        { task_id: task.id, parent_id: lead.id, name: 'impl', preset_id: 'fake-claude' },
        root.id
      )

      const report = await runCli(worker.id, ['report', 'Done: kernel input ready.'])
      const send = await runCli(lead.id, ['send', worker.id, 'Please run the gates.'])
      expect(JSON.parse(report)).toMatchObject([{ node_id: lead.id, delivery: 'delivered' }])
      expect(JSON.parse(send)).toMatchObject([{ node_id: worker.id, delivery: 'delivered' }])

      const receivedReport = () => pty.getSnapshotWithOffset(lead).data
      const receivedSend = () => pty.getSnapshotWithOffset(worker).data
      await waitFor(
        () => receivedReport().includes('No reply') && receivedSend().includes('no ACKs')
      )
      const fromWorker = receivedReport()
      const fromLead = receivedSend()
      expect(fromWorker.match(/<studio-message /g)).toHaveLength(1)
      expect(fromWorker).toContain(
        `<studio-message from="impl" from_id="${worker.id}" kind="report">`
      )
      expect(fromWorker).toContain('Done: kernel input ready.')
      expect(fromWorker).toContain('No reply needed unless action is required.')
      expect(fromWorker).not.toContain('Reply to')
      expect(fromWorker).not.toContain('studio send')
      expect(fromLead.match(/<studio-message /g)).toHaveLength(1)
      expect(fromLead).toContain(
        `<studio-message from="dev-lead" from_id="${lead.id}" kind="send">`
      )
      expect(fromLead).toContain('Please run the gates.')
      expect(fromLead).toContain('no ACKs')
      expect(fromLead).toContain(`studio send ${lead.id} "..."`)
      expect(fromLead).not.toContain('Reply to')
    })
  }, 30_000)

  it('steers a busy Kimi alias node via studio interrupt --message without Esc or queue', async () => {
    await withKernel(async ({ kernel, runCli, startBusyWorker, peekWorker }) => {
      const { taskId, rootId, worker } = await startBusyWorker('fake-kimi')
      const stdout = await runCli(rootId, [
        'interrupt',
        worker.id,
        '--message',
        'URGENT_KIMI_INTERRUPT',
      ])
      expect(stdout).toMatch(/^Steered worker \(.*\): message delivered into the running turn$/)
      await waitFor(() => peekWorker(worker.id).includes('STEERED[worker] via=ctrl-s'))
      const screen = peekWorker(worker.id)
      expect(screen).toContain('URGENT_KIMI_INTERRUPT')
      expect(screen).not.toContain('QUEUED[worker]')
      expect(screen).not.toContain('ESC[worker]')
      expect(screen).not.toContain('IDLE_ESC')
      expect(screen).not.toContain('INTERRUPTED[worker]')
      const messages = kernel.db.listMessages(taskId, worker.id)
      expect(messages.at(-1)?.delivery).toBe('delivered')
    })
  }, 30_000)

  it('keeps direct prompts to a transcript-less fake CLI unconfirmed across runtime settle and stop (#20)', async () => {
    await withKernel(async ({ kernel, rootDir, peekWorker }) => {
      const project = kernel.service.createProject({ name: 'p-fake-claude', root_dir: rootDir })
      const { task, root } = await kernel.service.createTask({
        project_id: project.id,
        name: 't-fake-claude-direct',
        root_name: 'boss',
        preset_id: 'fake-claude',
      })
      const worker = await kernel.service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'worker', preset_id: 'fake-claude' },
        root.id
      )
      await waitFor(() => peekWorker(worker.id).includes('FAKE READY worker'))

      const [sent] = await kernel.service.send({
        task_id: task.id,
        from_node_id: null,
        targets: [worker.id],
        kind: 'user',
        body: 'DIRECT_FAKE_PROMPT',
      })
      expect(sent?.delivery).toBe('delivered')
      await waitFor(() => peekWorker(worker.id).includes('ECHO[worker] DIRECT_FAKE_PROMPT'))
      // Wait for the live PTY's quiet-settle evaluation (our runtime confirmation trigger).
      await waitFor(() => kernel.pty.liveNodes.get(worker.id)?.quietTimer === null)

      const messageId = sent?.message_id ?? ''
      const readDelivery = () =>
        kernel.db
          .prepare('SELECT delivery, delivered_at FROM messages WHERE id = ?')
          .get(messageId) as { delivery: string; delivered_at: number | null } | undefined
      expect(readDelivery()).toMatchObject({ delivery: 'unconfirmed', delivered_at: null })
      expect(listUnconfirmedUserMessages(kernel.db, { nodeId: worker.id })).toEqual([])

      await kernel.pty.stop(worker.id)
      expect(readDelivery()).toMatchObject({ delivery: 'unconfirmed', delivered_at: null })
      expect(listUnconfirmedUserMessages(kernel.db, { nodeId: worker.id })).toEqual([])
      const failed = kernel.db
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE to_node_id = ? AND delivery = 'failed'")
        .get(worker.id) as { n: number }
      expect(failed.n).toBe(0)
    })
  }, 30_000)

  it('steers a busy Kimi node showing the queued-message panel (no spinner) instead of downgrading to Enter', async () => {
    await withKernel(async ({ kernel, runCli, startBusyWorker, peekWorker }) => {
      const { taskId, worker, rootId } = await startBusyWorker('fake-kimi')
      const direct = await kernel.service.send({
        task_id: taskId,
        from_node_id: null,
        targets: [worker.id],
        kind: 'user',
        body: 'HUMAN_QUEUED_NOTE',
      })
      expect(direct[0]?.delivery).toBe('delivered')
      await waitFor(() => peekWorker(worker.id).includes('↑ to edit · ctrl-s to steer immediately'))
      expect(peekWorker(worker.id)).toContain('QUEUED[worker] via=enter')
      expect(kernel.db.getNode(worker.id)?.status).toBe('running')

      const stdout = await runCli(rootId, [
        'interrupt',
        worker.id,
        '--message',
        'URGENT_OVER_QUEUE_PANEL',
      ])
      expect(stdout).toMatch(/^Steered worker \(.*\): message delivered into the running turn$/)
      await waitFor(() => peekWorker(worker.id).includes('URGENT_OVER_QUEUE_PANEL'))
      const screen = peekWorker(worker.id)
      expect(screen).toMatch(/STEERED\[worker\] via=ctrl-s .*URGENT_OVER_QUEUE_PANEL/)
      expect(screen).not.toMatch(/QUEUED\[worker\] via=enter .*URGENT_OVER_QUEUE_PANEL/)
      expect(screen).not.toContain('ESC[worker]')
      expect(screen).not.toContain('IDLE_ESC')
    })
  }, 30_000)

  it('covers send --interrupt and Chat/GUI urgent send on busy Kimi, preempts a waiting normal send, and keeps normal send non-steering', async () => {
    await withKernel(async ({ kernel, runCli, startBusyWorker, peekWorker }) => {
      const { taskId, rootId, worker } = await startBusyWorker('fake-kimi-finite')

      const normalPending = kernel.service.send({
        task_id: taskId,
        from_node_id: rootId,
        targets: [worker.id],
        kind: 'send',
        body: 'NORMAL_FOLLOWUP',
      })
      await new Promise((r) => setTimeout(r, 250))
      expect(peekWorker(worker.id)).not.toContain('NORMAL_FOLLOWUP')

      const guiUrgent = await kernel.service.send({
        task_id: taskId,
        from_node_id: null,
        targets: [worker.id],
        kind: 'user',
        body: 'GUI_URGENT_STEER',
        interrupt: true,
      })
      expect(guiUrgent[0]).toMatchObject({ delivery: 'delivered', interrupt: 'steered' })
      await waitFor(
        () =>
          peekWorker(worker.id).includes('STEERED[worker] via=ctrl-s') &&
          peekWorker(worker.id).includes('GUI_URGENT_STEER')
      )

      const cliOut = JSON.parse(
        await runCli(rootId, ['send', worker.id, '--interrupt', 'CLI_SEND_URGENT'])
      ) as Array<{ delivery: string; interrupt?: string }>
      expect(cliOut[0]).toMatchObject({ delivery: 'delivered', interrupt: 'steered' })
      await waitFor(() => peekWorker(worker.id).includes('TURN_DONE[worker]'))
      expect(peekWorker(worker.id)).toContain('CLI_SEND_URGENT')

      const normalResult = await normalPending
      expect(normalResult[0]).toMatchObject({ delivery: 'queued', reason: 'preempted' })
      await waitFor(() => peekWorker(worker.id).includes('NORMAL_FOLLOWUP'), 9000)
      const screen = peekWorker(worker.id)
      expect(screen).toContain('ECHO[worker]')
      expect(screen).not.toContain('ESC[worker]')
      expect(screen).not.toContain('IDLE_ESC')
    })
  }, 30_000)

  it('flushes an ordinary send preempted by a pure studio interrupt once the turn stops', async () => {
    await withKernel(async ({ kernel, runCli, startBusyWorker, peekWorker }) => {
      const { taskId, rootId, worker } = await startBusyWorker('fake-claude')
      const normalPending = kernel.service.send({
        task_id: taskId,
        from_node_id: rootId,
        targets: [worker.id],
        kind: 'send',
        body: 'QUEUED_BEFORE_INTERRUPT',
      })
      await new Promise((r) => setTimeout(r, 250))
      expect(peekWorker(worker.id)).not.toContain('QUEUED_BEFORE_INTERRUPT')

      const pureOut = await runCli(rootId, ['interrupt', worker.id])
      expect(pureOut).toMatch(/^Interrupted worker \(.*\)$/)
      const normalResult = await normalPending
      expect(normalResult[0]).toMatchObject({ delivery: 'queued', reason: 'preempted' })

      await waitFor(() => peekWorker(worker.id).includes('QUEUED_BEFORE_INTERRUPT'), 6000)
      const screen = peekWorker(worker.id)
      expect(screen).toContain('ECHO[worker]')
      expect(screen).toContain('total=1')
      expect(screen).not.toContain('IDLE_ESC')
      await waitFor(
        () =>
          kernel.db
            .listMessages(taskId, worker.id)
            .find((m) => m.body === 'QUEUED_BEFORE_INTERRUPT')?.delivery === 'delivered',
        4000
      )
    })
  }, 30_000)

  it('interrupts a busy Claude node with a single Esc via send --interrupt (no double-Esc rewind)', async () => {
    await withKernel(async ({ runCli, startBusyWorker, peekWorker }) => {
      const { rootId, worker } = await startBusyWorker('fake-claude')
      const out = JSON.parse(
        await runCli(rootId, ['send', worker.id, '--interrupt', 'URGENT_CLAUDE'])
      ) as Array<{ delivery: string; interrupt?: string }>
      expect(out[0]).toMatchObject({ delivery: 'delivered', interrupt: 'interrupted' })
      await waitFor(() => peekWorker(worker.id).includes('URGENT_CLAUDE'))
      const screen = peekWorker(worker.id)
      expect(screen).toContain('ESC[worker] count=1 total=1')
      expect(screen).toContain('INTERRUPTED[worker] count=1')
      expect(screen).not.toContain('total=2')
      expect(screen).not.toContain('IDLE_ESC')
      expect(screen).toContain('ECHO[worker]')
    })
  }, 30_000)

  it('interrupts a busy OpenCode node with two separated Esc writes (pure interrupt and --message)', async () => {
    await withKernel(async ({ kernel, runCli, startBusyWorker, peekWorker }) => {
      const { rootId, worker } = await startBusyWorker('fake-opencode')
      const pureOut = await runCli(rootId, ['interrupt', worker.id])
      expect(pureOut).toMatch(/^Interrupted worker \(.*\)$/)
      await waitFor(() => peekWorker(worker.id).includes('INTERRUPTED[worker] count=1'))
      expect(peekWorker(worker.id)).toContain('ESC[worker] count=2 total=2')
      expect(peekWorker(worker.id)).not.toContain('ALT_ESC_IGNORED')
      expect(peekWorker(worker.id)).not.toContain('IDLE_ESC')

      await kernel.pty.submitPrompt(worker.id, 'BUSY')
      await waitFor(() => /Working/.test(peekWorker(worker.id)))
      const msgOut = await runCli(rootId, ['interrupt', worker.id, '--message', 'URGENT_OPENCODE'])
      expect(msgOut).toMatch(/^Interrupted worker \(.*\): message delivered$/)
      await waitFor(() => peekWorker(worker.id).includes('URGENT_OPENCODE'))
      const screen = peekWorker(worker.id)
      expect(screen).toContain('INTERRUPTED[worker] count=2')
      expect(screen).toContain('total=4')
      expect(screen).not.toContain('IDLE_ESC')
    })
  }, 30_000)

  it('steers busy Qwen nodes with native Enter (bracketed and plain paste) and no Esc', async () => {
    await withKernel(async ({ runCli, startBusyWorker, peekWorker }) => {
      for (const [presetId, body] of [
        ['fake-qwen', 'URGENT_QWEN'],
        ['fake-qwen-plain', 'URGENT_QWEN_PLAIN'],
      ] as const) {
        const { rootId, worker } = await startBusyWorker(presetId)
        const out = await runCli(rootId, ['interrupt', worker.id, '--message', body])
        expect(out).toMatch(/^Steered worker/)
        await waitFor(
          () =>
            peekWorker(worker.id).includes('STEERED[worker] via=enter') &&
            peekWorker(worker.id).includes(body)
        )
        expect(peekWorker(worker.id)).not.toContain('ESC[worker]')
        expect(peekWorker(worker.id)).not.toContain('IDLE_ESC')
      }
    })
  }, 30_000)

  it('cancels a busy Gemini node showing "esc to cancel" with a single Esc and delivers', async () => {
    await withKernel(async ({ runCli, startBusyWorker, peekWorker }) => {
      const { rootId, worker } = await startBusyWorker('fake-gemini')
      expect(peekWorker(worker.id)).toContain('esc to cancel')
      const out = await runCli(rootId, ['interrupt', worker.id, '--message', 'URGENT_GEMINI'])
      expect(out).toMatch(/^Interrupted worker \(.*\): message delivered$/)
      await waitFor(
        () =>
          peekWorker(worker.id).includes('ECHO[worker]') &&
          peekWorker(worker.id).includes('URGENT_GEMINI')
      )
      const screen = peekWorker(worker.id)
      expect(screen).toContain('ESC[worker] count=1 total=1')
      expect(screen).toContain('INTERRUPTED[worker] count=1')
      expect(screen).not.toContain('total=2')
      expect(screen).not.toContain('IDLE_ESC')
    })
  }, 30_000)

  it('honestly reports queued/still_busy when a stubborn busy CLI ignores Esc', async () => {
    await withKernel(async ({ runCli, startBusyWorker, peekWorker }) => {
      const { rootId, worker } = await startBusyWorker('fake-stubborn')
      const out = await runCli(rootId, ['interrupt', worker.id, '--message', 'STUBBORN_MSG'])
      expect(out).toMatch(
        /^Queued for worker \(.*\): turn did not stop in time; message left in the CLI queue$/
      )
      await waitFor(() => peekWorker(worker.id).includes('QUEUED[worker] via=enter'))
      expect(peekWorker(worker.id)).toContain('STUBBORN_MSG')
      expect(peekWorker(worker.id)).not.toContain('INTERRUPTED[worker]')

      const pureOut = await runCli(rootId, ['interrupt', worker.id])
      expect(pureOut).toMatch(/^Interrupt sent to worker \(.*\): turn is still busy$/)
    })
  }, 30_000)

  it('reports already idle without sending Esc on an idle node, and not_running on a stopped node', async () => {
    await withKernel(async ({ kernel, rootDir, runCli, peekWorker }) => {
      const project = kernel.service.createProject({ name: 'idle-proj', root_dir: rootDir })
      const { task, root } = await kernel.service.createTask({
        project_id: project.id,
        name: 'idle-task',
        preset_id: 'fake-kimi',
      })
      const idleWorker = await kernel.service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'idler', preset_id: 'fake-kimi' },
        root.id
      )
      await waitFor(() => peekWorker(idleWorker.id).includes('FAKE READY idler'))
      const idleOut = await runCli(root.id, ['interrupt', idleWorker.id])
      expect(idleOut).toMatch(/is already idle \(nothing to interrupt\)$/)
      expect(peekWorker(idleWorker.id)).not.toContain('IDLE_ESC')

      const stoppedWorker = await kernel.service.recruit(
        {
          task_id: task.id,
          parent_id: root.id,
          name: 'stopped',
          preset_id: 'fake-kimi',
          start: false,
        },
        root.id
      )
      const stoppedOut = await runCli(root.id, ['interrupt', stoppedWorker.id])
      expect(stoppedOut).toMatch(/is not running \(no active turn to interrupt\)$/)
      const stoppedMsgOut = await runCli(root.id, [
        'interrupt',
        stoppedWorker.id,
        '--message',
        'NO_AUTO_START',
      ])
      expect(stoppedMsgOut).toMatch(/^Interrupt failed for stopped \(.*\): node is not running$/)
    })
  }, 30_000)
})
