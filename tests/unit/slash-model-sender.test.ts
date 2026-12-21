import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../src/shared/types.ts'
import { formatErrorMessage } from '../../src/ui/format-error.ts'

const harness = vi.hoisted(() => {
  let slot = 0
  const slots: unknown[] = []
  return {
    api: { sendModelCommand: vi.fn(), terminalInput: vi.fn() },
    toast: { error: vi.fn() },
    reset: () => {
      slots.length = 0
      slot = 0
    },
    render: () => {
      slot = 0
    },
    useState: <T>(initial: T): [T, (next: T) => void] => {
      const index = slot++
      if (!(index in slots)) slots[index] = initial
      const set = (next: T) => {
        slots[index] = next
      }
      return [slots[index] as T, set]
    },
    useRef: <T>(initial: T) => {
      const index = slot++
      slots[index] ??= { current: initial }
      return slots[index] as { current: T }
    },
  }
})

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))
vi.mock('react', () => ({
  useState: harness.useState,
  useRef: harness.useRef,
  useEffect: () => undefined,
}))
vi.mock('@/ui', () => ({ useToast: () => harness.toast, formatErrorMessage }))

const { useSlashModelSender } = await vi.importActual<{
  useSlashModelSender: (
    node: AgentNode,
    preset: CommandPreset | undefined,
    presets: CommandPreset[],
    interaction: NodeInteractionState | undefined,
    model: string | null
  ) => {
    sendSlash: (id: string) => Promise<void>
    sending: boolean
    feedback: string | null
  }
}>('../../src/renderer/src/components/use-slash-model-sender.ts')

const node = { id: 'n-model', task_id: 't-model', preset_id: 'claude', status: 'idle' } as AgentNode

const render = (
  selected = node,
  interaction?: NodeInteractionState,
  model: string | null = null
) => {
  harness.render()
  return useSlashModelSender(selected, undefined, [], interaction, model)
}

beforeEach(() => {
  vi.resetAllMocks()
  harness.reset()
  vi.useFakeTimers()
})

afterEach(() => vi.useRealTimers())

describe('model shortcut', () => {
  it('sends the original model id through one scoped RPC and waits for its result', async () => {
    const response = Promise.withResolvers<void>()
    harness.api.sendModelCommand.mockReturnValue(response.promise)
    const { sendSlash } = render()
    const request = sendSlash('claude-opus-4-6[1m]')
    await sendSlash('different-model')
    await vi.advanceTimersByTimeAsync(60)

    expect(render()).toMatchObject({ sending: true, feedback: null })
    expect(harness.api.sendModelCommand.mock.calls).toEqual([
      [node.task_id, node.id, 'claude-opus-4-6[1m]'],
    ])
    expect(harness.api.terminalInput).not.toHaveBeenCalled()

    response.resolve()
    await request
    expect(render().feedback).toBe('已在终端发送切换指令，等待会话确认…')
    expect(render(node, undefined, 'claude-opus-4-6[1m]').feedback).toBe(
      '会话已切换到 claude-opus-4-6[1m]'
    )
  })

  it('shows the input guard rejection with no success feedback or delayed terminal writes', async () => {
    harness.api.sendModelCommand
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('终端有未提交的输入，请先处理草稿'))
    await render().sendSlash('previous-model')
    expect(render().feedback).toContain('已在终端发送')
    await render().sendSlash('blocked-model')
    await vi.advanceTimersByTimeAsync(60_000)

    expect(render()).toMatchObject({ sending: false, feedback: null })
    expect(harness.toast.error).toHaveBeenCalledWith('终端有未提交的输入，请先处理草稿')
    expect(harness.api.sendModelCommand).toHaveBeenCalledTimes(2)
    expect(harness.api.terminalInput).not.toHaveBeenCalled()
  })

  it('does not request a switch during an active turn or terminal confirmation', async () => {
    await render({ ...node, status: 'running' }).sendSlash('model-a')
    await render(node, { kind: 'permission' } as NodeInteractionState).sendSlash('model-b')

    expect(harness.api.sendModelCommand).not.toHaveBeenCalled()
    expect(harness.api.terminalInput).not.toHaveBeenCalled()
  })
})
