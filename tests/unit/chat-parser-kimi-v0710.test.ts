import { describe, expect, it } from 'vitest'
import { createKimiLineParser } from '../../src/kernel/chat-parser-kimi.ts'
import type { JsonObject, ParsedChatItem } from '../../src/kernel/chat-parser-utils.ts'

const T0 = 1_766_000_000_000
const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const TURN_1 = '22222222-2222-4222-8222-222222222221'
const TURN_2 = '22222222-2222-4222-8222-222222222222'
const TURN_3 = '22222222-2222-4222-8222-222222222223'
const CWD = '/tmp/synthetic-kimi-v0710'
const FIRST_PROMPT = 'KIMI_FIRST_PROMPT c3 synthetic check'
const FOLLOWUP_PROMPT = 'KIMI_FOLLOWUP_PROMPT synthetic'
const LEADING_TEXT = 'Running the synthetic check first.'
const FOLLOWUP_REPLY = 'KIMI_TOOL_DONE: synthetic tool result received.'

const replay = (records: readonly JsonObject[]): ParsedChatItem[] => {
  const parse = createKimiLineParser()
  return records.flatMap((rec) => parse(JSON.stringify(rec)))
}

const userAppend = (time: number, text: string, originKind?: string): JsonObject => ({
  type: 'context.append_message',
  time,
  sessionId: SESSION_ID,
  message: {
    role: 'user',
    content: [{ type: 'text', text }],
    ...(originKind ? { origin: { kind: originKind } } : {}),
  },
})

const loop = (time: number, event: JsonObject): JsonObject => ({
  type: 'context.append_loop_event',
  time,
  sessionId: SESSION_ID,
  event,
})

const turnPrompt = (time: number, turnId: string, text: string): JsonObject => ({
  type: 'turn.prompt',
  time,
  sessionId: SESSION_ID,
  turnId,
  input: [{ type: 'text', text }],
  origin: { kind: 'user' },
})

interface CtrlCWireOptions {
  postStepMessage?: JsonObject
  omitCancelledTurnEnded?: boolean
  latePartAfterCancel?: boolean
}

// Mirrors the 33-line Kimi 2.10.1 wire type sequence captured by QA (C3 OC-09),
// with synthetic ids, paths, and prompt text.
const kimi2101CtrlCWire = (
  turn1PromptFrames: readonly JsonObject[],
  options: CtrlCWireOptions = {}
): JsonObject[] => {
  const postStep =
    options.postStepMessage ??
    userAppend(
      T0 + 65,
      '<system-reminder>The user interrupted the turn.</system-reminder>',
      'injection'
    )
  return [
    { type: 'metadata', version: 2, time: T0, sessionId: SESSION_ID, cwd: CWD },
    { type: 'environment.set_binding', time: T0, sessionId: SESSION_ID },
    { type: 'changeNotifier.snapshot', time: T0, sessionId: SESSION_ID },
    { type: 'profile.bind', time: T0, sessionId: SESSION_ID },
    { type: 'permission.set_mode', time: T0, sessionId: SESSION_ID, mode: 'auto' },
    ...turn1PromptFrames,
    { type: 'plugin.session_start', time: T0 + 20, sessionId: SESSION_ID },
    userAppend(T0 + 21, '<system-reminder>plugin session note</system-reminder>', 'injection'),
    userAppend(T0 + 22, '<system-reminder>environment note</system-reminder>', 'injection'),
    { type: 'tools.settled', time: T0 + 23, sessionId: SESSION_ID },
    loop(T0 + 30, { type: 'step.begin', turnId: TURN_1 }),
    { type: 'tool_select.initialized', time: T0 + 31, sessionId: SESSION_ID },
    { type: 'llm.tools_snapshot', time: T0 + 32, sessionId: SESSION_ID },
    { type: 'usage.record', time: T0 + 33, sessionId: SESSION_ID },
    loop(T0 + 40, {
      type: 'content.part',
      turnId: TURN_1,
      part: { type: 'text', text: LEADING_TEXT },
    }),
    loop(T0 + 50, {
      type: 'tool.call',
      turnId: TURN_1,
      toolCallId: 'call-synthetic-1',
      name: 'Bash',
      args: { command: 'sleep 12 && echo synthetic-done' },
    }),
    { type: 'turn.cancel', time: T0 + 60, sessionId: SESSION_ID, turnId: TURN_1 },
    { type: 'interruptionReminder.requested', time: T0 + 61, sessionId: SESSION_ID },
    { type: 'interruptionReminder.recorded', time: T0 + 62, sessionId: SESSION_ID },
    ...(options.latePartAfterCancel
      ? [
          loop(T0 + 61, {
            type: 'content.part',
            turnId: TURN_1,
            part: { type: 'text', text: 'Late chunk flushed after cancel.' },
          }),
        ]
      : []),
    loop(T0 + 63, {
      type: 'tool.result',
      turnId: TURN_1,
      toolCallId: 'call-synthetic-1',
      result: { isError: true, output: 'Interrupted by user' },
    }),
    loop(T0 + 64, { type: 'step.end', turnId: TURN_1 }),
    postStep,
    ...(options.omitCancelledTurnEnded
      ? []
      : [{ type: 'turn.ended', time: T0 + 66, sessionId: SESSION_ID, turnId: TURN_1 }]),
    { type: 'prompt.aborted', time: T0 + 67, sessionId: SESSION_ID, turnId: TURN_1 },
    turnPrompt(T0 + 100, TURN_2, FOLLOWUP_PROMPT),
    userAppend(T0 + 101, FOLLOWUP_PROMPT, 'user'),
    loop(T0 + 102, { type: 'step.begin', turnId: TURN_2 }),
    { type: 'usage.record', time: T0 + 103, sessionId: SESSION_ID },
    loop(T0 + 110, {
      type: 'content.part',
      turnId: TURN_2,
      part: { type: 'text', text: FOLLOWUP_REPLY },
    }),
    loop(T0 + 120, { type: 'step.end', turnId: TURN_2 }),
    { type: 'turn.ended', time: T0 + 121, sessionId: SESSION_ID, turnId: TURN_2 },
    { type: 'prompt.completed', time: T0 + 122, sessionId: SESSION_ID, turnId: TURN_2 },
  ]
}

