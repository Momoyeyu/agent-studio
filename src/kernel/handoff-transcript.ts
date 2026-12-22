import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { BranchInvalidationTracker } from './chat-invalidation.ts'
import { parseGeminiMessages } from './chat-parser-gemini.ts'
import {
  asObject,
  asString,
  type ChatBrandParser,
  createChatParser,
  isCompactContinuationText,
  MAX_LINE_BYTES,
  type ParsedChatItem,
  parseStudioDeliveries,
  READ_WINDOW_BYTES,
  redactImageData,
  safeJsonParse,
} from './chat-parsers.ts'
import { isSqliteChatPath } from './chat-sqlite.ts'
import { excerpt, type HandoffTurn } from './handoff-brief.ts'
import { readHandoffSqlite } from './handoff-sqlite.ts'

export interface TranscriptDigest {
  recentUserPrompts: string[]
  recentAssistantOutputs: string[]
  sourceFile: string | null
  turns: HandoffTurn[]
  sampled: boolean
}

export interface DigestInput {
  brand: string
  transcriptPaths: string[]
  sessionId?: string | null
  maxUserPrompts?: number
  maxAssistantOutputs?: number
}

const HEAD_BYTES = 512 * 1024
const MAX_FILES = 3
const ARTIFACT_MARKER = /^\[Agent Studio (?:(?:session )?handoff|会话接力)\]/i
const HOUSEKEEPING =
  /^(?:# AGENTS\.md instructions for |<(?:environment_context|system-reminder|user_instructions|permissions instructions|INSTRUCTIONS|turn_aborted|task-notification|local-command|command-|system_instruction|developer_instructions|tools|skill)(?:\b|>)|\[studio\] From\b)/i

export const isHandoffNoise = (text: string): boolean =>
  !text ||
  ARTIFACT_MARKER.test(text) ||
  HOUSEKEEPING.test(text) ||
  /^\[Request interrupted by user(?: for tool use)?\]$/i.test(text) ||
  isCompactContinuationText(text)

const publicText = (raw: string): string =>
  redactImageData(raw)
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\[(?:图片|文件|image)\]/gi, '')
    .trim()

const toTurns = (items: ParsedChatItem[]): HandoffTurn[] => {
  const turns: HandoffTurn[] = []
  const lastById = new Map<string, HandoffTurn>()
  for (const item of new BranchInvalidationTracker().pruneWindow('handoff', items)) {
    if (item.kind !== 'user' && item.kind !== 'assistant' && !item.deliveries?.length) continue
    const text = publicText(item.text)
    const deliveries = item.deliveries ?? (item.kind === 'user' ? parseStudioDeliveries(text) : [])
    const at = item.created_at ?? undefined
    if (deliveries.length || /<\/?studio-message\b/i.test(text)) {
      for (const delivery of deliveries) {
        const body = publicText(delivery.body)
        if (delivery.kind === 'system' || isHandoffNoise(body)) continue
        turns.push({
          kind: delivery.kind === 'report' ? 'report' : 'send',
          from: delivery.from,
          text: excerpt(body, 640),
          at,
        })
      }
      continue
    }
    if (isHandoffNoise(text)) continue
    if (item.kind === 'user') {
      turns.push({ kind: 'user', text: excerpt(text, 1400), at })
      continue
    }
    const kind = item.turnRole === 'process' ? 'progress' : (item.turnRole ?? 'reply')
    const clipped = excerpt(text, 1600)
    const previous = lastById.get(item.sourceId)
    if (previous && previous === turns.at(-1) && previous.text === clipped) {
      if (kind === 'final') previous.kind = 'final'
      continue
    }
    const turn = { kind, text: clipped, at } satisfies HandoffTurn
    lastById.set(item.sourceId, turn)
    turns.push(turn)
  }
  return turns
}

const publicParts = (content: unknown): string => {
  if (!Array.isArray(content)) return asString(content)
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      const block = asObject(part)
      if (
        !block ||
        block.thought ||
        !['text', 'input_text', 'output_text'].includes(asString(block.type))
      )
        return ''
      return asString(block.text)
    })
    .filter(Boolean)
    .join('\n')
}

