import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { isRestartBusy, requestNodeRestart } from '../../src/renderer/src/node-actions-restart.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const readSrc = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8')

const walkFiles = (dir: string): string[] => {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walkFiles(full))
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full)
  }
  return out
}

const flushPromises = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('requestNodeRestart (header restart icon)', () => {
  it('restarts live and dormant nodes in one click with no confirmation and tracks busy state', async () => {
    for (const status of ['idle', 'running', 'stopped', 'exited'] as const) {
      let resolveRestart: (() => void) | undefined
      const restartNode = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveRestart = resolve
          })
      )
      const busyChanges: Array<string | null> = []
      const onError = vi.fn()
      const node = { id: 'n-1', task_id: 't-1', status }

      const accepted = requestNodeRestart(node, null, {
        restartNode,
        onBusyNodeChange: (id) => busyChanges.push(id),
        onError,
      })

      expect(accepted).toBe(true)
      expect(restartNode).toHaveBeenCalledTimes(1)
      expect(restartNode).toHaveBeenCalledWith('t-1', 'n-1')
      expect(busyChanges).toEqual(['n-1'])
      expect(isRestartBusy(node, 'n-1')).toBe(true)

      expect(
        requestNodeRestart(node, 'n-1', { restartNode, onBusyNodeChange: vi.fn(), onError })
      ).toBe(false)
      expect(restartNode).toHaveBeenCalledTimes(1)

      resolveRestart?.()
      await flushPromises()
      expect(busyChanges).toEqual(['n-1', null])
      expect(onError).not.toHaveBeenCalled()
    }
  })

  it('blocks restart while the node is starting and reports failures while clearing busy state', async () => {
    const restartNode = vi.fn(async () => {
      throw new Error('boom')
    })
    expect(
      requestNodeRestart({ id: 'n-1', task_id: 't-1', status: 'starting' }, null, {
        restartNode,
        onBusyNodeChange: vi.fn(),
        onError: vi.fn(),
      })
    ).toBe(false)
    expect(restartNode).not.toHaveBeenCalled()

    const busyChanges: Array<string | null> = []
    const onError = vi.fn()
    expect(
      requestNodeRestart({ id: 'n-2', task_id: 't-1', status: 'idle' }, 'n-1', {
        restartNode,
        onBusyNodeChange: (id) => busyChanges.push(id),
        onError,
      })
    ).toBe(true)
    await flushPromises()
    expect(restartNode).toHaveBeenCalledWith('t-1', 'n-2')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(busyChanges).toEqual(['n-2', null])
  })
})

describe('manual start/stop removal and restart replacement contracts', () => {
  const guiAndIpcFiles = [
    ...walkFiles(join(REPO_ROOT, 'src/renderer/src')),
    ...walkFiles(join(REPO_ROOT, 'src/preload')),
    join(REPO_ROOT, 'src/shared/ipc.ts'),
    join(REPO_ROOT, 'src/main/ipc.ts'),
  ]

  it('removes stopNode IPC and every GUI stop/start/wake entry point', () => {
    const forbidden = [
      'stopNode',
      'NODE_STOP',
      "'node.stop'",
      '启动 Agent',
      'InactiveNodeOverlay',
      'DormantNodeHint',
      'ComposerStartBanner',
      'showStartBanner',
      'onStartNode',
      'startingNodeId',
    ]
    const hits: string[] = []
    for (const file of guiAndIpcFiles) {
      const text = readFileSync(file, 'utf8')
      for (const token of forbidden) {
        if (text.includes(token)) hits.push(`${relative(REPO_ROOT, file)}: ${token}`)
      }
    }
    expect(hits).toEqual([])
  })

  it('puts a one-click spinning Restart icon in NodeActions and drops the duplicate menu item', () => {
    const actions = readSrc('src/renderer/src/components/NodeActions.tsx')
    expect(actions).toContain('tooltip="重启"')
    expect(actions).toContain('aria-label="重启"')
    expect(actions).toContain('<RotateCw')
    expect(actions).toContain('motion-safe:animate-spin')
    expect(actions).toContain('requestNodeRestart(')
    expect(actions).not.toContain('ConfirmDialog')
    const menuSlice = actions.slice(actions.indexOf('<DropdownMenuContent'))
    expect(menuSlice).not.toContain('重启')
  })

  it('keeps a single unconditional Restart item in the OrgTree context menu', () => {
    const treeNode = readSrc('src/renderer/src/components/OrgTreeNode.tsx')
    const menu = treeNode.slice(
      treeNode.indexOf('const NodeMenuItems'),
      treeNode.indexOf('const renderRowBadge')
    )
    expect(menu.match(/重启/g)).toHaveLength(1)
    expect(menu).toContain('controller.restart(node)')
    expect(menu).not.toContain('停止')
    expect(menu).not.toContain('启动')
  })

  it('preserves SessionIssueBanner retry via api.startNode and handoff retry', () => {
    const stage = readSrc('src/renderer/src/components/WorkspaceStage.tsx')
    expect(stage).toContain('api.startNode(node.task_id, node.id)')
    expect(stage).toContain('RecoveryPendingHint')
    const lifecycle = readSrc('src/renderer/src/hooks/useNodeLifecycleActions.ts')
    expect(lifecycle).toContain('retryHandoff')
  })
})
