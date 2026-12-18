import {
  asTurnId,
  beginTurn,
  extractPartsText,
  type KimiParseState,
  makeText,
  parseArgs,
  parseLoopEvent,
  parsePrompt,
  toolResult,
} from './chat-parser-kimi-turn.ts'
import {
  asObject,
  asString,
  cleanCompactSummary,
  createToolCall,
  hashId,
  type JsonObject,
  type ParsedChatItem,
  parseTimestamp,
  redactImageData,
  safeJsonParse,
} from './chat-parser-utils.ts'

const parseContextMessage = (
  rec: JsonObject,
  msg: JsonObject,
  createdAt: number | null,
  sourceId: string,
  state: KimiParseState
): ParsedChatItem[] => {
  const role = asString(msg.role).toLowerCase()
  const hasTime = Boolean(rec.time ?? rec.timestamp ?? rec.created_at)
  if (hasTime && asObject(msg.origin) && role !== 'tool') return []
  if (role === 'user') {
    if (hasTime && !state.currentTurnId) return []
    return parsePrompt({}, { input: msg.content ?? msg.text }, createdAt, sourceId, state)
  }
  if (role === 'assistant') {
    if (hasTime && state.lastAssistant) return []
    if (!state.currentTurnId) beginTurn(rec, {}, state, sourceId)
    const out: ParsedChatItem[] = []
    const content = Array.isArray(msg.content) ? msg.content : []
    if (typeof msg.content === 'string' && msg.content.trim()) {
      const item = makeText(`${sourceId}:text`, 'assistant', createdAt, msg.content.trim(), state)
      state.lastAssistant = item
      out.push(item)
    }
    content.forEach((entry, i) => {
      const part = asObject(entry)
      if (!part) return
      if (part.type === 'text' && asString(part.text).trim()) {
        const item = makeText(
          `${sourceId}:text:${i}`,
          'assistant',
          createdAt,
          redactImageData(asString(part.text).trim()),
          state
        )
        state.lastAssistant = item
        out.push(item)
      } else if (part.type === 'think' && asString(part.think).trim()) {
        out.push(
          makeText(`${sourceId}:think:${i}`, 'thinking', createdAt, asString(part.think), state, {
            stepGroup: true,
          })
        )
      }
    })
    const snakeCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
    const calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : snakeCalls
    calls.forEach((entry, i) => {
      const call = asObject(entry)
      if (!call) return
      const fn = asObject(call.function)
      const id = asString(call.id) || `${sourceId}:call:${i}`
      const name = asString(call.name || fn?.name) || 'Tool'
      const item = createToolCall(id, name, parseArgs(call.arguments ?? fn?.arguments), createdAt)
      out.push({ ...item, turnId: state.currentTurnId })
    })
    return out
  }
  if (role === 'tool') {
    const id = asString(msg.toolCallId ?? msg.tool_call_id) || sourceId
    const { text } = extractPartsText(msg.content)
    return [toolResult(id, text, msg.is_error === true, createdAt, state)]
  }
  return []
}

const resolveStaleTurns = (
  payload: JsonObject,
  state: KimiParseState,
  reason: 'undo' | 'switch'
): string[] => {
  const list = payload.turnIds ?? payload.staleTurnIds ?? payload.undone_turn_ids
  if (Array.isArray(list)) return list.map(asTurnId).filter(Boolean)
  const single = asTurnId(payload.turnId ?? payload.turn_id)
  if (single) return [single]
  const toTurn = asTurnId(payload.toTurnId ?? payload.to_turn_id)
  if (toTurn) {
    const idx = state.turns.indexOf(toTurn)
    if (idx !== -1) return state.turns.slice(idx + 1)
  }
  if (reason === 'switch') {
    const from = asString(payload.from ?? payload.fromAgent)
    const open = state.turns.filter((t) => !state.turnCompleted.has(t))
    return from ? open.filter((t) => state.turnAgent.get(t) === from) : open
  }
  const count =
    typeof payload.count === 'number' && payload.count > 0 ? Math.floor(payload.count) : 1
  return state.turns.slice(-count)
}