const normalTurn1: JsonObject[] = [
  turnPrompt(T0 + 10, TURN_1, FIRST_PROMPT),
  userAppend(T0 + 11, FIRST_PROMPT, 'user'),
]

const interruptsOf = (items: readonly ParsedChatItem[]) =>
  items.filter((i) => i.kind === 'system' && i.text === '本轮已中断')

describe('Kimi 2.10.1 Ctrl+C during tool execution (BUG-V0710-03)', () => {
  it('emits exactly one interruption notice, keeps the cancelled turn non-final, and completes the follow-up', () => {
    const wire = kimi2101CtrlCWire(normalTurn1)
    expect(wire).toHaveLength(33)
    const items = replay(wire)

    const interrupts = interruptsOf(items)
    expect(interrupts).toHaveLength(1)
    expect(interrupts[0]?.turnId).toBe(TURN_1)

    const leading = items.filter((i) => i.kind === 'assistant' && i.text === LEADING_TEXT)
    expect(leading.length).toBeGreaterThan(0)
    expect(leading.every((i) => i.turnRole !== 'final')).toBe(true)
    expect(items.filter((i) => i.turnId === TURN_1 && i.turnRole === 'final')).toEqual([])

    const toolDone = items.find((i) => i.isToolResult && i.toolUseId === 'call-synthetic-1')
    expect(toolDone?.tool).toMatchObject({ status: 'error', output_tail: 'Interrupted by user' })

    const finals = items.filter((i) => i.turnRole === 'final')
    expect(finals).toHaveLength(1)
    expect(finals[0]).toMatchObject({ text: FOLLOWUP_REPLY, turnId: TURN_2 })
    expect(items.filter((i) => i.kind === 'user').map((i) => i.text)).toEqual([
      FIRST_PROMPT,
      FOLLOWUP_PROMPT,
    ])
  })

  it('never promotes late chunks flushed after turn.cancel and ignores origin-less reminder-only messages', () => {
    const items = replay(
      kimi2101CtrlCWire(normalTurn1, {
        latePartAfterCancel: true,
        postStepMessage: userAppend(
          T0 + 65,
          '<system-reminder>The previous turn was interrupted.</system-reminder>'
        ),
      })
    )
    expect(interruptsOf(items)).toHaveLength(1)
    expect(interruptsOf(items)[0]?.turnId).toBe(TURN_1)
    expect(items.filter((i) => i.turnRole === 'final').map((i) => i.text)).toEqual([FOLLOWUP_REPLY])
    expect(items.some((i) => i.text.includes('<system-reminder>'))).toBe(false)
    expect(items.filter((i) => i.kind === 'user').map((i) => i.text)).toEqual([
      FIRST_PROMPT,
      FOLLOWUP_PROMPT,
    ])
  })

  it('emits one notice when prompt.aborted arrives without turn.ended, and once per cancelled turn', () => {
    const items = replay([
      ...kimi2101CtrlCWire(normalTurn1, { omitCancelledTurnEnded: true }),
      turnPrompt(T0 + 200, TURN_3, 'KIMI_THIRD_PROMPT synthetic'),
      loop(T0 + 201, {
        type: 'content.part',
        turnId: TURN_3,
        part: { type: 'text', text: 'Third turn partial.' },
      }),
      { type: 'turn.cancel', time: T0 + 202, sessionId: SESSION_ID },
      { type: 'turn.ended', time: T0 + 203, sessionId: SESSION_ID },
      { type: 'prompt.aborted', time: T0 + 204, sessionId: SESSION_ID },
    ])
    const interrupts = interruptsOf(items)
    expect(interrupts.map((i) => i.turnId)).toEqual([TURN_1, TURN_3])
    expect(items.filter((i) => i.turnRole === 'final').map((i) => i.text)).toEqual([FOLLOWUP_REPLY])
  })

  it('does not duplicate the notice when prompt.aborted follows a legacy turn.aborted', () => {
    const items = replay([
      turnPrompt(T0, TURN_1, FIRST_PROMPT),
      loop(T0 + 1, { type: 'content.part', part: { type: 'text', text: LEADING_TEXT } }),
      { type: 'turn.aborted', time: T0 + 2, sessionId: SESSION_ID, turnId: TURN_1 },
      { type: 'prompt.aborted', time: T0 + 3, sessionId: SESSION_ID, turnId: TURN_1 },
    ])
    expect(interruptsOf(items)).toHaveLength(1)
    expect(items.filter((i) => i.turnRole === 'final')).toEqual([])
  })
})
