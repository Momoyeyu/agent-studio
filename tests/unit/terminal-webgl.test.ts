import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalRefs } from '../../src/renderer/src/components/terminal-stream.ts'
import type {
  WebglSessionRefs,
  WebglSessionTarget,
} from '../../src/renderer/src/components/terminal-webgl.ts'

const ELECTRON_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) agent-studio/0.8.0 Chrome/142.0.0.0 Electron/43.7.7 Safari/537.36'
const WKWEBVIEW_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'
const WEBVIEW2_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0'
const T0 = 1_800_000_000_000

interface FakeCanvas {
  removed: boolean
  loseContext: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  getContext: ReturnType<typeof vi.fn>
}

const createCanvas = (): FakeCanvas => {
  const loseContext = vi.fn()
  const canvas: FakeCanvas = {
    removed: false,
    loseContext,
    getContext: vi.fn(() => ({
      getExtension: (name: string) => (name === 'WEBGL_lose_context' ? { loseContext } : null),
    })),
    remove: vi.fn(() => {
      canvas.removed = true
    }),
  }
  return canvas
}

interface TestSession extends WebglSessionTarget {
  nodeId: string
  canvases: FakeCanvas[]
}

const createSession = (
  nodeId: string,
  options: { loadAddonError?: () => Error; orphanOnLoad?: boolean } = {}
): TestSession => {
  const canvases: FakeCanvas[] = []
  const host = {
    isConnected: true,
    querySelectorAll: vi.fn((selector: string) =>
      selector === '.xterm-screen > canvas' ? canvases.filter((canvas) => !canvas.removed) : []
    ),
  } as unknown as HTMLDivElement
  const term = {
    loadAddon: vi.fn(() => {
      if (options.orphanOnLoad) canvases.push(createCanvas())
      if (options.loadAddonError) throw options.loadAddonError()
    }),
  } as unknown as WebglSessionTarget['term']
  return { nodeId, term, host, webgl: null, webglRetries: 0, canvases }
}

interface FakeAddonInstance {
  dispose: ReturnType<typeof vi.fn>
  lossSubDispose: ReturnType<typeof vi.fn>
  triggerContextLoss: () => void
}

const createAddonModule = (
  options: { constructError?: () => Error; disposeError?: boolean } = {}
) => {
  const instances: FakeAddonInstance[] = []
  class FakeWebglAddon implements FakeAddonInstance {
    dispose = vi.fn(() => {
      if (options.disposeError) throw new Error('dispose failed')
    })
    lossSubDispose = vi.fn()
    triggerContextLoss: () => void = () => undefined
    constructor(_options?: { customGlyphs?: boolean }) {
      const error = options.constructError?.()
      if (error) throw error
      instances.push(this)
    }
    onContextLoss(listener: () => void) {
      this.triggerContextLoss = listener
      return { dispose: this.lossSubDispose }
    }
  }
  return { module: { WebglAddon: FakeWebglAddon }, instances }
}

const createRefs = (sessions: TestSession[]): WebglSessionRefs<TestSession> => ({
  activeIdRef: { current: sessions[0]?.nodeId ?? null },
  activeWebglSessionRef: { current: null },
  sessionsRef: { current: new Map(sessions.map((session) => [session.nodeId, session])) },
})

const loadTerminalWebgl = async (factory: () => Record<string, unknown>) => {
  vi.resetModules()
  vi.doMock('@xterm/addon-webgl', factory)
  return await import('../../src/renderer/src/components/terminal-webgl.ts')
}

const stubAnimationFrames = () => {
  const queue: Array<() => void> = []
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
    queue.push(callback)
    return queue.length
  })
  return {
    queue,
    flush: async () => {
      while (queue.length > 0) {
        queue.shift()?.()
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    },
  }
}

