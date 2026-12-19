import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { planHandoff } from '../../src/kernel/handoff-plan.ts'
import { updateNodeSettings } from '../../src/kernel/node-settings.ts'
import { buildNodeLaunch } from '../../src/kernel/presets.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const createHarness = () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-model-'))
  tempDirs.push(rootDir)
  const db = new StudioDb(':memory:')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  const startSpy = vi.spyOn(pty, 'start').mockResolvedValue()
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'models', root_dir: rootDir })
  return { db, pty, service, project, startSpy }
}

describe('model single source of truth', () => {
  it('passes --model on fresh launch, omits it on resume, and allows explicit applyModelOverride', async () => {
    const { db, service, project, startSpy } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'fresh',
        preset_id: 'claude',
        model: 'claude-sonnet-4-5',
      })
      const freshNode = db.getNode(root.id)
      expect(freshNode).toBeDefined()
      expect(buildNodeLaunch(db, root).args).toContain('--model')
      expect(buildNodeLaunch(db, root).args).toContain('claude-sonnet-4-5')

      const sessionId = '11111111-2222-4333-8444-555555555555'
      db.updateNode(root.id, { session_id: sessionId })
      const resumed = db.getNode(root.id)
      if (!resumed) throw new Error('missing node')
      const resumeArgs = buildNodeLaunch(db, resumed).args
      expect(resumeArgs).not.toContain('--model')
      expect(resumeArgs).toContain('--resume')

      await service.restartNode(task.id, root.id, undefined, { applyModelOverride: true })
      expect(startSpy).toHaveBeenCalledWith(root.id, { applyModelOverride: true })
    } finally {
      db.close()
    }
  })

  it('updates node settings without restarting the PTY and honors explicit null clears', async () => {
    const { db, service, project, startSpy } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'settings',
        preset_id: 'claude',
        model: 'claude-sonnet-4-5',
      })
      startSpy.mockClear()

      const renamed = updateNodeSettings(service, {
        task_id: task.id,
        target: root.id,
        name: 'configured',
        model: null,
        mode: 'auto',
      })
      expect(renamed.name).toBe('configured')
      expect(renamed.model).toBeNull()
      expect(renamed.mode).toBe('auto')

      const custom = updateNodeSettings(service, {
        task_id: task.id,
        target: root.id,
        startup_command: 'claude --model custom-model',
      })
      expect(custom.startup_command).toBe('claude --model custom-model')
      expect(custom.model).toBeNull()
      expect(custom.mode).toBe('default')

      const cleared = updateNodeSettings(service, {
        task_id: task.id,
        target: root.id,
        startup_command: '',
        model: 'claude-sonnet-4-5',
        mode: 'auto',
      })
      expect(cleared.startup_command).toBeNull()
      expect(cleared.model).toBe('claude-sonnet-4-5')
      expect(cleared.mode).toBe('auto')
      expect(startSpy).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it('keeps preset model and mode when the GUI sends startup_command: null and applies --model on explicit restart', async () => {
    const { db, service, project, startSpy } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'gui-settings',
        preset_id: 'claude',
        model: 'claude-opus-4-6',
        mode: 'auto',
      })
      startSpy.mockClear()
      const renamed = updateNodeSettings(service, {
        task_id: task.id,
        target: root.id,
        name: 'renamed',
        emoji: '🧭',
        preset_id: 'claude',
        model: 'claude-opus-4-6',
        mode: 'auto',
        startup_command: null,
      })
      expect(renamed.model).toBe('claude-opus-4-6')
      expect(renamed.mode).toBe('auto')
      expect(renamed.startup_command).toBeNull()
      expect(startSpy).not.toHaveBeenCalled()

      const sessionId = '11111111-2222-4333-8444-555555555555'
      db.updateNode(root.id, { session_id: sessionId })
      const updated = updateNodeSettings(service, {
        task_id: task.id,
        target: root.id,
        preset_id: 'claude',
        model: 'claude-fable-5-2',
        mode: 'default',
        startup_command: null,
      })
      expect(updated.model).toBe('claude-fable-5-2')

      const applyArgs = buildNodeLaunch(db, updated, {
        resume: true,
        applyModelOverride: true,
      }).args
      expect(applyArgs).toContain('--resume')
      expect(applyArgs.filter((arg) => arg === '--model')).toHaveLength(1)
      expect(applyArgs[applyArgs.indexOf('--model') + 1]).toBe('claude-fable-5-2')

      const resumeArgs = buildNodeLaunch(db, updated, { resume: true }).args
      expect(resumeArgs).toContain('--resume')
      expect(resumeArgs).not.toContain('--model')
    } finally {
      db.close()
    }
  })

  it('clears implicit model when switching CLI brand during handoff unless explicitly requested', async () => {
    const { db, pty, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'handoff-model',
        preset_id: 'claude',
        model: 'claude-sonnet-4-5',
      })
      const node = db.getNode(root.id)
      if (!node) throw new Error('missing node')
      const deps = {
        db,
        pty,
        resolvePresetId: service.resolvePresetId.bind(service),
      }
      const sameCli = planHandoff(deps, { task_id: task.id, target: root.id }, task, node, false)
      expect(sameCli.nextModel).toBe('claude-sonnet-4-5')

      const crossCli = planHandoff(
        deps,
        { task_id: task.id, target: root.id, preset_id: 'codex' },
        task,
        node,
        false
      )
      expect(crossCli.nextModel).toBeNull()

      const explicitCrossCli = planHandoff(
        deps,
        { task_id: task.id, target: root.id, preset_id: 'codex', model: 'gpt-5.3-codex' },
        task,
        node,
        false
      )
      expect(explicitCrossCli.nextModel).toBe('gpt-5.3-codex')
    } finally {
      db.close()
    }
  })

  it('keeps session-detected model across same-session resume and drops it on session switch', async () => {
    const { db, service, project } = createHarness()
    try {
      const { SessionBindingArbiter } = await import('../../src/kernel/session-binding.ts')
      const sessionA = '11111111-2222-4333-8444-555555555555'
      const sessionB = '22222222-3333-4444-8555-666666666666'
      const { root } = await service.createTask({
        project_id: project.id,
        name: 'session-model',
        preset_id: 'claude',
      })
      const nodeId = root.id

      const arbiter = new SessionBindingArbiter(
        db,
        new Map(),
        () => '',
        () => {}
      )
      const internal = arbiter as unknown as {
        models: {
          dropStale: (
            db: StudioDb,
            id: string,
            node: ReturnType<StudioDb['getNode']>,
            sid: string
          ) => void
        }
      }
      db.updateNode(nodeId, {
        session_id: sessionA,
        detected_model: 'claude-opus-4-6',
        detected_model_source: 'session',
      })
      const beforeResume = db.getNode(nodeId)
      if (!beforeResume) throw new Error('missing node')
      internal.models.dropStale(db, nodeId, beforeResume, sessionA)
      expect(db.getNode(nodeId)?.detected_model).toBe('claude-opus-4-6')
      expect(db.getNode(nodeId)?.detected_model_source).toBe('session')

      const switched = db.getNode(nodeId)
      if (!switched) throw new Error('missing node')
      internal.models.dropStale(db, nodeId, switched, sessionB)
      expect(db.getNode(nodeId)?.detected_model_source).not.toBe('session')
    } finally {
      db.close()
    }
  })
})
