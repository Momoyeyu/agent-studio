import {
  isLlmConfigured,
  LLM_TEST_TIMEOUT_MS,
  type LlmErrorCode,
  type LlmProviderConfig,
  type LlmTestResult,
  redactSecret,
  resolveLlmEndpoint,
} from '../../shared/llm.ts'
import { readCompletionBody } from './completion-body.ts'
import { type ProviderFallbackHints, probeProviderFallbacks } from './error-body-probe.ts'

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
  | { ok: true; text: string; finish_reason?: string; latency_ms: number }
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

const buildHeaders = (apiKey: string): Record<string, string> => {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const key = apiKey.trim()
  if (key) headers.authorization = `Bearer ${key}`
  return headers
}

interface RequestParams {
  includeTemperature: boolean
  tokenParam: 'max_tokens' | 'max_completion_tokens'
}

const MAX_PROVIDER_ATTEMPTS = 3
export const LLM_TEST_MAX_TOKENS = 16

const buildRequestInit = (
  apiKey: string,
  request: ChatCompletionRequest,
  params: RequestParams,
  signal: AbortSignal
): RequestInit => ({
  method: 'POST',
  headers: buildHeaders(apiKey),
  body: JSON.stringify({
    model: request.model,
    stream: request.stream,
    ...(params.includeTemperature ? { temperature: request.temperature } : {}),
    [params.tokenParam]: request.maxTokens,
    messages: request.messages,
  }),
  redirect: 'error',
  signal,
})

const nextFallbackParams = (
  current: RequestParams,
  hints: ProviderFallbackHints
): RequestParams | null => {
  const includeTemperature = current.includeTemperature && !hints.omitTemperature
  const tokenParam =
    current.tokenParam === 'max_tokens' && hints.preferCompletionTokens
      ? 'max_completion_tokens'
      : current.tokenParam
  if (includeTemperature === current.includeTemperature && tokenParam === current.tokenParam) {
    return null
  }
  return { includeTemperature, tokenParam }
}

const readSuccessOutcome = async (
  response: Response,
  signal: AbortSignal,
  aborted: Promise<never>,
  onActivity: () => void,
  abortCode: () => LlmErrorCode,
  elapsed: () => number
): Promise<ChatCompletionOutcome> => {
  const result = await Promise.race([readCompletionBody(response, signal, onActivity), aborted])
  if (signal.aborted) return { ok: false, error_code: abortCode(), latency_ms: elapsed() }
  if (!result.ok) return { ok: false, error_code: 'bad_response', latency_ms: elapsed() }
  return {
    ok: true,
    text: result.body.text,
    ...(result.body.finish_reason ? { finish_reason: result.body.finish_reason } : {}),
    latency_ms: elapsed(),
  }
}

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
    if (controller.signal.aborted) return
    abortCode = 'timeout'
    controller.abort()
  }
  const onExternalAbort = () => controller.abort()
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

  let activeBody: ReadableStream<Uint8Array> | null = null
  const fail = (code: LlmErrorCode, status?: number): ChatCompletionOutcome =>
    status === undefined
      ? { ok: false, error_code: code, latency_ms: elapsed() }
      : { ok: false, error_code: code, status, latency_ms: elapsed() }
  try {
    const fetchImpl = options.deps?.fetchImpl ?? fetch
    let params: RequestParams = { includeTemperature: true, tokenParam: 'max_tokens' }
    for (let attempt = 1; ; attempt += 1) {
      const response = await Promise.race([
        fetchImpl(
          endpoint.url,
          buildRequestInit(config.api_key, request, params, controller.signal)
        ),
        aborted,
      ])
      activeBody = response.body
      if (response.ok) {
        return await readSuccessOutcome(
          response,
          controller.signal,
          aborted,
          timers.noteDataActivity,
          () => abortCode,
          elapsed
        )
      }
      const status = response.status
      if (status !== 400 || attempt >= MAX_PROVIDER_ATTEMPTS) {
        return fail(mapHttpStatus(status), status)
      }
      const hints = await Promise.race([
        probeProviderFallbacks(response, controller.signal),
        aborted,
      ])
      if (controller.signal.aborted) return fail(abortCode)
      const next = nextFallbackParams(params, hints)
      if (!next) return fail(mapHttpStatus(status), status)
      params = next
      timers.resetAttempt()
    }
  } catch {
    return fail(controller.signal.aborted ? abortCode : 'network_error')
  } finally {
    timers.clearAll()
    options.signal?.removeEventListener('abort', onExternalAbort)
    controller.abort()
    if (activeBody && !activeBody.locked) void activeBody.cancel().catch(() => undefined)
  }
}

export const testLlmConnection = async (
  config: LlmProviderConfig,
  deps: ChatClientDeps = {}
): Promise<LlmTestResult> => {
  const outcome = await streamChatCompletion(
    config,
    {
      model: config.model,
      messages: [{ role: 'user', content: 'Hi' }],
      maxTokens: LLM_TEST_MAX_TOKENS,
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
