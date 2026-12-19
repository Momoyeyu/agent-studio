import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  canAttemptWebgl,
  createRendererCircuitBreaker,
  isTauriWebViewRuntime,
  readTerminalRendererOverride,
  recordWebglFailure,
  resetWebglCircuitBreaker,
  resolveRendererMode,
} from '../../src/renderer/src/components/terminal-renderer-policy.ts'

const T0 = 1_800_000_000_000

const createStorage = (entries: Record<string, string>) => ({
  getItem: (key: string) => entries[key] ?? null,
})

describe('resolveRendererMode', () => {
  it('keeps Electron on WebGL unless explicitly overridden to dom', () => {
    expect(resolveRendererMode({ runtime: 'electron', platform: 'darwin' })).toBe('webgl')
    expect(resolveRendererMode({ runtime: 'electron', platform: 'darwin', override: 'auto' })).toBe(
      'webgl'
    )
    expect(
      resolveRendererMode({
        runtime: 'electron',
        platform: 'darwin',
        override: 'auto',
        circuitOpen: true,
      })
    ).toBe('webgl')
    expect(resolveRendererMode({ runtime: 'electron', platform: 'win32', override: 'dom' })).toBe(
      'dom'
    )
  })

  it('defaults Tauri WKWebView auto mode to WebGL until the circuit opens', () => {
    const base = { runtime: 'tauri', platform: 'darwin', wkWebView: true } as const
    expect(resolveRendererMode({ ...base, override: 'auto' })).toBe('webgl')
    expect(resolveRendererMode({ ...base, override: 'auto', circuitOpen: true })).toBe('dom')
    expect(resolveRendererMode({ ...base, override: 'dom' })).toBe('dom')
    expect(resolveRendererMode({ ...base, override: 'webgl', circuitOpen: true })).toBe('webgl')
  })

  it('applies the circuit breaker to other Tauri webviews (e.g. Windows WebView2)', () => {
    const base = { runtime: 'tauri', platform: 'win32', wkWebView: false } as const
    expect(resolveRendererMode(base)).toBe('webgl')
    expect(resolveRendererMode({ ...base, circuitOpen: true })).toBe('dom')
  })
})

describe('createRendererCircuitBreaker', () => {
  it('trips on the 2nd failure inside the 60s window and recovers after the 300s cooldown', () => {
    const breaker = createRendererCircuitBreaker()
    expect(breaker.canAttempt(T0)).toBe(true)
    expect(breaker.recordFailure(T0)).toBe(false)
    expect(breaker.canAttempt(T0 + 30_000)).toBe(true)
    expect(breaker.recordFailure(T0 + 30_000)).toBe(true)
    expect(breaker.canAttempt(T0 + 30_001)).toBe(false)
    expect(breaker.canAttempt(T0 + 329_999)).toBe(false)
    // Extra failures while open neither extend the cooldown nor grow state.
    expect(breaker.recordFailure(T0 + 100_000)).toBe(true)
    expect(breaker.canAttempt(T0 + 330_000)).toBe(true)
    // After cooldown the window starts fresh.
    expect(breaker.recordFailure(T0 + 330_000)).toBe(false)
    expect(breaker.canAttempt(T0 + 330_001)).toBe(true)
  })

  it('drops failures that fall outside the sliding window', () => {
    const breaker = createRendererCircuitBreaker()
    expect(breaker.recordFailure(T0)).toBe(false)
    expect(breaker.recordFailure(T0 + 59_999)).toBe(true)
    breaker.reset()
    expect(breaker.recordFailure(T0)).toBe(false)
    expect(breaker.recordFailure(T0 + 60_000)).toBe(false)
    expect(breaker.canAttempt(T0 + 60_001)).toBe(true)
  })

  it('breaks for the whole session on immediate failures until reset', () => {
    const breaker = createRendererCircuitBreaker()
    expect(breaker.recordFailure(T0, { immediate: true })).toBe(true)
    expect(breaker.canAttempt(T0 + 10 * 300_000)).toBe(false)
    breaker.reset()
    expect(breaker.canAttempt(T0)).toBe(true)
  })

  it('handles threshold=1 and custom windows', () => {
    const breaker = createRendererCircuitBreaker({ windowMs: 1_000, threshold: 1, cooldownMs: 500 })
    expect(breaker.recordFailure(T0)).toBe(true)
    expect(breaker.canAttempt(T0 + 499)).toBe(false)
    expect(breaker.canAttempt(T0 + 500)).toBe(true)
  })
})

describe('module-level WebGL circuit breaker', () => {
  afterEach(() => {
    resetWebglCircuitBreaker()
  })

  it('treats import and activate failures as immediate session breaks', () => {
    expect(recordWebglFailure('import', T0)).toBe(true)
    expect(canAttemptWebgl(T0 + 3_600_000)).toBe(false)
    resetWebglCircuitBreaker()
    expect(canAttemptWebgl(T0)).toBe(true)
    expect(recordWebglFailure('activate', T0)).toBe(true)
    expect(canAttemptWebgl(T0 + 3_600_000)).toBe(false)
  })

  it('counts context losses in the sliding window', () => {
    expect(recordWebglFailure('context-loss', T0)).toBe(false)
    expect(canAttemptWebgl(T0 + 1_000)).toBe(true)
    expect(recordWebglFailure('context-loss', T0 + 2_000)).toBe(true)
    expect(canAttemptWebgl(T0 + 3_000)).toBe(false)
  })
})

describe('readTerminalRendererOverride', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('parses terminalRenderer=dom|webgl|auto from the URL query before localStorage', () => {
    const storage = createStorage({ terminalRenderer: 'dom' })
    expect(readTerminalRendererOverride({ search: '?terminalRenderer=webgl', storage })).toBe(
      'webgl'
    )
    expect(readTerminalRendererOverride({ search: '?terminalRenderer=auto', storage })).toBe('auto')
    expect(readTerminalRendererOverride({ search: '?other=1', storage })).toBe('dom')
    expect(readTerminalRendererOverride({ search: '?terminalRenderer=bogus', storage })).toBe('dom')
    expect(readTerminalRendererOverride({ search: '', storage: null })).toBe('auto')
  })

  it('reads window.location.search and window.localStorage by default and tolerates storage errors', () => {
    vi.stubGlobal('window', {
      location: { search: '?terminalRenderer=dom' },
      localStorage: createStorage({ terminalRenderer: 'webgl' }),
    })
    expect(readTerminalRendererOverride()).toBe('dom')

    vi.stubGlobal('window', {
      location: { search: '' },
      localStorage: {
        getItem() {
          throw new Error('blocked')
        },
      },
    })
    expect(readTerminalRendererOverride()).toBe('auto')
  })
})

describe('isTauriWebViewRuntime', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('detects Tauri via window.__TAURI_INTERNALS__ only', () => {
    expect(isTauriWebViewRuntime()).toBe(false)
    vi.stubGlobal('window', {})
    expect(isTauriWebViewRuntime()).toBe(false)
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
    expect(isTauriWebViewRuntime()).toBe(true)
  })
})
