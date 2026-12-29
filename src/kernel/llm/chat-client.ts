import {
  isLlmConfigured,
  LLM_TEST_TIMEOUT_MS,
  type LlmErrorCode,
  type LlmProviderConfig,
  type LlmTestResult,
  redactSecret,
  resolveLlmEndpoint,
} from '../../shared/llm.ts'
import { errorBodyMentionsTemperature } from './error-body-probe.ts'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ChatCompletionRequest {
  model: string
  messages: ChatMessage[]
  maxTokens: number
  temperature: number
  stream: boolean
  firstChunkTimeoutMs: number
  hardTimeoutMs: number
  idleTimeoutMs: number
}

export type ChatCompletionOutcome =
  | { ok: true; text: string; latency_ms: number }
  | { ok: false; error_code: LlmErrorCode; status?: number; latency_ms: number }

export interface ChatClientDeps {
  fetchImpl?: typeof fetch
  setTimeoutFn?: (callback: () => void, ms: number) => unknown
  clearTimeoutFn?: (handle: unknown) => void
  now?: () => number
}

export interface ChatCompletionOptions {
  signal?: AbortSignal
  deps?: ChatClientDeps
}

const ERROR_MESSAGES: Record<LlmErrorCode, string> = {
  not_configured: '请先填写完整的服务地址、模型和 API Key',
  invalid_endpoint: '服务地址无效：仅支持本机 http(s):// 或远程 https://，且不能包含账号密码',
  unauthorized: '鉴权失败（401），请检查 API Key',
  forbidden: '无访问权限（403），请检查 API Key 权限',
  not_found: '接口或模型不存在（404），请检查服务地址与模型名',
  rate_limited: '请求过于频繁（429），请稍后重试',
  bad_request: '请求被拒绝，请检查模型名是否可用',
  server_error: '服务端错误（5xx），请稍后重试',
  timeout: '连接超时，请检查服务地址或网络',
  aborted: '请求已取消',
  network_error: '无法连接到服务，请检查服务地址与网络',
  bad_response: '服务返回了无法解析的响应，请确认兼容 OpenAI Chat Completions',
}

export const llmErrorMessage = (code: LlmErrorCode): string => ERROR_MESSAGES[code]

const mapHttpStatus = (status: number): LlmErrorCode => {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'server_error'
  if (status >= 400) return 'bad_request'
  return 'bad_response'
}

interface JsonDelta {
  content: string
  error: boolean
}

/** Reads content from an OpenAI-shaped chunk; reasoning fields are liveness only and never returned. */
const extractJsonDelta = (value: unknown): JsonDelta => {
  if (!value || typeof value !== 'object') return { content: '', error: true }
  const record = value as Record<string, unknown>
  if (record.error) return { content: '', error: true }
  const choice = Array.isArray(record.choices)
    ? (record.choices[0] as Record<string, unknown> | undefined)
    : undefined
  if (!choice) return { content: '', error: false }
  const delta = choice.delta as Record<string, unknown> | undefined
  if (typeof delta?.content === 'string') return { content: delta.content, error: false }
  const message = choice.message as Record<string, unknown> | undefined
  if (typeof message?.content === 'string') return { content: message.content, error: false }
  if (typeof choice.text === 'string') return { content: choice.text, error: false }
  return { content: '', error: false }
}

const tryParseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

interface SseState {
  content: string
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
    state.content += payload
    return
  }
  const delta = extractJsonDelta(parsed)
  if (delta.error) {
    state.streamError = true
    state.done = true
    return
  }
  state.content += delta.content
}

interface StageTimers {
  noteDataActivity: () => void
  resetAttempt: () => void
  clearAll: () => void
}

