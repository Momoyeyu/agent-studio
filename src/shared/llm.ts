// Generic bring-your-own-key LLM provider contract (OpenAI-compatible Chat Completions).
// Feature-agnostic: consumers such as voice polish read this config without owning it.

export type LlmEndpointKind = 'unset' | 'loopback' | 'cloud' | 'invalid'

export type LlmEndpointResolution =
  | { kind: 'unset' }
  | { kind: 'invalid' }
  | { kind: 'loopback' | 'cloud'; url: string }

export interface LlmProviderConfig {
  base_url: string
  model: string
  /** Kernel-only secret. Never serialized into an RPC response, event, or log. */
  api_key: string
}

/** Renderer-safe projection of `LlmProviderConfig`; structurally has no `api_key`. */
export interface LlmConfigView {
  base_url: string
  model: string
  has_api_key: boolean
  api_key_hint: string | null
  endpoint_kind: LlmEndpointKind
  configured: boolean
}

export interface LlmConfigPatch {
  /** `''` clears the endpoint; invalid non-empty values are rejected by the kernel. */
  base_url?: string
  model?: string
  /** Write-only: a string sets, `null` clears, `undefined` keeps the stored key only at the same endpoint. */
  api_key?: string | null
}

export type LlmErrorCode =
  | 'not_configured'
  | 'invalid_endpoint'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'bad_request'
  | 'server_error'
  | 'timeout'
  | 'aborted'
  | 'network_error'
  | 'bad_response'

export interface LlmTestInput {
  base_url?: string
  model?: string
  /** Stored key is used only when omitted AND the normalized endpoint matches stored config. */
  api_key?: string
}

export interface LlmTestResult {
  ok: boolean
  latency_ms: number
  status?: number
  error_code?: LlmErrorCode
  /** Fixed template plus status; never echoes the provider body and always redacts the key. */
  message?: string
}

export const DEFAULT_LLM_PROVIDER_CONFIG: LlmProviderConfig = {
  base_url: '',
  model: '',
  api_key: '',
}

export const DEFAULT_LLM_CONFIG_VIEW: LlmConfigView = {
  base_url: '',
  model: '',
  has_api_key: false,
  api_key_hint: null,
  endpoint_kind: 'unset',
  configured: false,
}

export const LLM_TEST_TIMEOUT_MS = 5000

const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/

const isLoopbackHostname = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return host === 'localhost' || host === '::1' || LOOPBACK_IPV4.test(host)
}

const normalizeChatPath = (pathname: string): string => {
  const trimmed = pathname.replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) return trimmed
  if (trimmed.endsWith('/v1')) return `${trimmed}/chat/completions`
  return `${trimmed}/v1/chat/completions`
}

/**
 * Validates a user-entered base URL and resolves the Chat Completions endpoint.
 * Loopback hosts accept `http:` or `https:`; remote hosts require `https:` and carry no URL credentials.
 */
export const resolveLlmEndpoint = (raw: string): LlmEndpointResolution => {
  const trimmed = raw.trim()
  if (!trimmed) return { kind: 'unset' }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { kind: 'invalid' }
  }
  if (parsed.username || parsed.password) return { kind: 'invalid' }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { kind: 'invalid' }
  const loopback = isLoopbackHostname(parsed.hostname)
  if (!loopback && parsed.protocol !== 'https:') return { kind: 'invalid' }
  parsed.pathname = normalizeChatPath(parsed.pathname)
  parsed.search = ''
  parsed.hash = ''
  return { kind: loopback ? 'loopback' : 'cloud', url: parsed.toString() }
}

/** Credentials belong to one normalized destination, including its port and API path. */
export const sameLlmEndpoint = (a: string, b: string): boolean => {
  const left = resolveLlmEndpoint(a)
  const right = resolveLlmEndpoint(b)
  return 'url' in left && 'url' in right && left.url === right.url
}

export const classifyLlmEndpoint = (raw: string): LlmEndpointKind => resolveLlmEndpoint(raw).kind

/** Loopback endpoints may run without a key; remote endpoints require both `https:` and a key. */
export const isLlmConfigured = (config: LlmProviderConfig): boolean => {
  const endpoint = resolveLlmEndpoint(config.base_url)
  if (endpoint.kind === 'unset' || endpoint.kind === 'invalid') return false
  if (!config.model.trim()) return false
  return endpoint.kind === 'loopback' || config.api_key.trim().length > 0
}

/** Reveals the last 4 characters only for keys long enough that doing so is safe. */
export const maskApiKey = (apiKey: string): string | null => {
  const trimmed = apiKey.trim()
  if (!trimmed) return null
  if (trimmed.length < 8) return '••••'
  return `••••${trimmed.slice(-4)}`
}

export const redactSecret = (text: string, secret: string): string => {
  const needle = secret.trim()
  if (!needle) return text
  return text.split(needle).join('[redacted]')
}

export const toLlmConfigView = (config: LlmProviderConfig): LlmConfigView => ({
  base_url: config.base_url,
  model: config.model,
  has_api_key: config.api_key.trim().length > 0,
  api_key_hint: maskApiKey(config.api_key),
  endpoint_kind: classifyLlmEndpoint(config.base_url),
  configured: isLlmConfigured(config),
})
