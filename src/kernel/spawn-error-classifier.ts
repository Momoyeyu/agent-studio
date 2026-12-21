import { CLI_NOT_INSTALLED_CODE } from '../shared/cli-installation.ts'
import { stripAnsi } from './ansi.ts'
import { readRpcErrorFields } from './rpc-error.ts'

export interface SpawnErrorClassification {
  kind: 'local_service' | 'model_or_config' | 'transient' | 'unknown'
  retryable: boolean
  message: string
  recoveryHint?: string
}

export interface DisconnectMonitor {
  noteOutput: (text: string) => void
  shouldRecoverOnIdle: () => boolean
  markRecovering: () => void
}

export interface DisconnectRecoveryState {
  lastRecoveringAt: number | null
}

const LOCAL_SERVICE_HINT =
  'Check that the local daemon or proxy service is running and listening, then restart the node.'
const MODEL_OR_CONFIG_HINT =
  'Check the configured model ID, CLI flags, and provider credentials in preset or node settings.'
const TRANSIENT_HINT =
  'Transient network or upstream interruption; retrying with the existing session is safe.'

const LOOPBACK_HOST_RE = /(?:\blocalhost\b|\b127(?:\.\d{1,3}){3}\b|\[?::1\]?|\b0:0:0:0:0:0:0:1\b)/i
const LOCAL_SOCKET_RE = /\.sock\b|\b(?:unix|local) socket\b|\/(?:var\/)?run\/|\\\\\.\\pipe\\/i
const REFUSED_RE = /\bECONNREFUSED\b|\bconnection refused\b/i
const SOCKET_ERRNO_RE = /\b(?:ENOENT|EACCES|EPERM|ENOTSOCK)\b|\bno such file or directory\b/i

const DAEMON_OR_LEASE_PATTERNS = [
  /\bdaemon\b[^\n]*(?:unavailable|not running|failed|refused|stopped|unreachable|dead|not responding|exited)/i,
  /(?:cannot|can't|unable to|failed to)\s+(?:connect(?:ing)? to|reach|acquire|obtain|start|talk to)\b[^\n]*(?:daemon|socket|lease|local service|sidecar|local proxy)/i,
  /\blease\b[^\n]*(?:failed|unavailable|denied|expired|lost|timed? ?out)/i,
  /\blocal\s+(?:service|socket|proxy|server)\b[^\n]*(?:unavailable|unreachable|not running|failed|refused|down)/i,
  /error during connect[^\n]*daemon/i,
]

const MODEL_OR_CONFIG_PATTERNS = [
  /\bmodel_not_found\b/i,
  /\b404\b[^\n]*\bmodel\b[^\n]*(?:not found|does not exist)/i,
  /\b(?:unknown|invalid|unsupported|unrecognized)\s+model\b/i,
  /\bmodel\b[^\n]*(?:not supported|does not exist|is invalid|not available)/i,
  /\binvalid_request_error\b/i,
  /\b(?:unsupported|unknown|invalid|unrecognized)\s+(?:parameter|param|argument|option|flag)s?\b/i,
  /\bunrecognized arguments?\b/i,
  /\bunknown option\b/i,
  /\binvalid_api_key\b|\bincorrect api key\b|\bmissing api key\b/i,
  /\b401\b[^\n]*unauthorized/i,
]

const TRANSIENT_PATTERNS = [
  /\b(?:429|500|502|503|504)\b/,
  /\boverloaded_error\b|\brate_limit(?:_exceeded)?\b/i,
  /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNRESET|ECONNREFUSED|ECONNABORTED)\b/i,
  /\bfetch failed\b/i,
  /\btemporarily unavailable\b|\bservice unavailable\b|\bbad gateway\b|\bgateway timeout\b/i,
  /\b(?:network |connection |request )?timed? ?out\b/i,
]

const MID_RESPONSE_DISCONNECT_PATTERNS = [
  /\bconnection lost mid[- ]response\b/i,
  /\bstream (?:disconnected|interrupted|closed unexpectedly|terminated unexpectedly)\b/i,
  /\bconnection (?:reset by peer|closed unexpectedly|was reset)\b/i,
  /\b(?:read|write)\s+ECONNRESET\b/i,
  /\bsocket hang up\b/i,
  /\bother side closed\b/i,
  /\bserver disconnected without sending a response\b/i,
  /\bnetwork (?:connection )?(?:lost|disconnected|interrupted)\b/i,
]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const readStatus = (value: Record<string, unknown>): number | undefined => {
  if (typeof value.status === 'number') return value.status
  if (typeof value.statusCode === 'number') return value.statusCode
  return undefined
}

