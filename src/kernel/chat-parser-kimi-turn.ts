import {
  asObject,
  asString,
  capField,
  cleanCompactSummary,
  cleanUserText,
  createToolCall,
  hashId,
  type JsonObject,
  type ParsedChatItem,
  redactImageData,
  safeJsonParse,
  tailLines,
} from './chat-parser-utils.ts'

export interface KimiParseState {
  turnSeq: number
  turns: string[]
  currentTurnId: string
  turnAgent: Map<string, string>
  turnCompleted: Set<string>
  cancelledTurns: Set<string>
  interruptNotifiedTurns: Set<string>
  lastAssistant: ParsedChatItem | null
}

const IMPORTED_RE = /<imported_conversation\b[^>]*>([\s\S]*?)<\/imported_conversation>/gi
const SYSTEM_REMINDER_RE = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi
const SYSTEM_REMINDER_ONLY_RE = /^(?:\s*<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>\s*)+$/i
const NON_HUMAN_ORIGINS = new Set([
  'injection',
  'compaction_summary',
  'task',
  'cron_job',
  'cron_missed',
  'hook_result',
  'retry',
])

export const extractPartsText = (content: unknown): { text: string; hasImage: boolean } => {
  if (typeof content === 'string') return { text: redactImageData(content), hasImage: false }
  if (!Array.isArray(content)) return { text: '', hasImage: false }
  const texts: string[] = []
  let hasImage = false
  for (const entry of content) {
    const part = asObject(entry)
    if (!part) continue
    if (part.type === 'text') {
      const t = asString(part.text).trim()
      if (t) texts.push(redactImageData(t))
    } else if (/^(?:image|image_url|photo)$/i.test(asString(part.type))) {
      hasImage = true
    }
  }
  return { text: texts.join('\n'), hasImage }
}

export const parseArgs = (raw: unknown): JsonObject | null => {
  if (typeof raw === 'string') {
    if (!raw.trim()) return null
    return safeJsonParse(raw) ?? { arguments: raw.slice(0, 2048) }
  }
  return asObject(raw)
}

export const makeText = (
  sourceId: string,
  kind: ParsedChatItem['kind'],
  createdAt: number | null,
  raw: string,
  state: KimiParseState,
  extra: Partial<ParsedChatItem> = {}
): ParsedChatItem => {
  const capped = capField(raw)
  return {
    sourceId,
    kind,
    created_at: createdAt,
    text: capped.text,
    ...(state.currentTurnId ? { turnId: state.currentTurnId } : {}),
    ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
    ...extra,
  }
}

export const asTurnId = (value: unknown): string => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return asString(value)
}

export const beginTurn = (
  rec: JsonObject,
  payload: JsonObject,
  state: KimiParseState,
  fallbackSeed: string
): string => {
  const explicit = asTurnId(
    rec.turnId ?? rec.turn_id ?? payload.turnId ?? payload.turn_id ?? payload.id
  )
  const turnId = explicit || `kimi-turn-${hashId(fallbackSeed)}-${++state.turnSeq}`
  state.currentTurnId = turnId
  if (state.turns[state.turns.length - 1] !== turnId) state.turns.push(turnId)
  const agent = asString(rec.agentId ?? rec.agent_id ?? payload.agentId)
  if (agent) state.turnAgent.set(turnId, agent)
  state.lastAssistant = null
  return turnId
}

const foldImported = (
  raw: string,
  sourceId: string,
  createdAt: number | null,
  state: KimiParseState
): ParsedChatItem[] => {
  IMPORTED_RE.lastIndex = 0
  if (!IMPORTED_RE.test(raw)) return []
  IMPORTED_RE.lastIndex = 0
  const out: ParsedChatItem[] = []
  let index = 0
  for (const match of raw.matchAll(IMPORTED_RE)) {
    const summary = cleanCompactSummary(match[1] ?? '')
    out.push(
      makeText(`${sourceId}:import:${index++}`, 'system', createdAt, summary, state, {
        divider: { kind: 'compact' },
      })
    )
  }
  const rest = raw.replace(IMPORTED_RE, '').trim()
  if (rest) {
    const cleaned = cleanUserText(rest)
    if (cleaned) out.push(makeText(sourceId, cleaned.kind, createdAt, cleaned.text, state))
  }
  return out
}

