import { responseTextChunks } from './response-stream.ts'

export interface CompletionBody {
  text: string
  finish_reason?: string
}

interface JsonDelta {
  content: string
  finishReason?: string
  error: boolean
}

const readTextContent = (content: unknown): string | null => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || !content.length) return null
  let text = ''
  for (const part of content) {
    if (part?.type !== 'text' || typeof part.text !== 'string' || !part.text) return null
    text += part.text
  }
  return text
}

const extractJsonDelta = (value: unknown): JsonDelta => {
  if (!value || typeof value !== 'object') return { content: '', error: true }
  const record = value as Record<string, unknown>
  if (record.error) return { content: '', error: true }
  const choice = Array.isArray(record.choices)
    ? (record.choices[0] as Record<string, unknown> | undefined)
    : undefined
  if (!choice) return { content: '', error: false }
  const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : undefined
  const delta = choice.delta as Record<string, unknown> | undefined
  const message = choice.message as Record<string, unknown> | undefined
  const content = readTextContent(delta?.content ?? message?.content ?? choice.text ?? '')
  return { content: content ?? '', finishReason, error: content === null }
}

const tryParseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const toBody = (text: string, finishReason?: string): CompletionBody =>
  finishReason ? { text, finish_reason: finishReason } : { text }

interface SseState {
  content: string
  finishReason?: string
  sawDataLine: boolean
  streamError: boolean
  done: boolean
}

const consumeSseLine = (line: string, state: SseState, onActivity: () => void): void => {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return
  const payload = trimmed.slice(5).trim()
  if (!payload) return
  state.sawDataLine = true
  onActivity()
  if (payload === '[DONE]') {
    state.done = true
    return
  }
  const parsed = tryParseJson(payload)
  if (parsed === undefined) {
    if (payload.startsWith('{') || payload.startsWith('[')) {
      state.streamError = true
      state.done = true
      return
    }
    state.content += payload
    return
  }
  const delta = extractJsonDelta(parsed)
  if (delta.error) {
    state.streamError = true
    state.done = true
    return
  }
  if (delta.finishReason) state.finishReason = delta.finishReason
  state.content += delta.content
}

export const readCompletionBody = async (
  response: Response,
  signal: AbortSignal,
  onActivity: () => void
): Promise<{ ok: true; body: CompletionBody } | { ok: false }> => {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  const json = contentType.includes('application/json')
  const eventStream = contentType.includes('text/event-stream')
  // JSON bodies carry no SSE comments, so arriving bytes renew TTFT/idle directly. A generic
  // content type stays on data-line activity unless its first non-blank byte looks like JSON.
  let jsonBody = json
  const state: SseState = { content: '', sawDataLine: false, streamError: false, done: false }
  let pending = ''
  let full = ''
  for await (const chunk of responseTextChunks(response, signal)) {
    if (!state.sawDataLine) {
      full += chunk
      if (!jsonBody && !eventStream) {
        const first = full.trimStart()[0]
        jsonBody = first === '{' || first === '['
      }
      if (jsonBody) onActivity()
    }
    if (jsonBody) continue
    const lines = (pending + chunk).split(/\r?\n/)
    pending = lines.pop() ?? ''
    for (const line of lines) {
      consumeSseLine(line, state, onActivity)
      if (state.done) break
    }
    if (state.sawDataLine) full = ''
    if (state.done) break
  }
  if (signal.aborted) return { ok: false }
  if (!state.done && pending) consumeSseLine(pending, state, onActivity)
  if (state.streamError) return { ok: false }
  if (state.sawDataLine) {
    if (!state.done && !state.finishReason) return { ok: false }
    return { ok: true, body: toBody(state.content, state.finishReason) }
  }
  const trimmed = full.trim()
  if (!trimmed) return { ok: false }
  const parsed = tryParseJson(trimmed)
  if (parsed === undefined) return { ok: false }
  const delta = extractJsonDelta(parsed)
  return delta.error
    ? { ok: false }
    : { ok: true, body: toBody(delta.content, delta.finishReason ?? state.finishReason) }
}