const createStageTimers = (
  request: ChatCompletionRequest,
  deps: Required<Pick<ChatClientDeps, 'setTimeoutFn' | 'clearTimeoutFn'>>,
  onTimeout: () => void
): StageTimers => {
  let firstChunkHandle: unknown = null
  let idleHandle: unknown = null
  const clearFirstChunk = () => {
    if (firstChunkHandle === null) return
    deps.clearTimeoutFn(firstChunkHandle)
    firstChunkHandle = null
  }
  const clearIdle = () => {
    if (idleHandle === null) return
    deps.clearTimeoutFn(idleHandle)
    idleHandle = null
  }
  const hardHandle = deps.setTimeoutFn(onTimeout, request.hardTimeoutMs)
  firstChunkHandle = deps.setTimeoutFn(onTimeout, request.firstChunkTimeoutMs)
  return {
    noteDataActivity: () => {
      clearFirstChunk()
      clearIdle()
      idleHandle = deps.setTimeoutFn(onTimeout, request.idleTimeoutMs)
    },
    resetAttempt: () => {
      clearFirstChunk()
      clearIdle()
      firstChunkHandle = deps.setTimeoutFn(onTimeout, request.firstChunkTimeoutMs)
    },
    clearAll: () => {
      clearFirstChunk()
      clearIdle()
      deps.clearTimeoutFn(hardHandle)
    },
  }
}

const readResponseBody = async (
  response: Response,
  signal: AbortSignal,
  onActivity: () => void
): Promise<{ ok: true; text: string } | { ok: false }> => {
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('application/json')) {
    const parsed = tryParseJson(await response.text())
    const delta = extractJsonDelta(parsed)
    return delta.error ? { ok: false } : { ok: true, text: delta.content }
  }
  const raw = await readTextStream(response, signal, onActivity)
  if (!raw.ok) return { ok: false }
  return interpretEventStream(raw.text, raw.state)
}