const readErrorMessage = (err: unknown): string => {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  if (isRecord(err) && typeof err.message === 'string') return err.message
  if (err === undefined || err === null) return 'Unknown spawn error'
  return String(err)
}

const extractErrorDetails = (
  err: unknown
): { message: string; searchText: string; status?: number } => {
  const message = stripAnsi(readErrorMessage(err)).trim() || 'Unknown spawn error'
  const parts = [message]
  let current: unknown = err
  let status: number | undefined
  for (let depth = 0; depth < 4 && isRecord(current); depth++) {
    if (typeof current.code === 'string') parts.push(current.code)
    status ??= readStatus(current)
    current = current.cause
    if (isRecord(current) && typeof current.message === 'string') parts.push(current.message)
    else if (typeof current === 'string') parts.push(current)
  }
  const searchText = stripAnsi(parts.join(' ')).replace(/\s+/g, ' ')
  return { message, searchText, status }
}

const isLocalServiceFailure = (text: string): boolean => {
  if (REFUSED_RE.test(text)) {
    if (LOOPBACK_HOST_RE.test(text) || LOCAL_SOCKET_RE.test(text)) return true
    if (!/ECONNREFUSED\s+\S+/i.test(text)) return true
  }
  if (LOCAL_SOCKET_RE.test(text) && SOCKET_ERRNO_RE.test(text)) return true
  return DAEMON_OR_LEASE_PATTERNS.some((pattern) => pattern.test(text))
}

const isModelOrConfigFailure = (text: string, status?: number): boolean => {
  if (status === 400 || status === 401 || status === 403 || status === 422) return true
  return MODEL_OR_CONFIG_PATTERNS.some((pattern) => pattern.test(text))
}

const isTransientFailure = (text: string, status?: number): boolean => {
  if (status !== undefined && [429, 500, 502, 503, 504].includes(status)) return true
  if (isMidResponseDisconnect(text)) return true
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(text))
}

export const classifySpawnError = (err: unknown): SpawnErrorClassification => {
  const { message, searchText, status } = extractErrorDetails(err)
  if (readRpcErrorFields(err).code === CLI_NOT_INSTALLED_CODE) {
    return { kind: 'unknown', retryable: false, message }
  }
  if (isLocalServiceFailure(searchText)) {
    return { kind: 'local_service', retryable: false, message, recoveryHint: LOCAL_SERVICE_HINT }
  }
  if (isModelOrConfigFailure(searchText, status)) {
    return {
      kind: 'model_or_config',
      retryable: false,
      message,
      recoveryHint: MODEL_OR_CONFIG_HINT,
    }
  }
  if (isTransientFailure(searchText, status)) {
    return { kind: 'transient', retryable: true, message, recoveryHint: TRANSIENT_HINT }
  }
  return { kind: 'unknown', retryable: false, message }
}

export const isMidResponseDisconnect = (text: string): boolean => {
  const normalized = stripAnsi(text).replace(/\s+/g, ' ')
  return MID_RESPONSE_DISCONNECT_PATTERNS.some((pattern) => pattern.test(normalized))
}

const DEFAULT_DISCONNECT_WINDOW_MS = 30_000
const DEFAULT_DISCONNECT_COOLDOWN_MS = 60_000
const DISCONNECT_TAIL_CHARS = 512

export const createDisconnectMonitor = (
  options: {
    cooldownMs?: number
    windowMs?: number
    now?: () => number
    recoveryState?: DisconnectRecoveryState
  } = {}
): DisconnectMonitor => {
  const windowMs = options.windowMs ?? DEFAULT_DISCONNECT_WINDOW_MS
  const cooldownMs = options.cooldownMs ?? DEFAULT_DISCONNECT_COOLDOWN_MS
  const now = options.now ?? Date.now
  const recoveryState = options.recoveryState ?? { lastRecoveringAt: null }
  let tail = ''
  let lastDisconnectAt: number | null = null

  return {
    noteOutput(text) {
      tail = (tail + text).slice(-DISCONNECT_TAIL_CHARS)
      if (!isMidResponseDisconnect(tail)) return
      lastDisconnectAt = now()
      tail = ''
    },
    shouldRecoverOnIdle() {
      if (lastDisconnectAt === null) return false
      const current = now()
      if (current - lastDisconnectAt > windowMs) {
        lastDisconnectAt = null
        return false
      }
      const lastRecoveringAt = recoveryState.lastRecoveringAt
      if (lastRecoveringAt !== null && current - lastRecoveringAt <= cooldownMs) return false
      return true
    },
    markRecovering() {
      lastDisconnectAt = null
      recoveryState.lastRecoveringAt = now()
    },
  }
}
