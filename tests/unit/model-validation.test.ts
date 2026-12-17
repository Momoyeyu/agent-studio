import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type CallerContext, dispatchRpc, type RpcDeps } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  assertModelSaveAllowed,
  isExplicitModelNotFoundError,
  unlistedModelWarning,
} from '../../src/kernel/model-validation.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode, CommandPreset, PresetModelsResult } from '../../src/shared/types.ts'

const tempDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('pure tiered model validation helpers', () => {
  it('recognizes only explicit 404 model_not_found backend errors as hard rejections', () => {
    expect(isExplicitModelNotFoundError({ status: 404, code: 'model_not_found' })).toBe(true)
    expect(
      isExplicitModelNotFoundError({
        statusCode: 404,
        error: { type: 'model_not_found', message: 'The model does not exist' },
      })
    ).toBe(true)
    expect(
      isExplicitModelNotFoundError(new Error('404 {"error":{"code":"model_not_found"}}'))
    ).toBe(true)
    expect(
      isExplicitModelNotFoundError({
        message: 'Request failed',
        cause: { status: 404, code: 'model_not_found' },
      })
    ).toBe(true)

    expect(isExplicitModelNotFoundError({ status: 404, message: '404 page not found' })).toBe(false)
    expect(isExplicitModelNotFoundError({ status: 404, message: 'Not Found: /v1/models' })).toBe(
      false
    )
    expect(isExplicitModelNotFoundError({ status: 200, code: 'model_not_found' })).toBe(false)
    expect(isExplicitModelNotFoundError({ status: 429, message: 'rate limited' })).toBe(false)
    expect(isExplicitModelNotFoundError(null)).toBe(false)
    expect(isExplicitModelNotFoundError(undefined)).toBe(false)
  })

  it('throws from assertModelSaveAllowed only for explicit 404 model_not_found on a non-empty model', () => {
    expect(() =>
      assertModelSaveAllowed('future-model', { status: 404, code: 'model_not_found' })
    ).toThrow('404 model_not_found')
    expect(() =>
      assertModelSaveAllowed('future-model', { status: 404, message: '404 page not found' })
    ).not.toThrow()
    expect(() => assertModelSaveAllowed('future-model')).not.toThrow()
    expect(() =>
      assertModelSaveAllowed(null, { status: 404, code: 'model_not_found' })
    ).not.toThrow()
  })

  it('emits non-blocking warnings only when a non-empty discovered list lacks the selected model', () => {
    const models = [{ id: 'claude-sonnet-4-5' }, { id: 'claude-opus-4-5' }]
    expect(unlistedModelWarning('gateway-custom-model', models)).toContain('gateway-custom-model')
    expect(unlistedModelWarning('claude-sonnet-4-5', models)).toBeNull()
    expect(unlistedModelWarning('gateway-custom-model', [])).toBeNull()
    expect(unlistedModelWarning('', models)).toBeNull()
    expect(unlistedModelWarning(null, models)).toBeNull()
  })
})