const readTextStream = async (
  response: Response,
  signal: AbortSignal,
  onActivity: () => void
): Promise<{ ok: true; text: string; state: SseState } | { ok: false }> => {
  const state: SseState = { content: '', sawDataLine: false, streamError: false, done: false }
  if (!response.body) {
    const text = await response.text()
    for (const line of text.split(/\r?\n/)) consumeSseLine(line, state, onActivity)
    return { ok: true, text, state }
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  let full = ''
  try {
    while (!state.done && !signal.aborted) {
      const chunk = await reader.read()
      if (chunk.done) break
      const decoded = decoder.decode(chunk.value, { stream: true })
      full += decoded
      pending += decoded
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) consumeSseLine(line, state, onActivity)
    }
    if (!state.done && pending) consumeSseLine(pending, state, onActivity)
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return { ok: true, text: full, state }
}

const interpretEventStream = (
  full: string,
  state: SseState
): { ok: true; text: string } | { ok: false } => {
  if (state.streamError) return { ok: false }
  if (state.sawDataLine) return { ok: true, text: state.content }
  const trimmed = full.trim()
  if (!trimmed) return { ok: false }
  const parsed = tryParseJson(trimmed)
  if (parsed === undefined) return { ok: false }
  const delta = extractJsonDelta(parsed)
  return delta.error ? { ok: false } : { ok: true, text: delta.content }
}

const buildHeaders = (apiKey: string): Record<string, string> => {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const key = apiKey.trim()
  if (key) headers.authorization = `Bearer ${key}`
  return headers
}

const buildRequestInit = (
  apiKey: string,
  request: ChatCompletionRequest,
  includeTemperature: boolean,
  signal: AbortSignal
): RequestInit => ({
  method: 'POST',
  headers: buildHeaders(apiKey),
  body: JSON.stringify({
    model: request.model,
    stream: request.stream,
    ...(includeTemperature ? { temperature: request.temperature } : {}),
    max_tokens: request.maxTokens,
    messages: request.messages,
  }),
  redirect: 'error',
  signal,
})

/**
 * OpenAI-compatible Chat Completions call with staged timeouts and abort propagation.
 * Retries at most once with `temperature` omitted when an HTTP 400 body rejects that parameter,
 * inside the same AbortController and hard-timeout budget.
 * Never throws for provider/network failures and never logs prompts, completions, or the API key.
 */
export const streamChatCompletion = async (
  config: LlmProviderConfig,
  request: ChatCompletionRequest,
  options: ChatCompletionOptions = {}
): Promise<ChatCompletionOutcome> => {
  const now = options.deps?.now ?? Date.now
  const startedAt = now()
  const elapsed = () => Math.max(0, now() - startedAt)
  const endpoint = resolveLlmEndpoint(config.base_url)
  if (endpoint.kind === 'invalid') {
    return { ok: false, error_code: 'invalid_endpoint', latency_ms: elapsed() }
  }
  if (endpoint.kind === 'unset' || !isLlmConfigured(config)) {
    return { ok: false, error_code: 'not_configured', latency_ms: elapsed() }
  }
  if (options.signal?.aborted) return { ok: false, error_code: 'aborted', latency_ms: elapsed() }

  const controller = new AbortController()
  let abortCode: LlmErrorCode = 'aborted'
  const onTimeout = () => {
    abortCode = 'timeout'
    controller.abort()
  }
  const onExternalAbort = () => {
    abortCode = 'aborted'
    controller.abort()
  }
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })
  const timers = createStageTimers(
    request,
    {
      setTimeoutFn: options.deps?.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimeoutFn:
        options.deps?.clearTimeoutFn ?? ((handle) => clearTimeout(handle as NodeJS.Timeout)),
    },
    onTimeout
  )
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  aborted.catch(() => undefined)

  try {
    const fetchImpl = options.deps?.fetchImpl ?? fetch
    let includeTemperature = true
    let canRetry = true
    for (;;) {
      const response = await Promise.race([
        fetchImpl(
          endpoint.url,
          buildRequestInit(config.api_key, request, includeTemperature, controller.signal)
        ),
        aborted,
      ])
      if (response.ok) {
        const body = await Promise.race([
          readResponseBody(response, controller.signal, timers.noteDataActivity),
          aborted,
        ])
        if (!body.ok) return { ok: false, error_code: 'bad_response', latency_ms: elapsed() }
        return { ok: true, text: body.text, latency_ms: elapsed() }
      }
      const status = response.status
      const retryable =
        canRetry &&
        status === 400 &&
        (await Promise.race([errorBodyMentionsTemperature(response), aborted]))
      if (controller.signal.aborted)
        return { ok: false, error_code: abortCode, latency_ms: elapsed() }
      if (!retryable) {
        await response.body?.cancel().catch(() => undefined)
        return {
          ok: false,
          error_code: mapHttpStatus(status),
          status,
          latency_ms: elapsed(),
        }
      }
      canRetry = false
      includeTemperature = false
      timers.resetAttempt()
    }
  } catch {
    if (controller.signal.aborted)
      return { ok: false, error_code: abortCode, latency_ms: elapsed() }
    return { ok: false, error_code: 'network_error', latency_ms: elapsed() }
  } finally {
    timers.clearAll()
    options.signal?.removeEventListener('abort', onExternalAbort)
    controller.abort()
  }
}

/** Explicit user-triggered connectivity check. Never runs in the background and never echoes bodies. */
export const testLlmConnection = async (
  config: LlmProviderConfig,
  deps: ChatClientDeps = {}
): Promise<LlmTestResult> => {
  const outcome = await streamChatCompletion(
    config,
    {
      model: config.model,
      messages: [{ role: 'user', content: 'Hi' }],
      maxTokens: 1,
      temperature: 0,
      stream: false,
      firstChunkTimeoutMs: LLM_TEST_TIMEOUT_MS,
      hardTimeoutMs: LLM_TEST_TIMEOUT_MS,
      idleTimeoutMs: LLM_TEST_TIMEOUT_MS,
    },
    { deps }
  )
  if (outcome.ok) return { ok: true, latency_ms: outcome.latency_ms }
  console.warn('[llm] test connection failed', {
    error_code: outcome.error_code,
    status: outcome.status,
    latency_ms: outcome.latency_ms,
  })
  return {
    ok: false,
    latency_ms: outcome.latency_ms,
    ...(outcome.status === undefined ? {} : { status: outcome.status }),
    error_code: outcome.error_code,
    message: redactSecret(llmErrorMessage(outcome.error_code), config.api_key),
  }
}