const parseInvalidation = (
  payload: JsonObject,
  reason: 'undo' | 'switch',
  createdAt: number | null,
  sourceId: string,
  state: KimiParseState
): ParsedChatItem[] => {
  const turnIds = resolveStaleTurns(payload, state, reason)
  const stale = new Set(turnIds)
  state.turns = state.turns.filter((t) => !stale.has(t))
  state.currentTurnId = state.turns[state.turns.length - 1] ?? ''
  state.lastAssistant = null
  const to = asString(payload.to ?? payload.toAgent ?? payload.agent)
  let text = '已撤回失效分支的对话'
  if (reason === 'switch') text = to ? `已切换 Agent：${to}` : '已切换 Agent'
  return [
    {
      sourceId,
      kind: 'system',
      created_at: createdAt,
      text,
      invalidate: { reason, ...(turnIds.length > 0 ? { turnIds } : { count: 1 }) },
    },
  ]
}

const parseInteraction = (
  type: string,
  payload: JsonObject,
  createdAt: number | null,
  sourceId: string,
  state: KimiParseState
): ParsedChatItem[] => {
  const isResolved = /resolved|response/i.test(type)
  const id = asString(isResolved ? (payload.request_id ?? payload.id) : payload.id) || sourceId
  if (isResolved) {
    const response = asString(payload.response) || JSON.stringify(payload.answers ?? '') || ''
    const label = [response, asString(payload.feedback)].filter(Boolean).join('：')
    return [toolResult(id, label || '已处理', response === 'reject', createdAt, state)]
  }
  const isQuestion = /question/i.test(type)
  const name = isQuestion ? 'AskUserQuestion' : 'Approval'
  const detail =
    asString(payload.description || payload.action) || JSON.stringify(payload.questions ?? {})
  const item = createToolCall(id, name, { detail: detail.slice(0, 2048) }, createdAt)
  return [{ ...item, ...(state.currentTurnId ? { turnId: state.currentTurnId } : {}) }]
}

const TURN_END_TYPES = new Set([
  'turn.ended',
  'turn.completed',
  'turn.aborted',
  'turnend',
  'stepinterrupted',
  'prompt.aborted',
  'prompt.completed',
])

const resolveTurnId = (rec: JsonObject, payload: JsonObject, state: KimiParseState): string =>
  asTurnId(rec.turnId ?? rec.turn_id ?? payload.turnId ?? payload.turn_id) || state.currentTurnId

const markTurnCancelled = (
  rec: JsonObject,
  payload: JsonObject,
  state: KimiParseState
): ParsedChatItem[] => {
  const turnId = resolveTurnId(rec, payload, state)
  if (turnId) state.cancelledTurns.add(turnId)
  if (!turnId || turnId === state.currentTurnId) state.lastAssistant = null
  return []
}

const CANCEL_REASON_RE = /cancel|abort|interrupt/i

const parseTurnEnd = (
  type: string,
  turnId: string,
  reason: string,
  createdAt: number | null,
  sourceId: string,
  state: KimiParseState
): ParsedChatItem[] => {
  if (type === 'prompt.aborted' && !turnId) return []
  if (turnId) state.turnCompleted.add(turnId)
  const cancelled = turnId !== '' && state.cancelledTurns.delete(turnId)
  const aborted = cancelled || /abort|interrupt/i.test(type) || CANCEL_REASON_RE.test(reason)
  const out: ParsedChatItem[] = []
  if (state.lastAssistant && !aborted) {
    out.push({ ...state.lastAssistant, turnRole: 'final' })
  }
  const alreadyNotified = turnId !== '' && state.interruptNotifiedTurns.has(turnId)
  if (aborted && !alreadyNotified) {
    if (turnId) state.interruptNotifiedTurns.add(turnId)
    out.push(makeText(sourceId, 'system', createdAt, '本轮已中断', state, turnId ? { turnId } : {}))
  }
  state.lastAssistant = null
  return out
}

const parseTurnLifecycle = (
  type: string,
  rec: JsonObject,
  payload: JsonObject,
  createdAt: number | null,
  sourceId: string,
  state: KimiParseState
): ParsedChatItem[] | null => {
  if (/^turn\.cancel(?:led|ed)?$/.test(type)) return markTurnCancelled(rec, payload, state)
  if (!TURN_END_TYPES.has(type)) return null
  const reason = asString(rec.reason ?? payload.reason ?? payload.status)
  return parseTurnEnd(type, resolveTurnId(rec, payload, state), reason, createdAt, sourceId, state)
}

