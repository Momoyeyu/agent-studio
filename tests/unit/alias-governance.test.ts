import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { COMMANDS } from '../../src/cli/commands/index.ts'
import { USAGE } from '../../src/cli/format.ts'
import { CliAvailability } from '../../src/kernel/cli-availability.ts'
import { type CallerContext, dispatchRpc, type RpcDeps } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import {
  ensureNodeSessionSegment,
  latestSegment,
  listSessionSegments,
  loadNodeRef,
} from '../../src/kernel/db-session-segments.ts'
import { buildNativeCatalog } from '../../src/kernel/native-catalog.ts'
import { updateNodeSettings } from '../../src/kernel/node-settings.ts'
import {
  degradedNodeBrand,
  resolveNodePreset,
  resolvePreset,
} from '../../src/kernel/preset-resolution.ts'
import { buildNodeLaunch, resolveSessionCapturePreset } from '../../src/kernel/presets.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { resolvePresetBrand } from '../../src/renderer/src/native-controls-view.ts'
import {
  effectivePresetId,
  resolveHandoffInitialModel,
} from '../../src/renderer/src/node-settings-form.ts'
import { pickHandoffPresetId } from '../../src/renderer/src/preset-availability.ts'
import { resolveNodeBrand } from '../../src/shared/cli-flags.ts'
import { resolvePresetFallbackBrand } from '../../src/shared/presets.ts'
import type { AgentNode, CommandPreset, SessionIssue } from '../../src/shared/types.ts'

const tempDirs: string[] = []

const makeTempDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

const setup = async (options: { withCli?: boolean } = {}) => {
  const rootDir = makeTempDir('studio-alias-governance-')
  vi.stubEnv('AGENT_STUDIO_HOME', makeTempDir('studio-alias-home-'))
  const db = new StudioDb(':memory:')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  vi.spyOn(pty, 'start').mockResolvedValue()
  const cliAvailability = options.withCli
    ? new CliAvailability({
        getUserPath: async () => '',
        probeExecutable: () => '/usr/local/bin/claude',
      })
    : undefined
  const service = new StudioService(
    db,
    pty,
    {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    },
    undefined,
    cliAvailability
  )
  const deps: RpcDeps = { service, broadcast: () => {} }
  const master: CallerContext = { isMaster: true, node: null }
  const project = service.createProject({ name: 'proj', root_dir: rootDir })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'task',
    preset_id: 'claude',
  })
  return { db, pty, service, deps, master, task, root }
}

const addAlias = (db: StudioDb, id = 'wrapper-claude', base = 'claude') =>
  db.upsertPreset({
    id,
    base_preset_id: base,
    display_name: `Wrapper ${base}`,
    command: 'my-wrapper',
    args: [base],
  })

