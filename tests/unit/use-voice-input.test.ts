import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VoiceInputPhase } from '../../src/renderer/src/components/chat/voice-input-controller.ts'

const harness = vi.hoisted(() => {
  const state = {
    phase: 'idle' as VoiceInputPhase,
    lastDeps: null as Record<string, unknown> | null,
    polishActive: true,
  }
  const api = {
    polishVoiceTranscript: vi.fn(async () => ({
      request_id: 'r1',
      text: 'polished',
      polished: true,
      reason: null,
      elapsed_ms: 1,
    })),
    cancelVoicePolish: vi.fn(async () => ({ cancelled: true })),
  }
  const ensureLlmSettingsLoaded = vi.fn(async () => undefined)
  const controller = {
    mount: vi.fn(),
    dispose: vi.fn(),
    toggle: vi.fn(),
    cancel: vi.fn(),
    discard: vi.fn(),
    skipPolish: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    getSnapshot: () => ({ phase: state.phase, elapsedMs: 0, level: 0, partialText: '' }),
  }
  return { state, api, ensureLlmSettingsLoaded, controller }
})

vi.mock('react', () => ({
  useRef: <T>(initial: T) => ({ current: initial }),
  useMemo: <T>(factory: () => T) => factory(),
  useEffect: (effect: () => undefined | (() => void)) => {
    effect()
  },
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}))