describe('preset upsert and node.updateSettings tiered model validation', () => {
  const setup = async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'studio-tiered-model-'))
    tempDirs.push(rootDir)
    const db = new StudioDb(':memory:')
    const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
    vi.spyOn(pty, 'start').mockResolvedValue()
    const service = new StudioService(db, pty, {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    })
    const deps: RpcDeps = { service, broadcast: () => {} }
    const master: CallerContext = { isMaster: true, node: null }
    const project = service.createProject({ name: 'tiered', root_dir: rootDir })
    const { task, root } = await service.createTask({
      project_id: project.id,
      name: 'tiered-task',
      preset_id: 'claude',
      model: 'claude-sonnet-4-5',
    })
    return { db, deps, master, task, root }
  }

  it('never blocks saving presets or aliases whose --model is absent from the discovered list', async () => {
    const { db, deps, master } = await setup()
    try {
      const saved = (await dispatchRpc(
        'preset.upsert',
        {
          id: 'my-gateway-claude',
          base_preset_id: 'claude',
          display_name: 'Gateway Claude',
          command: 'claude',
          args: ['--model', 'unlisted-gateway-model'],
          env: {},
        },
        master,
        deps
      )) as CommandPreset
      expect(saved.id).toBe('my-gateway-claude')
      expect(saved.base_preset_id).toBe('claude')

      const baseModels = (await dispatchRpc(
        'preset.models',
        { preset_id: 'claude' },
        master,
        deps
      )) as PresetModelsResult
      expect(baseModels.models.length).toBeGreaterThan(0)
      expect(baseModels.models.some((item) => item.id === 'unlisted-gateway-model')).toBe(false)
      expect(unlistedModelWarning('unlisted-gateway-model', baseModels.models)).toContain(
        'unlisted-gateway-model'
      )
    } finally {
      db.close()
    }
  })

  it('hard-blocks preset.upsert only on explicit 404 model_not_found, not bare /v1/models 404', async () => {
    const { db, deps, master } = await setup()
    try {
      await expect(
        dispatchRpc(
          'preset.upsert',
          {
            id: 'blocked-preset',
            base_preset_id: 'claude',
            display_name: 'Blocked',
            command: 'claude',
            args: ['--model', 'nonexistent-model'],
            model_probe_error: { status: 404, error: { code: 'model_not_found' } },
          },
          master,
          deps
        )
      ).rejects.toThrow('404 model_not_found')
      expect(db.listPresets().some((item) => item.id === 'blocked-preset')).toBe(false)

      const allowedOnEndpoint404 = (await dispatchRpc(
        'preset.upsert',
        {
          id: 'endpoint-404-preset',
          base_preset_id: 'claude',
          display_name: 'Endpoint 404',
          command: 'claude',
          env: { ANTHROPIC_MODEL: 'gateway-model' },
          model_probe_error: { status: 404, message: 'Not Found: /v1/models' },
        },
        master,
        deps
      )) as CommandPreset
      expect(allowedOnEndpoint404.id).toBe('endpoint-404-preset')
    } finally {
      db.close()
    }
  })

  it('allows node.updateSettings for unlisted models and blocks only explicit 404 model_not_found atomically', async () => {
    const { db, deps, master, task, root } = await setup()
    try {
      const updated = (await dispatchRpc(
        'node.updateSettings',
        { task_id: task.id, target: root.id, model: 'unlisted-custom-model' },
        master,
        deps
      )) as AgentNode
      expect(updated.model).toBe('unlisted-custom-model')

      await expect(
        dispatchRpc(
          'node.updateSettings',
          {
            task_id: task.id,
            target: root.id,
            model: 'bad-model',
            model_probe_error: { status: 404, code: 'model_not_found' },
          },
          master,
          deps
        )
      ).rejects.toThrow('404 model_not_found')
      expect(db.getNode(root.id)?.model).toBe('unlisted-custom-model')

      const customCommand = (await dispatchRpc(
        'node.updateSettings',
        {
          task_id: task.id,
          target: root.id,
          startup_command: 'claude --model inline-model',
          model_probe_error: { status: 404, code: 'model_not_found' },
        },
        master,
        deps
      )) as AgentNode
      expect(customCommand.model).toBeNull()
      expect(customCommand.startup_command).toBe('claude --model inline-model')
    } finally {
      db.close()
    }
  })

  it('keeps node.updateSettings restricted to master/desktop callers', async () => {
    const { db, deps, root } = await setup()
    try {
      await expect(
        dispatchRpc(
          'node.updateSettings',
          { task_id: root.task_id, target: 'self', model: 'agent-chosen' },
          { isMaster: false, node: root },
          deps
        )
      ).rejects.toThrow('requires desktop/master permissions')
    } finally {
      db.close()
    }
  })
})