const recordSegment = (db: StudioDb, nodeId: string) => {
  const ref = loadNodeRef(db.db, nodeId)
  if (!ref) throw new Error(`missing node ${nodeId}`)
  return ensureNodeSessionSegment(db.db, ref)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('alias configuration is human-only', () => {
  it('rejects node tokens on preset.upsert and preset.delete while keeping reads open', async () => {
    const { db, deps, master, root } = await setup()
    const agent: CallerContext = { isMaster: false, node: root }
    const upsertBody = {
      id: 'agent-alias',
      base_preset_id: 'claude',
      display_name: 'Agent Alias',
      command: 'my-wrapper',
      args: ['claude'],
    }
    try {
      await expect(dispatchRpc('preset.upsert', upsertBody, agent, deps)).rejects.toThrow(
        'requires desktop/master permissions'
      )
      expect(db.getPreset('agent-alias')).toBeUndefined()

      const saved = (await dispatchRpc('preset.upsert', upsertBody, master, deps)) as CommandPreset
      expect(saved.id).toBe('agent-alias')

      await expect(
        dispatchRpc('preset.delete', { id: 'agent-alias' }, agent, deps)
      ).rejects.toThrow('requires desktop/master permissions')
      expect(db.getPreset('agent-alias')).toBeDefined()

      const listed = (await dispatchRpc('preset.list', {}, agent, deps)) as CommandPreset[]
      expect(listed.some((preset) => preset.id === 'agent-alias')).toBe(true)
      const models = (await dispatchRpc('preset.models', { preset_id: 'claude' }, agent, deps)) as {
        models: unknown[]
      }
      expect(Array.isArray(models.models)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('removes studio alias from the CLI registry and usage text', () => {
    expect(Object.keys(COMMANDS)).not.toContain('alias')
    expect(USAGE).not.toMatch(/studio\s+alias\b/)
  })
})

describe('nodes referencing a deleted alias degrade gracefully', () => {
  it('resolves the base brand from segment, builtin id, or startup command', () => {
    expect(resolvePresetFallbackBrand([], 'codex')).toBe('codex')
    expect(resolvePresetFallbackBrand([], 'gone-alias', { segmentBasePresetId: 'kimi' })).toBe(
      'kimi'
    )
    expect(resolvePresetFallbackBrand([], 'gone-alias', { startupCommand: 'gemini --yolo' })).toBe(
      'gemini'
    )
    expect(resolvePresetFallbackBrand([], 'gone-alias')).toBe('gone-alias')
    expect(resolvePresetBrand([{ id: 'live-alias', base_preset_id: 'qwen' }], 'live-alias')).toBe(
      'qwen'
    )
    expect(resolvePresetBrand([], 'gone-alias', { segmentBasePresetId: 'agy' })).toBe('agy')
  })

  it('launches a node whose alias was deleted on its base CLI with model, effort, and session_id intact', async () => {
    const { db, service } = await setup()
    try {
      addAlias(db, 'wrapper-claude', 'claude')
      const project = service.createProject({ name: 'p', root_dir: process.cwd() })
      const { root } = await service.createTask({
        project_id: project.id,
        name: 't',
        preset_id: 'wrapper-claude',
      })
      const sessionId = '11111111-2222-4333-8444-555555555555'
      db.updateNode(root.id, {
        model: 'claude-opus-4-5',
        mode: 'auto',
        effort: 'high',
        session_id: sessionId,
      })
      recordSegment(db, root.id)
      service.deletePreset('wrapper-claude')
      expect(db.getPreset('wrapper-claude')).toBeUndefined()

      const node = db.getNode(root.id) as AgentNode
      const resolved = resolveNodePreset(db, node)
      expect(resolved.preset.id).toBe('claude')
      expect(resolved.capabilities?.brand).toBe('claude')
      expect(degradedNodeBrand(db, node)).toBe('claude')

      const launch = buildNodeLaunch(db, {
        id: node.id,
        preset_id: node.preset_id,
        mode: node.mode,
        model: node.model,
        effort: node.effort,
        session_id: node.session_id,
      })
      expect(launch.command).toBe('claude')
      expect(launch.args).toContain('claude-opus-4-5')
      expect(launch.args).toContain('high')
      expect(launch.args).toContain('--resume')
      expect(launch.args).toContain(sessionId)
      expect(launch.args).not.toContain('my-wrapper')
    } finally {
      db.close()
    }
  })

  it('presents resolved_brand for orphaned nodes and feeds it to display helpers', async () => {
    const { db, service, pty, root } = await setup()
    try {
      expect(pty.presentNode(root).resolved_brand).toBeUndefined()

      addAlias(db, 'wrapper-kimi', 'kimi')
      db.updateNode(root.id, { preset_id: 'wrapper-kimi' })
      recordSegment(db, root.id)
      expect(degradedNodeBrand(db, db.getNode(root.id) as AgentNode)).toBeNull()

      service.deletePreset('wrapper-kimi')

      const presented = pty.presentNode(db.getNode(root.id) as AgentNode)
      expect(presented.resolved_brand).toBe('kimi')
      expect(resolveNodeBrand(presented, undefined, db.listPresets()).brand).toBe('kimi')
    } finally {
      db.close()
    }
  })

  it('falls back to the segment base when another brand alias has the deleted alias id as its display name', async () => {
    const { db, service, root } = await setup()
    try {
      addAlias(db, 'wrapper-claude', 'claude')
      db.updateNode(root.id, { preset_id: 'wrapper-claude' })
      recordSegment(db, root.id)
      db.upsertPreset({
        id: 'other-brand-alias',
        base_preset_id: 'codex',
        display_name: 'wrapper-claude',
        command: 'other-wrapper',
        args: ['codex'],
      })
      service.deletePreset('wrapper-claude')

      const node = db.getNode(root.id) as AgentNode
      const resolved = resolveNodePreset(db, node)
      expect(resolved.preset.id).toBe('claude')
      expect(resolved.capabilities?.brand).toBe('claude')

      expect(buildNodeLaunch(db, node).command).toBe('claude')
      expect(resolveSessionCapturePreset(db, node, 'claude')?.id).toBe('claude')
      const child = await service.recruit({ task_id: root.task_id, name: 'child', start: false })
      expect(child.preset_id).toBe('claude')
      const explicit = resolvePreset(db, 'wrapper-claude')
      expect(explicit.preset.id).toBe('other-brand-alias')
      expect(explicit.capabilities?.brand).toBe('codex')
    } finally {
      db.close()
    }
  })

  it('refreshes only affected tasks and keeps the original CLI through settings and handoff', async () => {
    const { db, service, task, root } = await setup()
    try {
      addAlias(db, 'my-kimi', 'kimi')
      db.updateNode(root.id, { preset_id: 'my-kimi', model: 'my-model', swarm: true })
      recordSegment(db, root.id)
      const changed = vi.spyOn(service.emit, 'nodes')
      service.deletePreset('my-kimi')
      expect(changed.mock.calls).toEqual([[task.id]])

      const presented = service.snapshot().nodes.find((node) => node.id === root.id)!
      const presets = db.listPresets()
      const source = effectivePresetId(presented)
      expect(source).toBe('kimi')
      expect(pickHandoffPresetId(presets, source)).toBe('kimi')
      expect(resolveHandoffInitialModel(presented, source)).toBe('my-model')
      const raw = service.requireNode(root.id)
      expect((await buildNativeCatalog(service, raw, {})).brand).toBe('kimi')
      const renamed = updateNodeSettings(service, {
        task_id: task.id,
        target: root.id,
        name: 'renamed',
      })
      expect(renamed).toMatchObject({ preset_id: 'my-kimi', resolved_brand: 'kimi', swarm: true })
      await service.handoffNode(
        { task_id: task.id, target: root.id, preset_id: source, restart: false },
        null
      )
      expect(service.requireNode(root.id)).toMatchObject({
        preset_id: 'kimi',
        model: 'my-model',
        swarm: true,
      })
    } finally {
      db.close()
    }
  })

  it('reuses the snapshot preset collection instead of loading a preset per node', async () => {
    const { db, service, root } = await setup()
    try {
      addAlias(db)
      db.updateNode(root.id, { preset_id: 'wrapper-claude' })
      const get = vi.spyOn(db, 'getPreset')
      const list = vi.spyOn(db, 'listPresets')
      service.snapshot()
      expect(get).not.toHaveBeenCalled()
      expect(list).toHaveBeenCalledTimes(1)
    } finally {
      db.close()
    }
  })

  it('still rejects unknown preset names when creating a node', async () => {
    const { db, service } = await setup()
    try {
      const project = service.createProject({ name: 'p2', root_dir: process.cwd() })
      await expect(
        service.createTask({ project_id: project.id, name: 't2', preset_id: 'no-such-preset' })
      ).rejects.toThrow(/Unknown preset/i)
    } finally {
      db.close()
    }
  })
})

describe('node.start surfaces real pre-spawn failures', () => {
  it('throws the underlying error when start fails without recording a session_issue', async () => {
    const { db, pty, service, task, root } = await setup()
    try {
      db.updateNode(root.id, { status: 'stopped' })
      vi.spyOn(pty, 'start').mockRejectedValue(new Error('spawn preflight exploded'))

      await expect(service.startNode(task.id, root.id)).rejects.toMatchObject({
        message: 'spawn preflight exploded',
        code: 'start_failed',
      })
      expect(db.getNode(root.id)?.status).toBe('stopped')
    } finally {
      db.close()
    }
  })

  it('still resolves with the node when the failure is recorded as a session_issue', async () => {
    const { db, pty, service, task, root } = await setup()
    try {
      const issue: SessionIssue = 'spawn_fault'
      db.updateNode(root.id, { status: 'stopped', session_issue: issue })
      vi.spyOn(pty, 'start').mockRejectedValue(new Error('spawn EACCES'))

      const started = await service.startNode(task.id, root.id)
      expect(started.id).toBe(root.id)
      expect(started.session_issue).toBe('spawn_fault')
    } finally {
      db.close()
    }
  })
})

describe('handoff and handoff return on a deleted alias', () => {
  const stubIdlePty = (pty: PtyManager) => {
    vi.spyOn(pty, 'flushSessionCapture').mockImplementation(() => null)
    vi.spyOn(pty, 'stop').mockResolvedValue()
    vi.spyOn(pty, 'appendNotice').mockImplementation(() => null)
    vi.spyOn(pty, 'submitPrompt').mockResolvedValue('delivered')
    vi.spyOn(pty, 'waitForProcessExit').mockResolvedValue('survived')
  }

  const stubLiveStart = (pty: PtyManager) => {
    vi.spyOn(pty, 'isLive').mockImplementation((nodeId) => pty.liveNodes.has(nodeId))
    return vi.spyOn(pty, 'start').mockImplementation(async (nodeId) => {
      pty.liveNodes.set(nodeId, {
        status: 'running',
        userStopped: false,
        disposed: true,
      } as unknown as LiveNode)
    })
  }

  it('switches a node whose alias was deleted when the target preset is unchanged', async () => {
    const { db, pty, service, task, root } = await setup({ withCli: true })
    try {
      addAlias(db, 'wrapper-claude', 'claude')
      db.updateNode(root.id, { preset_id: 'wrapper-claude' })
      recordSegment(db, root.id)
      service.deletePreset('wrapper-claude')

      stubIdlePty(pty)
      vi.spyOn(pty, 'isLive').mockReturnValue(false)
      const start = vi.spyOn(pty, 'start').mockResolvedValue()
      start.mockClear()

      const switched = await service.handoffNode({
        task_id: task.id,
        target: root.id,
        handoff: false,
      })
      expect(switched.node.id).toBe(root.id)
      expect(switched.node.preset_id).toBe('wrapper-claude')
      expect(start).toHaveBeenCalledTimes(1)

      const opened = latestSegment(db.db, root.id)
      expect(opened?.kind).toBe('launch')
      expect(opened?.preset_id).toBe('wrapper-claude')
      expect(opened?.base_preset_id).toBe('claude')

      const after = db.getNode(root.id) as AgentNode
      expect(degradedNodeBrand(db, after)).toBe('claude')
      expect(resolveNodePreset(db, after).preset.id).toBe('claude')
      db.updateNode(root.id, { status: 'stopped' })
      stubLiveStart(pty)
      await expect(service.startNode(task.id, root.id)).resolves.toBeDefined()
    } finally {
      db.close()
    }
  })

  it('recovers a node already carrying a null-base segment on a deleted alias', async () => {
    const { db, pty, service, task, root } = await setup({ withCli: true })
    try {
      addAlias(db, 'wrapper-claude', 'claude')
      db.updateNode(root.id, { preset_id: 'wrapper-claude' })
      const earlier = recordSegment(db, root.id)
      expect(earlier.base_preset_id).toBe('claude')
      service.deletePreset('wrapper-claude')

      const node = db.getNode(root.id) as AgentNode
      db.db
        .prepare(
          `INSERT INTO node_session_segments (
             id, node_id, task_id, seq, kind, preset_id, base_preset_id, session_id, cwd, started_at, ended_at, materialized
           ) VALUES ('seg_poisoned', ?, ?, ?, 'launch', 'wrapper-claude', NULL, NULL, ?, ?, ?, 0)`
        )
        .run(
          node.id,
          node.task_id,
          earlier.seq + 1,
          node.cwd,
          earlier.started_at + 1,
          earlier.started_at + 1
        )

      expect(latestSegment(db.db, root.id)?.base_preset_id).toBeNull()
      const poisoned = db.getNode(root.id) as AgentNode
      expect(degradedNodeBrand(db, poisoned)).toBe('claude')
      expect(resolveNodePreset(db, poisoned).preset.id).toBe('claude')
      db.updateNode(root.id, { status: 'stopped' })
      stubLiveStart(pty)
      await expect(service.startNode(task.id, root.id)).resolves.toBeDefined()
    } finally {
      db.close()
    }
  })

  it('returns to a predecessor session whose alias was deleted', async () => {
    const { db, pty, service, deps, master, task, root } = await setup({ withCli: true })
    try {
      const homeDir = makeTempDir('studio-alias-home-')
      vi.stubEnv('HOME', homeDir)
      const cwd = (db.getNode(root.id) as AgentNode).cwd
      const writeTranscript = (sessionId: string) => {
        const dir = join(homeDir, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, `${sessionId}.jsonl`),
          `{"type":"user","sessionId":"${sessionId}"}\n`
        )
      }
      stubIdlePty(pty)
      vi.spyOn(pty, 'isLive').mockReturnValue(true)

      addAlias(db, 'wrapper-claude', 'claude')
      db.updateNode(root.id, { preset_id: 'wrapper-claude' })
      recordSegment(db, root.id)
      expect(claimNodeSession(db, root.id, 'sess-a').ok).toBe(true)
      writeTranscript('sess-a')

      await service.handoffNode({
        task_id: task.id,
        target: root.id,
        handoff: true,
        preset_id: 'claude',
      })
      expect(claimNodeSession(db, root.id, 'sess-b').ok).toBe(true)
      writeTranscript('sess-b')

      service.deletePreset('wrapper-claude')
      const destination = latestSegment(db.db, root.id)
      await expect(
        dispatchRpc(
          'node.returnHandoff',
          { task_id: task.id, target: root.id, segment_id: destination?.id },
          master,
          deps
        )
      ).resolves.toBeDefined()
      expect(db.getNode(root.id)?.preset_id).toBe('wrapper-claude')
      expect(db.getNode(root.id)?.session_id).toBe('sess-a')
    } finally {
      db.close()
    }
  })

  it('still rejects a handoff to an explicitly requested nonexistent preset', async () => {
    const { db, pty, service, task, root } = await setup({ withCli: true })
    try {
      addAlias(db, 'wrapper-claude', 'claude')
      db.updateNode(root.id, { preset_id: 'wrapper-claude' })
      recordSegment(db, root.id)
      service.deletePreset('wrapper-claude')
      stubIdlePty(pty)
      const before = listSessionSegments(db.db, root.id).length

      await expect(
        service.handoffNode({
          task_id: task.id,
          target: root.id,
          handoff: false,
          preset_id: 'no-such-preset',
        })
      ).rejects.toThrow(/Unknown preset/i)
      expect(listSessionSegments(db.db, root.id)).toHaveLength(before)
    } finally {
      db.close()
    }
  })
})