vi.mock('@/ui', () => ({
  useToast: () => ({ info: vi.fn(), error: vi.fn() }),
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))

vi.mock('../../src/renderer/src/llm-settings-store.ts', () => ({
  ensureLlmSettingsLoaded: harness.ensureLlmSettingsLoaded,
  getLlmSettingsSnapshot: () => ({ voice: { polish_active: harness.state.polishActive } }),
}))

vi.mock('../../src/renderer/src/components/chat/voice-input-controller.ts', async (original) => {
  const actual =
    await original<
      typeof import('../../src/renderer/src/components/chat/voice-input-controller.ts')
    >()
  return {
    ...actual,
    createVoiceInputController: (deps: Record<string, unknown>) => {
      harness.state.lastDeps = deps
      return harness.controller
    },
  }
})

// Non-literal specifier: `tsconfig.node.json` has no `@/ui` alias, so TS must not resolve it.
const useVoiceInputSpecifier = '../../src/renderer/src/components/chat/use-voice-input.ts'
const {
  discardVoiceSession,
  isVoiceSessionActive,
  registerVoiceSession,
  toggleVoiceSession,
  useVoiceInput,
} = (await import(useVoiceInputSpecifier)) as {
  useVoiceInput: (options: {
    nodeId: string
    disabled: boolean
    composerRef: { current: null }
  }) => unknown
  registerVoiceSession: (
    nodeId: string,
    registration: { getPhase: () => VoiceInputPhase; toggle: () => void; discard: () => void }
  ) => () => void
  isVoiceSessionActive: (nodeId: string) => boolean
  discardVoiceSession: (nodeId: string) => void
  toggleVoiceSession: (nodeId: string) => boolean
}

type KeyListener = (event: unknown) => void

const installWindow = () => {
  const listeners: Array<{ listener: KeyListener; capture: unknown }> = []
  const removeEventListener = vi.fn()
  vi.stubGlobal('window', {
    addEventListener: (_type: string, listener: KeyListener, capture: unknown) => {
      listeners.push({ listener, capture })
    },
    removeEventListener,
  })
  vi.stubGlobal('document', { querySelector: () => null })
  return { listeners, removeEventListener }
}

const escapeEvent = (overrides: Record<string, unknown> = {}) => ({
  key: 'Escape',
  keyCode: 27,
  isComposing: false,
  defaultPrevented: false,
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
  ...overrides,
})

const renderHook = (phase: VoiceInputPhase) => {
  harness.state.phase = phase
  return useVoiceInput({ nodeId: 'n-1', disabled: false, composerRef: { current: null } })
}

describe('useVoiceInput glue', () => {
  beforeEach(() => {
    harness.state.lastDeps = null
    harness.state.polishActive = true
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('wires polish deps to the LLM settings store and kernel bridge', async () => {
    installWindow()
    renderHook('idle')
    const polish = harness.state.lastDeps?.polish as {
      isPolishActive: () => Promise<boolean>
      polish: (
        input: { request_id: string; text: string },
        signal?: AbortSignal
      ) => Promise<unknown>
      cancelPolish: (requestId: string) => Promise<unknown>
    }
    expect(polish).toBeDefined()

    await expect(polish.isPolishActive()).resolves.toBe(true)
    expect(harness.ensureLlmSettingsLoaded).toHaveBeenCalledTimes(1)
    harness.state.polishActive = false
    await expect(polish.isPolishActive()).resolves.toBe(false)

    const controller = new AbortController()
    await polish.polish({ request_id: 'r1', text: 'raw' }, controller.signal)
    expect(harness.api.polishVoiceTranscript).toHaveBeenCalledWith(
      { request_id: 'r1', text: 'raw' },
      controller.signal
    )
    await polish.cancelPolish('r1')
    expect(harness.api.cancelVoicePolish).toHaveBeenCalledWith('r1')
  })

  it('arms a capture-phase Escape listener that skips polish without cancelling or bubbling', () => {
    const { listeners } = installWindow()
    renderHook('polishing')
    expect(listeners).toHaveLength(1)
    expect(listeners[0]?.capture).toBe(true)

    const event = escapeEvent()
    listeners[0]?.listener(event)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(event.stopPropagation).toHaveBeenCalledTimes(1)
    expect(harness.controller.skipPolish).toHaveBeenCalledTimes(1)
    expect(harness.controller.cancel).not.toHaveBeenCalled()
  })

  it('ignores modified Escape while polishing and still cancels an active recording', () => {
    const { listeners } = installWindow()
    renderHook('polishing')
    const modified = escapeEvent({ metaKey: true })
    listeners[0]?.listener(modified)
    expect(modified.preventDefault).not.toHaveBeenCalled()
    expect(harness.controller.skipPolish).not.toHaveBeenCalled()

    harness.state.phase = 'recording'
    const plain = escapeEvent()
    listeners[0]?.listener(plain)
    expect(plain.preventDefault).toHaveBeenCalledTimes(1)
    expect(harness.controller.cancel).toHaveBeenCalledTimes(1)
    expect(harness.controller.skipPolish).not.toHaveBeenCalled()
  })

  it('does not arm Escape while transcribing or idle', () => {
    const { listeners } = installWindow()
    renderHook('transcribing')
    renderHook('idle')
    expect(listeners).toHaveLength(0)
  })
})

describe('voice session registry', () => {
  beforeEach(() => {
    harness.state.lastDeps = null
    harness.state.phase = 'idle'
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reports an active session for every non-idle phase and routes discard to the controller', () => {
    installWindow()
    let phase: VoiceInputPhase = 'idle'
    const unregister = registerVoiceSession('n-phases', {
      getPhase: () => phase,
      toggle: harness.controller.toggle,
      discard: harness.controller.discard,
    })
    expect(isVoiceSessionActive('n-phases')).toBe(false)
    for (const next of ['starting', 'recording', 'transcribing', 'polishing'] as const) {
      phase = next
      expect(isVoiceSessionActive('n-phases')).toBe(true)
    }
    discardVoiceSession('n-phases')
    expect(harness.controller.discard).toHaveBeenCalledTimes(1)
    unregister()
    expect(isVoiceSessionActive('n-phases')).toBe(false)

    // Mounting the hook registers the live controller for its node; `idle` reads as inactive.
    renderHook('idle')
    expect(isVoiceSessionActive('n-1')).toBe(false)
    harness.state.phase = 'recording'
    expect(isVoiceSessionActive('n-1')).toBe(true)
    expect(isVoiceSessionActive('n-unknown')).toBe(false)
    expect(() => discardVoiceSession('n-unknown')).not.toThrow()
  })

  it('unregisters on cleanup without clobbering a newer registration for the same node', () => {
    const first = { getPhase: () => 'recording' as const, toggle: vi.fn(), discard: vi.fn() }
    const second = { getPhase: () => 'recording' as const, toggle: vi.fn(), discard: vi.fn() }
    const unregisterFirst = registerVoiceSession('n-reg', first)
    const unregisterSecond = registerVoiceSession('n-reg', second)

    unregisterFirst()
    expect(isVoiceSessionActive('n-reg')).toBe(true)
    discardVoiceSession('n-reg')
    expect(first.discard).not.toHaveBeenCalled()
    expect(second.discard).toHaveBeenCalledTimes(1)

    unregisterSecond()
    expect(isVoiceSessionActive('n-reg')).toBe(false)
  })

  it('routes toggleVoiceSession to the mounted controller and reports unmounted nodes', () => {
    installWindow()
    expect(toggleVoiceSession('n-unmounted')).toBe(false)

    const unregister = registerVoiceSession('n-toggle', {
      getPhase: () => 'idle',
      toggle: harness.controller.toggle,
      discard: harness.controller.discard,
    })
    expect(toggleVoiceSession('n-toggle')).toBe(true)
    expect(harness.controller.toggle).toHaveBeenCalledTimes(1)

    unregister()
    expect(toggleVoiceSession('n-toggle')).toBe(false)
    expect(harness.controller.toggle).toHaveBeenCalledTimes(1)
  })
})