const parseKimiEvent = (
  rec: JsonObject,
  lineHash: string,
  state: KimiParseState
): ParsedChatItem[] => {
  if (rec.role) {
    return parseContextMessage(
      {},
      rec,
      parseTimestamp(rec.timestamp ?? rec.time),
      `ctx:${lineHash}`,
      state
    )
  }
  const envelope = asObject(rec.message)
  const isLegacyEnvelope = Boolean(envelope && typeof envelope.type === 'string' && !envelope.role)
  const rawType = isLegacyEnvelope
    ? asString(envelope?.type)
    : asString(rec.type) || (rec.method === 'event' ? asString(asObject(rec.params)?.type) : '')
  const payload =
    asObject(isLegacyEnvelope ? envelope?.payload : rec.payload) ?? asObject(rec.params) ?? rec
  const createdAt = parseTimestamp(rec.time ?? rec.timestamp ?? rec.created_at ?? payload.time)
  const sourceId = `${rawType || 'kimi'}:${lineHash.slice(0, 12)}`
  const type = rawType.toLowerCase()
  if (!type || type === 'metadata') return []
  if (type === 'context.append_loop_event') {
    return parseLoopEvent(asObject(rec.event) ?? {}, createdAt, sourceId, state)
  }
  if (type === 'context.append_message') {
    return parseContextMessage(rec, asObject(rec.message) ?? {}, createdAt, sourceId, state)
  }
  if (
    type === 'turn.prompt' ||
    type === 'turn.steer' ||
    type === 'turnbegin' ||
    type === 'steerinput'
  ) {
    return parsePrompt(rec, payload, createdAt, sourceId, state)
  }
  if (type === 'contentpart') {
    return parseLoopEvent({ type: 'content.part', part: payload }, createdAt, sourceId, state)
  }
  if (type === 'tool.call' || type === 'toolcall' || type === 'toolcallrequest') {
    const fn = asObject(payload.function)
    return parseLoopEvent(
      {
        type: 'tool.call',
        toolCallId: payload.toolCallId ?? payload.id,
        name: payload.name ?? fn?.name,
        args: payload.args ?? payload.arguments ?? fn?.arguments,
      },
      createdAt,
      sourceId,
      state
    )
  }
  if (type === 'tool.result' || type === 'toolresult') {
    const ret = asObject(payload.return_value)
    const id = asString(payload.toolCallId ?? payload.tool_call_id ?? payload.id) || sourceId
    return [
      toolResult(
        id,
        ret ? (ret.output ?? ret.message) : (payload.output ?? payload.content),
        ret?.is_error === true || payload.is_error === true,
        createdAt,
        state
      ),
    ]
  }
  if (type === 'context.undo' || type === 'context.undone' || type === 'agent.switched') {
    return parseInvalidation(
      payload,
      type === 'agent.switched' ? 'switch' : 'undo',
      createdAt,
      sourceId,
      state
    )
  }
  if (/^(?:interaction\.|approval|question)/.test(type)) {
    return parseInteraction(type, payload, createdAt, sourceId, state)
  }
  if (/compaction/.test(type)) {
    if (/begin/.test(type)) {
      return [makeText(sourceId, 'system', createdAt, '', state, { divider: { kind: 'compact' } })]
    }
    const summary = cleanCompactSummary(asString(payload.summary || payload.text))
    if (!summary && /end/.test(type)) return []
    return [
      makeText(sourceId, 'system', createdAt, summary, state, { divider: { kind: 'compact' } }),
    ]
  }
  const lifecycle = parseTurnLifecycle(type, rec, payload, createdAt, sourceId, state)
  if (lifecycle) return lifecycle
  return []
}

export const createKimiLineParser = (): ((line: string) => ParsedChatItem[]) => {
  const state: KimiParseState = {
    turnSeq: 0,
    turns: [],
    currentTurnId: '',
    turnAgent: new Map(),
    turnCompleted: new Set(),
    cancelledTurns: new Set(),
    interruptNotifiedTurns: new Set(),
    lastAssistant: null,
  }
  return (line: string) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.charCodeAt(0) !== 123) return []
    const rec = safeJsonParse(trimmed)
    return rec ? parseKimiEvent(rec, hashId(trimmed), state) : []
  }
}
