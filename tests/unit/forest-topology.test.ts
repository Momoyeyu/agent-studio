import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseArgs } from '../../src/cli/args.ts'
import { USAGE } from '../../src/cli/format.ts'
import { dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const createHarness = () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-forest-'))
  tempDirs.push(rootDir)
  const db = new StudioDb(':memory:')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'forest', root_dir: rootDir })
  return { db, service, project }
}

describe('multi-root forest & topology-derived roles', () => {
  it.each([
    'task',
    'project',
  ] as const)('clears an unmatched escalation when deleting its %s', async (scope) => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'interaction',
        preset_id: 'claude',
      })
      service.escalateInteraction(task.id, root.id, 'Needs a decision')

      if (scope === 'task') await service.deleteTask(task.id)
      else await service.deleteProject(project.id, true)

      expect(service.getInteraction(root.id)).toBeNull()
      expect(service.snapshot().interactions).toEqual([])
    } finally {
      db.close()
    }
  })

  it('creates multiple top-level peers with --root and auto-increments default worker names', async () => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'peers',
        preset_id: 'claude',
      })
      expect(root).toMatchObject({ name: 'worker', role: 'worker', parent_id: null })

      const second = await service.recruit(
        { task_id: task.id, root: true, name: 'worker', preset_id: 'codex' },
        root.id
      )
      const third = await service.recruit(
        { task_id: task.id, root: true, name: '   ', preset_id: 'claude' },
        root.id
      )

      expect(second).toMatchObject({ name: 'worker-2', role: 'worker', parent_id: null })
      expect(third).toMatchObject({ name: 'worker-3', role: 'worker', parent_id: null })
      expect(second.cwd).toBe(project.root_dir)
      expect(db.getNode(root.id)?.role).toBe('worker')
      expect(
        db
          .listNodes(task.id)
          .filter((n) => n.parent_id === null)
          .map((n) => n.name)
      ).toEqual(['worker', 'worker-2', 'worker-3'])

      await expect(
        service.recruit(
          { task_id: task.id, root: true, parent_id: root.id, name: 'bad', preset_id: 'claude' },
          root.id
        )
      ).rejects.toThrow(/--root/)
    } finally {
      db.close()
    }
  })

  it('derives leader/worker purely from children and normalizes stale roles on DB open', async () => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'roles',
        preset_id: 'claude',
      })
      const child = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'child', preset_id: 'claude' },
        root.id
      )
      expect(db.getNode(root.id)?.role).toBe('leader')
      expect(db.getNode(child.id)?.role).toBe('worker')

      await service.deleteNode(task.id, child.id)
      expect(db.getNode(root.id)?.role).toBe('worker')

      db.prepare("UPDATE nodes SET role = 'leader' WHERE id = ?").run(root.id)
      const reopened = new StudioDb(':memory:')
      reopened.close()
      const { normalizeTopologyRoles } = await import('../../src/kernel/topology-roles.ts')
      normalizeTopologyRoles(db)
      expect(db.getNode(root.id)?.role).toBe('worker')
    } finally {
      db.close()
    }
  })

  it('refuses deleting the last node and migrates root_node_id when a top-level anchor is deleted', async () => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'delete-guard',
        preset_id: 'claude',
      })
      await expect(service.deleteNode(task.id, root.id)).rejects.toThrow(/last remaining node/i)

      const peer = await service.recruit(
        { task_id: task.id, root: true, name: 'peer', preset_id: 'codex' },
        root.id
      )
      const child = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'child', preset_id: 'claude' },
        root.id
      )
      await expect(service.deleteNode(task.id, root.id)).rejects.toThrow(/child nodes/i)

      await service.deleteNode(task.id, child.id)
      await service.deleteNode(task.id, root.id)
      expect(db.getTask(task.id)?.root_node_id).toBe(peer.id)
      expect(db.listNodes(task.id).map((n) => n.id)).toEqual([peer.id])

      await expect(service.deleteNode(task.id, peer.id, { recursive: true })).rejects.toThrow(
        /last remaining node/i
      )
    } finally {
      db.close()
    }
  })

  it('promotes a child to the alphabetical top-level forest and keeps a creation-ordered anchor', async () => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'root-zone',
        preset_id: 'claude',
      })
      const peer = await service.recruit(
        { task_id: task.id, root: true, name: 'peer', preset_id: 'claude' },
        root.id
      )
      const child = await service.recruit(
        { task_id: task.id, parent_id: peer.id, name: 'child', preset_id: 'claude' },
        root.id
      )
      const roots = () =>
        db
          .listNodes(task.id)
          .filter((n) => n.parent_id === null)
          .map((n) => n.name)

      expect(service.moveNode(task.id, root.id, null)).toMatchObject({ promoted_root: false })

      expect(service.moveNode(task.id, child.id, null)).toMatchObject({ promoted_root: true })
      expect(roots()).toEqual(['child', 'peer', 'worker'])
      expect(db.getNode(peer.id)?.role).toBe('worker')
      expect(db.getTask(task.id)?.root_node_id).toBe(root.id)

      // Renaming the earliest-created root keeps it as the stable task anchor.
      await service.renameNode(task.id, root.id, 'zebra')
      expect(roots()).toEqual(['child', 'peer', 'zebra'])
      expect(db.getTask(task.id)?.root_node_id).toBe(root.id)

      // Nesting the anchor under another root migrates root_node_id by creation order, not alphabet.
      service.moveNode(task.id, root.id, peer.id)
      expect(roots()).toEqual(['child', 'peer'])
      expect(db.getTask(task.id)?.root_node_id).toBe(peer.id)
    } finally {
      db.close()
    }
  })

  it('parses --root as a boolean CLI flag and drops --role from recruit usage', () => {
    const parsed = parseArgs(['recruit', '--root', '--name', 'peer', '--preset', 'claude'])
    expect(parsed.command).toBe('recruit')
    expect(parsed.flags.root).toBe(true)
    expect(parsed.flags.name).toBe('peer')
    expect(USAGE).toContain('[--parent <target> | --root]')
    expect(USAGE).not.toContain('--role')
  })

  it('ignores legacy role flags on node.recruit and always derives worker from topology', async () => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'roles',
        preset_id: 'claude',
      })
      const recruited = (await dispatchRpc(
        'node.recruit',
        { task_id: task.id, root: true, name: 'legacy', role: 'leader', start: false },
        { isMaster: false, node: root },
        { service, broadcast: () => {} }
      )) as AgentNode
      expect(recruited.role).toBe('worker')
    } finally {
      db.close()
    }
  })
})
