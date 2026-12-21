import { Children, type ComponentType, createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  addDiffComment,
  refreshDiffSummary,
  updateDiffComment,
  useDiffStore,
} from '../../src/renderer/src/store-diff.ts'
import type { DiffCommentDraft, NodeDiffSummary } from '../../src/shared/diff-types.ts'
import type {
  AgentNode,
  MessageDeliveryResult,
  NodeInteractionState,
} from '../../src/shared/types.ts'

const harness = vi.hoisted(() => ({
  api: {
    getNodeDiffSummary: vi.fn(),
    getNodeDiffFile: vi.fn(),
    sendMessage: vi.fn<(input: Record<string, unknown>) => Promise<MessageDeliveryResult[]>>(),
  },
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
  clicks: new Map<string, () => void>(),
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: (run: () => unknown) => run(),
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
}))
vi.mock('@/ui', () => {
  const Button = ({
    children,
    disabled,
    onClick,
  }: {
    children: ReactNode
    disabled?: boolean
    onClick?: () => void
  }) => {
    const label = Children.toArray(children)
      .filter((part) => typeof part === 'string' || typeof part === 'number')
      .join('')
    if (onClick && !disabled) harness.clicks.set(label, onClick)
    return createElement('button', { type: 'button', disabled }, children)
  }
  return {
    Button,
    ConfirmDialog: () => null,
    EmptyState: ({ title }: { title: string }) => title,
    IconButton: Button,
    SegmentedControl: () => null,
    Textarea: () => null,
    cn: (...names: string[]) => names.join(' '),
    useToast: () => harness.toast,
  }
})

const { DiffDrawer } = await vi.importActual<{
  DiffDrawer: ComponentType<{
    node: AgentNode
    nodes: AgentNode[]
    interaction?: NodeInteractionState
    onClose: () => void
  }>
}>('../../src/renderer/src/components/diff/DiffDrawer.tsx')

const node = (id: string, taskId: string, parentId: string | null = null): AgentNode =>
  ({ id, task_id: taskId, status: 'idle', name: id, parent_id: parentId }) as AgentNode

const comment = (body: string, id = 'c1'): DiffCommentDraft => ({
  id,
  body,
  path: 'same.ts',
  side: 'right',
  start_line: 2,
  end_line: 2,
  hunk_header: '@@ -1,2 +1,2 @@',
  excerpt: '+const updated = true',
})

const renderDrawer = (selected: AgentNode, nodes: AgentNode[] = [selected]) => {
  harness.clicks.clear()
  return renderToStaticMarkup(
    createElement(DiffDrawer, { node: selected, nodes, interaction: undefined, onClose: vi.fn() })
  )
}

const flush = async () => {
  for (let step = 0; step < 6; step += 1) await Promise.resolve()
}

beforeEach(() => vi.resetAllMocks())

