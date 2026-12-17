import { describe, expect, it } from 'vitest'
import {
  buildChatEntries,
  shouldShowTurnIndicator,
} from '../../src/renderer/src/components/chat/chat-node-messages.ts'
import {
  resolveComposerAction,
  resolveComposerGate,
  resolveComposerPlaceholder,
} from '../../src/renderer/src/components/chat/composer-action.ts'
import type { ChatTimelineItem, ChatToolStatus } from '../../src/shared/chat-types.ts'
import type { NodeStatus, SessionIssue } from '../../src/shared/types.ts'

const item = (
  id: string,
  seq: number,
  kind: ChatTimelineItem['kind'],
  text: string,
  toolStatus?: ChatToolStatus
): ChatTimelineItem => ({
  id,
  segment_id: 'seg-1',
  seq,
  kind,
  created_at: 1_700_000_000_000 + seq,
  text,
  ...(toolStatus ? { tool: { name: 'Bash', summary: 'pnpm test', status: toolStatus } } : {}),
})

describe('silent thinking turn indicator predicate', () => {
  it('stays hidden whenever the turn is not active', () => {
    expect(shouldShowTurnIndicator([], false)).toBe(false)
    const entries = buildChatEntries([item('u1', 1, 'user', 'hi')], { turnActive: false })
    expect(shouldShowTurnIndicator(entries, false)).toBe(false)
  })

  it('shows during active turns with no timeline entries or non-tool tails', () => {
    expect(shouldShowTurnIndicator([], true)).toBe(true)
    const userTail = buildChatEntries([item('u1', 1, 'user', 'hi')], { turnActive: true })
    expect(shouldShowTurnIndicator(userTail, true)).toBe(true)
    const replyTail = buildChatEntries(
      [item('u1', 1, 'user', 'hi'), item('a1', 2, 'assistant', 'working on it')],
      { turnActive: true }
    )
    expect(shouldShowTurnIndicator(replyTail, true)).toBe(true)
  })

  it('hides when the tail process group already has a running tool spinner', () => {
    const entries = buildChatEntries(
      [item('u1', 1, 'user', 'hi'), item('t1', 2, 'tool_call', '', 'running')],
      { turnActive: true }
    )
    expect(shouldShowTurnIndicator(entries, true)).toBe(false)
  })

  it('shows again when the tail tool group finished or errored while the turn is still active', () => {
    const doneEntries = buildChatEntries(
      [item('u1', 1, 'user', 'hi'), item('t1', 2, 'tool_call', '', 'done')],
      { turnActive: true }
    )
    expect(shouldShowTurnIndicator(doneEntries, true)).toBe(true)

    const errorEntries = buildChatEntries(
      [item('u1', 1, 'user', 'hi'), item('t1', 2, 'tool_call', '', 'error')],
      { turnActive: true }
    )
    expect(shouldShowTurnIndicator(errorEntries, true)).toBe(true)
  })

  it('shows when commentary or thinking follows an earlier running tool', () => {
    const entries = buildChatEntries(
      [
        item('u1', 1, 'user', 'hi'),
        item('t1', 2, 'tool_call', '', 'running'),
        item('a1', 3, 'assistant', 'checking output'),
      ],
      { turnActive: true }
    )
    expect(shouldShowTurnIndicator(entries, true)).toBe(true)
  })
})

describe('composer wake-on-send gate', () => {
  const gateFor = (
    status: NodeStatus,
    overrides: {
      exitCode?: number | null
      sessionIssue?: SessionIssue | null
      interactionPending?: boolean
    } = {}
  ) =>
    resolveComposerGate({
      status,
      exitCode: overrides.exitCode ?? null,
      sessionIssue: overrides.sessionIssue ?? null,
      interactionPending: overrides.interactionPending ?? false,
    })

  const actionForDraft = (gate: ReturnType<typeof resolveComposerGate>, hasContent = true) =>
    resolveComposerAction({
      isLive: gate.canCompose,
      isRunning: gate.isRunning,
      interactionPending: gate.disabled && gate.canCompose,
      sending: false,
      hasContent,
    })

  it('allows typing and sending on user_stopped and clean-exited nodes without a blocking banner', () => {
    for (const input of [
      { status: 'stopped' as const },
      { status: 'exited' as const, exitCode: 0 },
      { status: 'exited' as const, exitCode: 143 },
      { status: 'idle' as const },
    ]) {
      const gate = gateFor(input.status, {
        exitCode: input.status === 'exited' ? input.exitCode : null,
      })
      expect(gate).toEqual({
        canCompose: true,
        disabled: false,
        isRunning: false,
        showStartBanner: false,
      })
      expect(actionForDraft(gate).primaryAction).toBe('send')
    }
  })

  it('keeps crash context banner on abnormal exit while still allowing direct send to restart', () => {
    const gate = gateFor('exited', { exitCode: 1 })
    expect(gate.canCompose).toBe(true)
    expect(gate.disabled).toBe(false)
    expect(gate.showStartBanner).toBe(true)
    expect(actionForDraft(gate).primaryAction).toBe('send')
  })

  it('preserves running and starting composer behavior', () => {
    const running = gateFor('running')
    expect(running).toEqual({
      canCompose: true,
      disabled: false,
      isRunning: true,
      showStartBanner: false,
    })
    expect(actionForDraft(running, false).primaryAction).toBe('interrupt')
    expect(actionForDraft(running, true).primaryAction).toBe('send')

    const starting = gateFor('starting')
    expect(starting.canCompose).toBe(true)
    expect(starting.disabled).toBe(false)
    expect(starting.isRunning).toBe(false)
  })

  it('blocks composition on every session_issue fault and explains it in the placeholder', () => {
    const issues: SessionIssue[] = ['owner_conflict', 'missing_transcript', 'spawn_fault']
    for (const sessionIssue of issues) {
      const gate = gateFor('idle', { sessionIssue })
      expect(gate.canCompose).toBe(false)
      expect(gate.disabled).toBe(true)
      expect(gate.showStartBanner).toBe(false)
      expect(actionForDraft(gate).primaryAction).toBe('disabled')
    }
    expect(
      resolveComposerPlaceholder({
        nodeName: 'Worker',
        isLive: false,
        interactionPending: false,
        sessionIssue: true,
      })
    ).toBe('节点会话异常，请先处理上方提示')
  })

  it('disables sending while a takeover interaction is pending without disabling the editor', () => {
    const gate = gateFor('running', { interactionPending: true })
    expect(gate.canCompose).toBe(true)
    expect(gate.disabled).toBe(true)
    expect(gate.isRunning).toBe(true)
    expect(
      resolveComposerAction({
        isLive: gate.canCompose,
        isRunning: gate.isRunning,
        interactionPending: true,
        sending: false,
        hasContent: true,
      }).primaryAction
    ).toBe('disabled')
  })
})