describe('terminal-webgl cleanup, fallback, and WKWebView circuit breaker', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.doUnmock('@xterm/addon-webgl')
    vi.resetModules()
  })

  it('attaches WebGL on Electron, keeps a single live context, and notifies renderer changes', async () => {
    vi.stubGlobal('navigator', { userAgent: ELECTRON_UA })
    const addon = createAddonModule()
    const { attachWebgl } = await loadTerminalWebgl(() => addon.module)
    const a = createSession('node-a')
    const b = createSession('node-b')
    const refs = createRefs([a, b])
    const onChangedA = vi.fn()
    const onChangedB = vi.fn()

    await attachWebgl(a, 'node-a', refs, onChangedA)
    expect(a.webgl?.addon).toBe(addon.instances[0])
    expect(refs.activeWebglSessionRef.current).toBe(a)
    expect(onChangedA).toHaveBeenCalledTimes(1)

    refs.activeIdRef.current = 'node-b'
    await attachWebgl(b, 'node-b', refs, onChangedB)
    expect(a.webgl).toBeNull()
    expect(addon.instances[0]?.lossSubDispose).toHaveBeenCalledTimes(1)
    expect(addon.instances[0]?.dispose).toHaveBeenCalledTimes(1)
    expect(refs.activeWebglSessionRef.current).toBe(b)
    expect(onChangedB).toHaveBeenCalledTimes(1)
    expect(onChangedA).toHaveBeenCalledTimes(1)
  })

  it('disposes partial addon state and orphan canvases when loadAddon throws on Electron', async () => {
    vi.stubGlobal('navigator', { userAgent: ELECTRON_UA })
    const addon = createAddonModule({ disposeError: true })
    const { attachWebgl } = await loadTerminalWebgl(() => addon.module)
    const session = createSession('node-a', {
      orphanOnLoad: true,
      loadAddonError: () => new Error('shader link failed'),
    })
    const refs = createRefs([session])
    const onChanged = vi.fn()

    await attachWebgl(session, 'node-a', refs, onChanged)
    expect(addon.instances[0]?.lossSubDispose).toHaveBeenCalledTimes(1)
    expect(addon.instances[0]?.dispose).toHaveBeenCalledTimes(1)
    expect(session.canvases[0]?.loseContext).toHaveBeenCalledTimes(1)
    expect(session.canvases[0]?.remove).toHaveBeenCalledTimes(1)
    expect(session.webgl).toBeNull()
    expect(refs.activeWebglSessionRef.current).toBeNull()
    expect(onChanged).toHaveBeenCalledTimes(1)

    // Electron keeps retrying on later attaches (no circuit breaker).
    await attachWebgl(session, 'node-a', refs, onChanged)
    expect(addon.instances).toHaveLength(2)
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  it('removes orphan canvases when the WebglAddon constructor throws', async () => {
    vi.stubGlobal('navigator', { userAgent: ELECTRON_UA })
    const addon = createAddonModule({ constructError: () => new Error('WebGL2 not supported') })
    const { attachWebgl } = await loadTerminalWebgl(() => addon.module)
    const session = createSession('node-a')
    session.canvases.push(createCanvas())
    const onChanged = vi.fn()

    await attachWebgl(session, 'node-a', createRefs([session]), onChanged)
    expect(session.canvases[0]?.loseContext).toHaveBeenCalledTimes(1)
    expect(session.canvases[0]?.remove).toHaveBeenCalledTimes(1)
    expect(session.webgl).toBeNull()
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('keeps Electron webglRetries < 2 context-loss retries and re-syncs on final DOM fallback', async () => {
    vi.stubGlobal('navigator', { userAgent: ELECTRON_UA })
    const frames = stubAnimationFrames()
    const addon = createAddonModule()
    const { attachWebgl } = await loadTerminalWebgl(() => addon.module)
    const session = createSession('node-a')
    const refs = createRefs([session])
    const onChanged = vi.fn()

    await attachWebgl(session, 'node-a', refs, onChanged)
    expect(onChanged).toHaveBeenCalledTimes(1)

    addon.instances[0]?.triggerContextLoss()
    expect(session.webgl).toBeNull()
    expect(session.webglRetries).toBe(1)
    expect(onChanged).toHaveBeenCalledTimes(1)
    await frames.flush()
    expect(addon.instances).toHaveLength(2)
    expect(onChanged).toHaveBeenCalledTimes(2)

    addon.instances[1]?.triggerContextLoss()
    expect(session.webglRetries).toBe(2)
    await frames.flush()
    expect(addon.instances).toHaveLength(3)
    expect(onChanged).toHaveBeenCalledTimes(3)

    addon.instances[2]?.triggerContextLoss()
    expect(frames.queue).toHaveLength(0)
    expect(session.webgl).toBeNull()
    expect(onChanged).toHaveBeenCalledTimes(4)

    // No circuit breaker on Electron: a fresh attach still attempts WebGL.
    await attachWebgl(session, 'node-a', refs, onChanged)
    expect(addon.instances).toHaveLength(4)
  })

  it('skips WebGL on Electron when terminalRenderer=dom override is set', async () => {
    vi.stubGlobal('navigator', { userAgent: ELECTRON_UA })
    vi.stubGlobal('window', { location: { search: '?terminalRenderer=dom' } })
    const addon = createAddonModule()
    const { attachWebgl } = await loadTerminalWebgl(() => addon.module)
    const session = createSession('node-a')
    const onChanged = vi.fn()

    await attachWebgl(session, 'node-a', createRefs([session]), onChanged)
    expect(addon.instances).toHaveLength(0)
    expect(session.webgl).toBeNull()
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('breaks the WKWebView session immediately after an activate failure', async () => {
    vi.stubGlobal('navigator', { userAgent: WKWEBVIEW_UA })
    const addon = createAddonModule()
    const { attachWebgl } = await loadTerminalWebgl(() => addon.module)
    const session = createSession('node-a', {
      orphanOnLoad: true,
      loadAddonError: () => new Error('WebGL2 not supported'),
    })
    const refs = createRefs([session])
    const onChanged = vi.fn()

    await attachWebgl(session, 'node-a', refs, onChanged)
    expect(session.canvases[0]?.remove).toHaveBeenCalledTimes(1)
    expect(onChanged).toHaveBeenCalledTimes(1)

    await attachWebgl(session, 'node-a', refs, onChanged)
    expect(addon.instances).toHaveLength(1)
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('breaks the WKWebView session immediately when the WebGL chunk fails to import', async () => {
    vi.stubGlobal('navigator', { userAgent: WKWEBVIEW_UA })
    let imports = 0
    const { attachWebgl } = await loadTerminalWebgl(() => {
      imports += 1
      throw new Error('chunk load failed')
    })
    const session = createSession('node-a')
    const refs = createRefs([session])
    const onChanged = vi.fn()

    await attachWebgl(session, 'node-a', refs, onChanged)
    await attachWebgl(session, 'node-a', refs, onChanged)
    expect(imports).toBe(1)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('opens the WKWebView circuit on the 2nd context loss within 60s and recovers after cooldown', async () => {
    vi.stubGlobal('navigator', { userAgent: WKWEBVIEW_UA })
    let now = T0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const frames = stubAnimationFrames()
    const addon = createAddonModule()
    const { attachWebgl } = await loadTerminalWebgl(() => addon.module)
    const session = createSession('node-a')
    const refs = createRefs([session])
    const onChanged = vi.fn()

    await attachWebgl(session, 'node-a', refs, onChanged)
    expect(onChanged).toHaveBeenCalledTimes(1)

    addon.instances[0]?.triggerContextLoss()
    expect(session.webglRetries).toBe(1)
    await frames.flush()
    expect(addon.instances).toHaveLength(2)
    expect(onChanged).toHaveBeenCalledTimes(2)

    now = T0 + 30_000
    addon.instances[1]?.triggerContextLoss()
    expect(frames.queue).toHaveLength(0)
    expect(session.webgl).toBeNull()
    expect(onChanged).toHaveBeenCalledTimes(3)

    now = T0 + 60_000
    await attachWebgl(session, 'node-a', refs, onChanged)
    expect(addon.instances).toHaveLength(2)
    expect(onChanged).toHaveBeenCalledTimes(3)

    now = T0 + 330_000
    await attachWebgl(session, 'node-a', refs, onChanged)
    expect(addon.instances).toHaveLength(3)
    expect(onChanged).toHaveBeenCalledTimes(4)
  })

  it('gates the circuit breaker on Tauri runtime even when the UA is WebView2 (not WKWebView)', async () => {
    vi.stubGlobal('navigator', { userAgent: WEBVIEW2_UA })
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
    const addon = createAddonModule()
    const { attachWebgl } = await loadTerminalWebgl(() => addon.module)
    const session = createSession('node-a', { loadAddonError: () => new Error('no gpu') })
    const refs = createRefs([session])

    await attachWebgl(session, 'node-a', refs, () => undefined)
    await attachWebgl(session, 'node-a', refs, () => undefined)
    expect(addon.instances).toHaveLength(1)
  })
})

describe('attachActiveTerminal onRendererChanged resize re-sync', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.doUnmock('../../src/renderer/src/api.ts')
    vi.doUnmock('../../src/renderer/src/components/terminal-session.ts')
    vi.doUnmock('../../src/renderer/src/components/terminal-hydration.ts')
    vi.doUnmock('../../src/renderer/src/components/terminal-input.ts')
    vi.doUnmock('../../src/renderer/src/components/terminal-webgl.ts')
    vi.resetModules()
  })

  it('forces a re-fit and PTY resize report when the renderer changes to DOM cell widths', async () => {
    vi.resetModules()
    const nodeId = 'node-renderer-resize'
    const frames = new Map<number, () => void>()
    let nextFrame = 1
    const flushFrames = () => {
      let guard = 0
      while (frames.size > 0 && guard < 20) {
        const batch = [...frames.values()]
        frames.clear()
        for (const cb of batch) cb()
        guard += 1
      }
    }
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      const id = nextFrame++
      frames.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    vi.stubGlobal('document', { body: { style: { cursor: '' } } })

    let cols = 120
    const captured: {
      onRendererChanged: (() => void) | null
      finishHydration: (() => void) | null
    } = { onRendererChanged: null, finishHydration: null }
    const terminalResize = vi.fn(async () => undefined)
    vi.doMock('../../src/renderer/src/api.ts', () => ({ api: { terminalResize } }))
    vi.doMock('../../src/renderer/src/components/terminal-session.ts', () => ({
      createTerminalSession: () => {
        const term = {
          cols: 120,
          rows: 32,
          open: vi.fn(),
          resize(nextCols: number, nextRows: number) {
            term.cols = nextCols
            term.rows = nextRows
          },
          scrollToBottom: vi.fn(),
          scrollToLine: vi.fn(),
          onScroll: () => ({ dispose: () => undefined }),
          onWriteParsed: () => ({ dispose: () => undefined }),
          buffer: { active: { viewportY: 0, baseY: 0 } },
        }
        return {
          nodeId,
          term,
          fit: {
            proposeDimensions: () => ({ cols, rows: 32 }),
            fit: () => term.resize(cols, 32),
          },
          host: { isConnected: true },
          webgl: null,
          webglRetries: 0,
          hydrated: false,
          hydrating: false,
          stale: false,
          lastAccess: 0,
          lastSentCols: 0,
          lastSentRows: 0,
          lastSettledReported: true,
          wasAtBottom: true,
          savedViewportY: 0,
          shouldDeferReset: null,
        }
      },
      evictLruSessions: () => undefined,
      resetForRehydrate: () => undefined,
      syncSessionBoot: () => false,
    }))
    vi.doMock('../../src/renderer/src/components/terminal-hydration.ts', () => ({
      hydrateTerminalSession: (opts: {
        session: { hydrated: boolean }
        onHydrated: () => void
      }) => {
        captured.finishHydration = () => {
          opts.session.hydrated = true
          opts.onHydrated()
        }
      },
    }))
    vi.doMock('../../src/renderer/src/components/terminal-input.ts', () => ({
      attachTerminalInput: () => undefined,
      focusTerminal: () => undefined,
      observeTerminalComposition: () => () => undefined,
      sendTerminalInput: () => undefined,
    }))
    vi.doMock('../../src/renderer/src/components/terminal-webgl.ts', () => ({
      attachWebgl: async (_session: unknown, _id: string, _refs: unknown, callback: () => void) => {
        captured.onRendererChanged = callback
      },
      detachWebgl: () => undefined,
    }))

    const { attachActiveTerminal } = await import(
      '../../src/renderer/src/components/terminal-view-attach.ts'
    )
    const refs: TerminalRefs = {
      sessionsRef: { current: new Map() },
      activeIdRef: { current: nodeId },
      activeWebglSessionRef: { current: null },
      syncActiveSizeRef: { current: null },
      sendInputRef: { current: null },
      recoveryStatusRef: { current: null },
      kernelBootIdRef: { current: null },
      hydrateActiveRef: { current: null },
      lruClockRef: { current: 0 },
    }
    const container = {
      clientWidth: 1200,
      clientHeight: 800,
      offsetParent: {},
      replaceChildren: vi.fn(),
    } as unknown as HTMLElement

    const detach = attachActiveTerminal({
      nodeId,
      node: null,
      container,
      refs,
      isVisible: () => true,
      getTarget: () => null,
      getPresets: () => undefined,
      getProjectRootDir: () => null,
    })
    captured.finishHydration?.()
    flushFrames()
    expect(captured.onRendererChanged).toBeTypeOf('function')
    terminalResize.mockClear()

    // WebGL -> DOM fallback widens cell metrics slightly (120 -> 118 cols).
    cols = 118
    captured.onRendererChanged?.()
    flushFrames()
    expect(terminalResize).toHaveBeenLastCalledWith(nodeId, 118, 32, true)

    // Even with unchanged cols, invalidate() + schedule(true) re-reports once.
    terminalResize.mockClear()
    captured.onRendererChanged?.()
    flushFrames()
    expect(terminalResize).toHaveBeenCalledTimes(1)
    expect(terminalResize).toHaveBeenLastCalledWith(nodeId, 118, 32, true)
    detach()
  })
})