const parseLine = (brand: string, parser: ChatBrandParser, line: string): ParsedChatItem[] => {
  const record = safeJsonParse(line)
  if (!record || record.isMeta || record.isSidechain || record.isApiErrorMessage) return []
  if (brand === 'codex') {
    const payload = asObject(record.payload)
    if (!payload) return []
    if (record.type === 'response_item') {
      if (payload.type !== 'message') return []
      if (payload.recipient && payload.recipient !== 'all') return []
      if (payload.phase === 'analysis') return []
      const content = publicText(publicParts(payload.content))
      if (!content) return []
      payload.content = excerpt(content, MAX_LINE_BYTES / 2)
      return parser.parseLine(JSON.stringify(record))
    }
    if (record.type !== 'event_msg' || payload.phase === 'analysis') return []
    if (payload.type === 'user_message' || payload.type === 'agent_message') {
      const message = publicText(asString(payload.message))
      const { type, phase } = payload
      return parser.parseLine(
        JSON.stringify({
          type: 'event_msg',
          timestamp: record.timestamp,
          payload: { type, phase, message: excerpt(message, MAX_LINE_BYTES / 2) },
        })
      )
    }
  }
  if (brand === 'agy' && record.type === 'PLANNER_RESPONSE' && !record.content) {
    record.content = asString(record.response) || publicParts(record.parts)
    return parser.parseLine(JSON.stringify(record))
  }
  if (brand === 'claude' && Buffer.byteLength(line) > MAX_LINE_BYTES) {
    const message = asObject(record.message)
    if (!message) return []
    message.content = excerpt(publicText(publicParts(message.content)), MAX_LINE_BYTES / 2)
    return parser.parseLine(JSON.stringify(record))
  }
  if (['codex', 'claude', 'agy', 'gemini', 'qwen', 'kimi'].includes(brand)) {
    return parser.parseLine(line)
  }
  const message = asObject(record.message) ?? record
  const role = message.role
  if (role !== 'user' && role !== 'assistant') return []
  return [{ sourceId: '', kind: role, created_at: null, text: publicParts(message.content) }]
}

const readRange = (fd: number, offset: number, length: number): Buffer => {
  const chunk = Buffer.allocUnsafe(length)
  return chunk.subarray(0, readSync(fd, chunk, 0, length, offset))
}

// A suffix of a Gemini document isn't valid JSON. Walk backwards from the array end,
// skipping quoted braces, to recover complete public messages within the tail budget.
const trailingMessages = (tail: string): unknown[] => {
  const messages: unknown[] = []
  let depth = 0
  let inString = false
  let end = 0
  for (let i = tail.lastIndexOf(']') - 1; i >= 0; i--) {
    const char = tail[i]
    if (char === '"') {
      let backslashes = 0
      while (tail[i - backslashes - 1] === '\\') backslashes++
      if (backslashes % 2 === 0) inString = !inString
    }
    if (inString) continue
    if (char === '}') {
      if (!depth) end = i + 1
      depth++
    } else if (char === '{' && depth && --depth === 0) {
      messages.push(safeJsonParse(tail.slice(i, end)))
    } else if (char === '[' && depth === 0) break
  }
  return messages.reverse()
}

