export type RendererRuntime = 'electron' | 'tauri'
export type RendererMode = 'webgl' | 'dom'
export type RendererOverride = 'auto' | 'webgl' | 'dom'
export type WebglFailureReason = 'import' | 'activate' | 'context-loss'

export const TERMINAL_RENDERER_OVERRIDE_KEY = 'terminalRenderer'

export interface ResolveRendererModeInput {
  runtime: RendererRuntime
  platform?: string
  override?: RendererOverride
  wkWebView?: boolean
  circuitOpen?: boolean
}

export interface RendererCircuitBreakerOptions {
  windowMs?: number
  threshold?: number
  cooldownMs?: number
}

export interface RecordFailureOptions {
  immediate?: boolean
}

export interface RendererCircuitBreaker {
  recordFailure: (now?: number, options?: RecordFailureOptions) => boolean
  canAttempt: (now?: number) => boolean
  reset: () => void
}

export interface RendererOverrideSources {
  search?: string
  storage?: Pick<Storage, 'getItem'> | null
}

// Single-point switch if WKWebView QA blocks WebGL by default (t2-webview-notes §2.3).
const WKWEBVIEW_AUTO_MODE: RendererMode = 'webgl'

export const resolveRendererMode = ({
  runtime,
  override = 'auto',
  wkWebView = false,
  circuitOpen = false,
}: ResolveRendererModeInput): RendererMode => {
  if (override === 'dom') return 'dom'
  if (override === 'webgl') return 'webgl'
  if (runtime !== 'tauri') return 'webgl'
  if (circuitOpen) return 'dom'
  return wkWebView ? WKWEBVIEW_AUTO_MODE : 'webgl'
}

export const createRendererCircuitBreaker = ({
  windowMs = 60_000,
  threshold = 2,
  cooldownMs = 300_000,
}: RendererCircuitBreakerOptions = {}): RendererCircuitBreaker => {
  const maxTracked = Math.max(0, threshold - 1)
  let failures: number[] = []
  let openUntil: number | null = null
  let sessionBroken = false

  const canAttempt = (now: number = Date.now()): boolean => {
    if (sessionBroken) return false
    if (openUntil === null) return true
    if (now < openUntil) return false
    openUntil = null
    return true
  }

  const recordFailure = (now: number = Date.now(), options: RecordFailureOptions = {}): boolean => {
    if (options.immediate) {
      sessionBroken = true
      return true
    }
    if (!canAttempt(now)) return true
    const recent = failures.filter((at) => now - at < windowMs)
    failures = maxTracked > 0 ? recent.slice(-maxTracked) : []
    failures.push(now)
    if (failures.length < threshold) return false
    failures = []
    openUntil = now + cooldownMs
    return true
  }

  const reset = () => {
    failures = []
    openUntil = null
    sessionBroken = false
  }

  return { recordFailure, canAttempt, reset }
}

const webglCircuitBreaker = createRendererCircuitBreaker()

export const canAttemptWebgl = (now?: number): boolean => webglCircuitBreaker.canAttempt(now)

export const recordWebglFailure = (reason: WebglFailureReason, now?: number): boolean =>
  webglCircuitBreaker.recordFailure(now, { immediate: reason !== 'context-loss' })

export const resetWebglCircuitBreaker = (): void => webglCircuitBreaker.reset()

export const isTauriWebViewRuntime = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

const parseRendererOverride = (value: string | null | undefined): RendererOverride | null =>
  value === 'dom' || value === 'webgl' || value === 'auto' ? value : null

const readDefaultSearch = (): string =>
  typeof window === 'undefined' ? '' : (window.location?.search ?? '')

const readDefaultStorage = (): Pick<Storage, 'getItem'> | null => {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

const readSearchOverride = (search: string): RendererOverride | null => {
  if (!search) return null
  try {
    return parseRendererOverride(new URLSearchParams(search).get(TERMINAL_RENDERER_OVERRIDE_KEY))
  } catch {
    return null
  }
}

const readStorageOverride = (storage: Pick<Storage, 'getItem'> | null): RendererOverride | null => {
  if (!storage) return null
  try {
    return parseRendererOverride(storage.getItem(TERMINAL_RENDERER_OVERRIDE_KEY))
  } catch {
    return null
  }
}

/** QA override: `?terminalRenderer=dom|webgl|auto` wins over `localStorage['terminalRenderer']`. */
export const readTerminalRendererOverride = (
  sources: RendererOverrideSources = {}
): RendererOverride => {
  const fromSearch = readSearchOverride(sources.search ?? readDefaultSearch())
  if (fromSearch) return fromSearch
  const storage = sources.storage === undefined ? readDefaultStorage() : sources.storage
  return readStorageOverride(storage) ?? 'auto'
}