export const parsePrompt = (
  rec: JsonObject,
  payload: JsonObject,
  createdAt: number | null,
  sourceId: string,
  state: KimiParseState
): ParsedChatItem[] => {
  const origin = asObject(rec.origin) ?? asObject(payload.origin)
  const originKind = asString(origin?.kind)
  if (NON_HUMAN_ORIGINS.has(originKind)) return []
  if (originKind === 'skill_activation' && asString(origin?.trigger) !== 'user-slash') return []
  const rawInput = rec.input ?? rec.content ?? payload.input ?? payload.user_input ?? payload.prompt
  const { text, hasImage } = extractPartsText(rawInput)
  const combined = [text, hasImage ? '[图片]' : ''].filter(Boolean).join('\n\n')
  if (!combined || SYSTEM_REMINDER_ONLY_RE.test(combined)) return []
  beginTurn(rec, payload, state, sourceId)
  const imported = foldImported(combined, sourceId, createdAt, state)
  if (imported.length > 0) return imported
  if (originKind === 'shell_command') {
    const phase = asString(origin?.phase)
    if (phase === 'output') {
      const id = `shell:${sourceId}`
      return [
        {
          ...createToolCall(id, 'shell', { command: combined }, createdAt),
          turnId: state.currentTurnId,
        },
      ]
    }
    return [makeText(sourceId, 'user', createdAt, `! ${combined}`, state)]
  }
  if (originKind === 'system_trigger' && asString(origin?.name) !== 'subagent') return []
  const cleanedText = combined
    .replace(/<git-context>[\s\S]*?<\/git-context>/gi, '')
    .replace(SYSTEM_REMINDER_RE, '')
    .trim()
  const cleaned = cleanUserText(cleanedText)
  if (!cleaned) return []
  const prefix =
    originKind === 'skill_activation' || originKind === 'plugin_command'
      ? `/${asString(origin?.name) || 'skill'} `
      : ''
  return [
    makeText(sourceId, cleaned.kind, createdAt, `${prefix}${cleaned.text}`, state, {
      ...(cleaned.deliveries ? { deliveries: cleaned.deliveries } : {}),
    }),
  ]
}

export const toolResult = (
  id: string,
  rawOutput: unknown,
  isError: boolean,
  createdAt: number | null,
  state: KimiParseState
): ParsedChatItem => {
  const { text, hasImage } = extractPartsText(rawOutput)
  const output = [text, hasImage ? '[图片]' : ''].filter(Boolean).join('\n')
  return {
    sourceId: id,
    kind: 'tool_call',
    created_at: createdAt,
    text: '',
    tool: {
      name: '',
      summary: '',
      status: isError ? 'error' : 'done',
      output_tail: tailLines(output),
    },
    toolUseId: id,
    isToolResult: true,
    stepGroup: true,
    ...(state.currentTurnId ? { turnId: state.currentTurnId } : {}),
  }
}

export const parseLoopEvent = (
  event: JsonObject,
  createdAt: number | null,
  sourceId: string,
  state: KimiParseState
): ParsedChatItem[] => {
  switch (asString(event.type)) {
    case 'content.part': {
      const part = asObject(event.part) ?? event
      const partType = asString(part.type)
      if (partType === 'text') {
        const raw = redactImageData(asString(part.text).trim())
        if (!raw) return []
        const item = makeText(sourceId, 'assistant', createdAt, raw, state, { turnRole: 'process' })
        state.lastAssistant = item
        return [item]
      }
      if (partType === 'think' || partType === 'thinking') {
        const raw = asString(part.think || part.thinking || part.text).trim()
        return raw
          ? [makeText(sourceId, 'thinking', createdAt, raw, state, { stepGroup: true })]
          : []
      }
      if (/^image/.test(partType)) {
        return [
          makeText(sourceId, 'assistant', createdAt, '[图片]', state, { turnRole: 'process' }),
        ]
      }
      return []
    }
    case 'tool.call': {
      const id = asString(event.toolCallId ?? event.tool_call_id ?? event.id) || sourceId
      const name = asString(event.name) || 'Tool'
      const item = createToolCall(id, name, parseArgs(event.args ?? event.arguments), createdAt)
      return [{ ...item, ...(state.currentTurnId ? { turnId: state.currentTurnId } : {}) }]
    }
    case 'tool.result': {
      const id = asString(event.toolCallId ?? event.tool_call_id ?? event.id) || sourceId
      const result = asObject(event.result) ?? event
      return [
        toolResult(
          id,
          result.output ?? result.content,
          result.isError === true || result.is_error === true,
          createdAt,
          state
        ),
      ]
    }
    default:
      return []
  }
}