const readDocument = (fd: number, size: number): ParsedChatItem[] => {
  if (size <= READ_WINDOW_BYTES) {
    const doc: unknown = JSON.parse(readRange(fd, 0, size).toString('utf8'))
    const messages = Array.isArray(doc) ? doc : asObject(doc)?.messages
    return Array.isArray(messages) ? parseGeminiMessages(messages) : []
  }
  const head = readRange(fd, 0, HEAD_BYTES).toString('utf8')
  const tailSize = READ_WINDOW_BYTES - HEAD_BYTES
  const tail = readRange(fd, size - tailSize, tailSize).toString('utf8')
  const start = /(?:"messages"\s*:\s*|^\s*)\[/.exec(head)
  if (!start) return []
  const messages: unknown[] = []
  let depth = 0
  let inString = false
  let begin = 0
  for (let i = start.index + start[0].length; i < head.length; i++) {
    const char = head[i]
    if (inString && char === '\\') i++
    else if (char === '"') inString = !inString
    else if (!inString && char === '{') {
      if (depth++ === 0) begin = i
    } else if (!inString && char === '}' && --depth === 0) {
      messages.push(safeJsonParse(head.slice(begin, i + 1)))
    } else if (!inString && char === ']' && depth === 0) break
  }
  return parseGeminiMessages([...messages, ...trailingMessages(tail)])
}

const readNative = (file: string, { brand, sessionId }: DigestInput) => {
  if (isSqliteChatPath(file) || brand === 'opencode') {
    return readHandoffSqlite(file, brand, sessionId ?? '')
  }
  const fd = openSync(file, 'r')
  try {
    const { size } = fstatSync(fd)
    const sampled = size > READ_WINDOW_BYTES
    if (file.endsWith('.json')) return { items: readDocument(fd, size), sampled }
    if (!file.endsWith('.jsonl')) return { items: [], sampled }
    const slices: Buffer[] = []
    if (sampled) {
      const head = readRange(fd, 0, HEAD_BYTES)
      slices.push(head.subarray(0, head.lastIndexOf(10) + 1))
      const tailSize = READ_WINDOW_BYTES - HEAD_BYTES
      const tail = readRange(fd, size - tailSize - 1, tailSize + 1)
      const newline = tail.indexOf(10)
      if (newline >= 0) slices.push(tail.subarray(newline + 1))
    } else slices.push(readRange(fd, 0, size))
    const items: ParsedChatItem[] = []
    for (const slice of slices) {
      const parser = createChatParser(brand)
      for (const line of slice.toString('utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          items.push(...parseLine(brand, parser, line))
        } catch {
          // An incomplete record must not discard other valid turns in the same window.
        }
      }
    }
    return { items, sampled }
  } finally {
    closeSync(fd)
  }
}

const retain = (
  turns: HandoffTurn[],
  input: DigestInput,
  sourceFile: string | null,
  sampled: boolean
): TranscriptDigest => {
  const users = turns.filter((turn) => turn.kind === 'user')
  const replies = turns.filter((turn) => ['final', 'progress', 'reply'].includes(turn.kind))
  const sends = turns.filter((turn) => turn.kind === 'send')
  const latestUsers = users.slice(-(input.maxUserPrompts ?? 5))
  const latestReplies = replies.slice(-(input.maxAssistantOutputs ?? 3))
  const selected = new Set([
    users[0],
    ...latestUsers,
    ...latestReplies,
    replies.findLast((turn) => turn.kind === 'final'),
    sends[0],
    sends.at(-1),
    turns.findLast((turn) => turn.kind === 'report'),
  ])
  return {
    recentUserPrompts: latestUsers.map((turn) => turn.text),
    recentAssistantOutputs: latestReplies.map((turn) => turn.text),
    turns: turns.filter((item) => selected.has(item)),
    sourceFile,
    sampled,
  }
}

export const extractTranscriptDigest = (input: DigestInput): TranscriptDigest => {
  const paths = [...new Set(input.transcriptPaths)]
  const split = input.brand === 'codex' && paths.length > 1
  const candidates = split
    ? [...paths.slice(0, MAX_FILES - 1), paths.at(-1)]
    : paths.slice(0, MAX_FILES)
  let sourceFile: string | null = null
  let sampled = paths.length > MAX_FILES
  const turns: HandoffTurn[] = []
  for (const file of new Set(candidates)) {
    if (!file) continue
    try {
      const result = readNative(file, input)
      const visible = toTurns(result.items)
      if (!visible.length) continue
      sourceFile ??= file
      sampled ||= result.sampled
      turns.unshift(...visible)
      if (!split) break
    } catch {
      // A missing, locked or malformed candidate can have a readable companion.
    }
  }
  return retain(turns, input, sourceFile, sampled)
}