describe('Diff drawer review delivery', () => {
  it('uses the live parent from the selected task and sends only the selected node’s comment bytes', async () => {
    const parent = node('parent', 't1')
    const otherParent = node('replacement', 't1')
    const first = node('first', 't1', parent.id)
    const second = node('second', 't2')
    addDiffComment(first.id, comment('first task review'))
    addDiffComment(second.id, comment('second task review'))
    expect(renderDrawer(first, [first, parent])).toContain('发给上级 @parent 汇总')
    expect(renderDrawer(second, [second])).not.toContain('发给上级')
    expect(renderDrawer({ ...second, parent_id: parent.id }, [second, parent])).not.toContain(
      '发给上级'
    )
    expect(renderDrawer(first, [first, { ...parent, status: 'stopped' }])).not.toContain('发给上级')
    expect(renderDrawer(first, [first])).not.toContain('发给上级')

    const reparented = { ...first, parent_id: otherParent.id }
    expect(renderDrawer(reparented, [reparented, parent, otherParent])).toContain(
      '发给上级 @replacement 汇总'
    )
    harness.api.sendMessage.mockResolvedValue([
      { node_id: otherParent.id, name: otherParent.name, delivery: 'delivered' },
    ])
    harness.clicks.get('发给上级 @replacement 汇总')?.()
    await flush()

    expect(harness.api.sendMessage).toHaveBeenCalledOnce()
    expect(harness.api.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        task_id: 't1',
        targets: [otherParent.id],
        body: expect.stringContaining('first task review\n```diff\n+const updated = true'),
      })
    )
    expect(useDiffStore(first.id).comments).toEqual([comment('first task review')])
    expect(useDiffStore(second.id).comments).toEqual([comment('second task review')])
  })

  it.each([
    ['failed', 'cli_not_installed', 'error', '消息发送失败，请重试'],
    ['failed', 'pasted_before_blocker', 'error', '已贴未提交，请检查终端'],
    ['queued', 'still_busy', 'info', '节点仍在工作，消息已排队'],
    ['queued', 'interaction_blocked', 'info', '消息已排队，等待节点处理'],
    ['empty', '', 'error', '未收到该节点的投递结果，请检查终端'],
    ['other target', '', 'error', '未收到该节点的投递结果，请检查终端'],
    ['rejected', '', 'error', '请求失败，未确认送达，请检查终端'],
  ] as const)('keeps comments and reports %s (%s)', async (outcome, reason, tone, message) => {
    const selected = node(`n-${outcome}-${reason}`, 'task')
    addDiffComment(selected.id, comment('keep this'))
    const results: MessageDeliveryResult[] = []
    if (outcome === 'queued' || outcome === 'failed') {
      results.push({ node_id: selected.id, name: selected.name, delivery: outcome, reason })
    }
    if (outcome === 'other target') {
      results.push({ node_id: 'other', name: 'other', delivery: 'delivered' })
    }
    harness.api.sendMessage.mockResolvedValue(results)
    if (outcome === 'rejected') harness.api.sendMessage.mockRejectedValue(new Error('offline'))

    renderDrawer(selected)
    harness.clicks.get(`发送 1 条批注给 @${selected.name}`)?.()
    await flush()

    expect(harness.toast[tone]).toHaveBeenCalledWith(message)
    expect(harness.toast.success).not.toHaveBeenCalled()
    expect(harness.api.sendMessage).toHaveBeenCalledOnce()
    expect(useDiffStore(selected.id).comments).toEqual([comment('keep this')])
  })

  it('drops only the unchanged delivered comment and suppresses a repeated click in flight', async () => {
    const selected = node('n-edits', 'task')
    addDiffComment(selected.id, comment('sent as is'))
    addDiffComment(selected.id, comment('before edit', 'c2'))
    const response = Promise.withResolvers<MessageDeliveryResult[]>()
    harness.api.sendMessage.mockReturnValue(response.promise)
    renderDrawer(selected)
    const send = harness.clicks.get('发送 2 条批注给 @n-edits')
    send?.()
    send?.()
    updateDiffComment(selected.id, 'c2', { body: 'edited in flight' })
    addDiffComment(selected.id, comment('new while sending', 'c3'))
    response.resolve([{ node_id: selected.id, name: selected.name, delivery: 'delivered' }])
    await flush()

    expect(harness.toast.success).toHaveBeenCalledWith('已发送给 n-edits')
    expect(harness.api.sendMessage).toHaveBeenCalledOnce()
    expect(useDiffStore(selected.id).comments).toEqual([
      comment('edited in flight', 'c2'),
      comment('new while sending', 'c3'),
    ])
  })

  it('shows a file error after one call and retries only that file when clicked', async () => {
    const selected = node('n-offline-diff', 'task')
    const summary: Partial<NodeDiffSummary> = {
      is_git_repo: true,
      total_added: 1,
      total_deleted: 0,
      files: [
        {
          path: 'src/same.ts',
          status: 'modified',
          added: 1,
          deleted: 0,
          binary: false,
          untracked: false,
        },
      ],
    }
    harness.api.getNodeDiffSummary.mockResolvedValue(summary)
    harness.api.getNodeDiffFile.mockRejectedValue(new Error('offline'))
    await refreshDiffSummary(selected.id)
    renderDrawer(selected)
    await flush()

    expect(renderDrawer(selected)).toContain('加载文件 Diff 失败')
    await flush()
    expect(harness.api.getNodeDiffFile).toHaveBeenCalledOnce()
    harness.clicks.get('重试')?.()
    await flush()

    expect(harness.api.getNodeDiffFile.mock.calls).toEqual([
      [selected.id, 'src/same.ts', 'workspace'],
      [selected.id, 'src/same.ts', 'workspace'],
    ])
    expect(harness.api.getNodeDiffSummary).toHaveBeenCalledOnce()
    expect(renderDrawer(selected)).toContain('加载文件 Diff 失败')
  })
})
