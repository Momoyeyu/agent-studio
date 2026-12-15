import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type CallerContext, dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { getNodeViews, setNodeView } from '../../src/kernel/node-views.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type {
  ChatHistoryPage,
  ChatSubscribeResult,
  NodeDiffSummary,
  NodeViewMap,
} from '../../src/shared/types.ts'

const MASTER: CallerContext = { isMaster: true, node: null }
const AGENT: CallerContext = { isMaster: false, node: null }
const openDbs: StudioDb[] = []
const tempDirs: string[] = []

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const createHarness = async () => {
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const rpc = (method: string, body: Record<string, unknown> = {}, ctx: CallerContext = MASTER) =>
    dispatchRpc(method, body, ctx, { service, broadcast: () => {} })
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-chat-diff-'))
  tempDirs.push(rootDir)
  const project = service.createProject({ name: 'Demo', root_dir: rootDir })
  const { root } = await service.createTask({
    project_id: project.id,
    name: 'Task',
    startup_command: 'echo hi',
  })
  return { db, rpc, root }
}

describe('chat / diff Step 0 contracts', () => {
  it('persists per-node view preferences in app_settings and tolerates corrupted JSON', () => {
    const db = new StudioDb(':memory:')
    openDbs.push(db)
    expect(getNodeViews(db)).toEqual({})

    expect(setNodeView(db, 'n1', 'chat')).toEqual({ n1: 'chat' })
    expect(setNodeView(db, 'n2', 'terminal')).toEqual({ n1: 'chat', n2: 'terminal' })
    expect(setNodeView(db, 'n1', null)).toEqual({ n2: 'terminal' })

    db.prepare("UPDATE app_settings SET value = '{bad' WHERE key = 'node_views'").run()
    expect(getNodeViews(db)).toEqual({})
  })

  it('exposes master-only nodeViews, chat, and diff RPC routes with validated shapes', async () => {
    const { rpc, root } = await createHarness()

    await expect(rpc('chat.subscribe', { node_id: root.id }, AGENT)).rejects.toThrow(/master/i)
    await expect(rpc('node.diffSummary', { node_id: root.id }, AGENT)).rejects.toThrow(/master/i)
    await expect(rpc('nodeViews.update', { node_id: 'missing', view: 'chat' })).rejects.toThrow()

    expect(await rpc('nodeViews.get')).toEqual({})
    const views = (await rpc('nodeViews.update', { node_id: root.id, view: 'chat' })) as NodeViewMap
    expect(views).toEqual({ [root.id]: 'chat' })
    await rpc('nodeViews.update', { node_id: root.id, view: 'invalid' })
    expect(await rpc('nodeViews.get')).toEqual({})

    const sub = (await rpc('chat.subscribe', { node_id: root.id })) as ChatSubscribeResult
    expect(sub.capability).toBe('unsupported')
    expect(sub.page).toEqual({ node_id: root.id, items: [], has_more: false, oldest_seq: null })
    expect(await rpc('chat.unsubscribe', { node_id: root.id })).toEqual({ ok: true })

    const history = (await rpc('chat.history', {
      node_id: root.id,
      before_seq: 50,
      limit: 50,
    })) as ChatHistoryPage
    expect(history.items).toEqual([])

    const diff = (await rpc('node.diffSummary', {
      node_id: root.id,
      mode: 'base',
    })) as NodeDiffSummary
    expect(diff.node_id).toBe(root.id)
    expect(diff.mode).toBe('base')
    expect(diff.is_git_repo).toBe(false)
    expect(diff.can_compare_base).toBe(false)
    expect(diff.files).toEqual([])
  })
})
