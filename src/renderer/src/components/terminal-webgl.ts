import type { WebglAddon } from '@xterm/addon-webgl'
import type { Terminal } from '@xterm/xterm'
import { isWKWebView } from '../bridge/web-engine.ts'
import {
  canAttemptWebgl,
  isTauriWebViewRuntime,
  type RendererRuntime,
  readTerminalRendererOverride,
  recordWebglFailure,
  resolveRendererMode,
} from './terminal-renderer-policy.ts'

export interface WebglBinding {
  addon: WebglAddon
  lossSub: { dispose: () => void }
}

export interface WebglSessionTarget {
  term: Terminal
  host: HTMLDivElement
  webgl: WebglBinding | null
  webglRetries: number
}

export interface WebglSessionRefs<Session extends WebglSessionTarget> {
  activeIdRef: { current: string | null }
  activeWebglSessionRef: { current: Session | null }
  sessionsRef: { current: Map<string, Session> }
}

interface RendererEnvironment {
  runtime: RendererRuntime
  wkWebView: boolean
  gated: boolean
}

const MAX_WEBGL_RETRIES = 2

let webglModulePromise: Promise<typeof import('@xterm/addon-webgl')> | null = null

const loadWebglModule = () => {
  webglModulePromise ??= import('@xterm/addon-webgl').catch((error: unknown) => {
    webglModulePromise = null
    throw error
  })
  return webglModulePromise
}

const detectRendererEnvironment = (): RendererEnvironment => {
  const wkWebView = isWKWebView()
  const gated = wkWebView || isTauriWebViewRuntime()
  return { runtime: gated ? 'tauri' : 'electron', wkWebView, gated }
}

const shouldAttemptWebgl = (env: RendererEnvironment): boolean =>
  resolveRendererMode({
    runtime: env.runtime,
    override: readTerminalRendererOverride(),
    wkWebView: env.wkWebView,
    circuitOpen: env.gated && !canAttemptWebgl(),
  }) === 'webgl'

const disposeQuietly = (disposable: { dispose: () => void } | null) => {
  try {
    disposable?.dispose()
  } catch {
    // Ignore teardown errors for partially initialized WebGL resources.
  }
}

// WebglAddon.activate() appends `<canvas>` to `.xterm-screen` before shader compile/link, so a
// throw there leaves an orphan canvas over the DOM renderer holding an un-released WebGL2 context.
const removeOrphanWebglCanvases = (host: HTMLDivElement) => {
  for (const canvas of Array.from(host.querySelectorAll?.('.xterm-screen > canvas') ?? [])) {
    try {
      const gl = (canvas as HTMLCanvasElement).getContext?.('webgl2')
      gl?.getExtension('WEBGL_lose_context')?.loseContext()
    } catch {
      // Ignore contexts that are already lost or unavailable.
    }
    canvas.remove()
  }
}

export const detachWebgl = <Session extends WebglSessionTarget>(
  session: Session,
  activeWebglSessionRef: { current: Session | null }
) => {
  const binding = session.webgl
  if (!binding) return
  session.webgl = null
  if (activeWebglSessionRef.current === session) {
    activeWebglSessionRef.current = null
  }
  disposeQuietly(binding.lossSub)
  disposeQuietly(binding.addon)
  removeOrphanWebglCanvases(session.host)
}

const recoverFromContextLoss = <Session extends WebglSessionTarget>(
  session: Session,
  id: string,
  refs: WebglSessionRefs<Session>,
  env: RendererEnvironment,
  onRendererChanged: () => void
) => {
  detachWebgl(session, refs.activeWebglSessionRef)
  if (env.gated) recordWebglFailure('context-loss')
  const isCurrent = () =>
    refs.activeIdRef.current === id && refs.sessionsRef.current.get(id) === session
  if (!isCurrent() || session.webglRetries >= MAX_WEBGL_RETRIES || !shouldAttemptWebgl(env)) {
    onRendererChanged()
    return
  }
  session.webglRetries += 1
  requestAnimationFrame(() => {
    if (isCurrent()) void attachWebgl(session, id, refs, onRendererChanged)
  })
}

export const attachWebgl = async <Session extends WebglSessionTarget>(
  session: Session,
  id: string,
  refs: WebglSessionRefs<Session>,
  onRendererChanged: () => void
) => {
  if (session.webgl || !session.host.isConnected) return
  const env = detectRendererEnvironment()
  if (!shouldAttemptWebgl(env)) return
  let WebglAddonCtor: typeof WebglAddon
  try {
    ;({ WebglAddon: WebglAddonCtor } = await loadWebglModule())
  } catch {
    if (env.gated) recordWebglFailure('import')
    return
  }
  if (session.webgl || !session.host.isConnected || refs.sessionsRef.current.get(id) !== session) {
    return
  }
  // Strictly keep at most 1 live WebGL2 context across the entire app so multi-agent
  // org trees never approach Chromium's 16-context limit or waste background GPU VRAM.
  if (refs.activeWebglSessionRef.current && refs.activeWebglSessionRef.current !== session) {
    detachWebgl(refs.activeWebglSessionRef.current, refs.activeWebglSessionRef)
  }
  let addon: WebglAddon | null = null
  let lossSub: { dispose: () => void } | null = null
  try {
    addon = new WebglAddonCtor({ customGlyphs: true })
    lossSub = addon.onContextLoss(() =>
      recoverFromContextLoss(session, id, refs, env, onRendererChanged)
    )
    session.term.loadAddon(addon)
    session.webgl = { addon, lossSub }
    refs.activeWebglSessionRef.current = session
    onRendererChanged()
  } catch {
    // Fall back gracefully to xterm's built-in DOM renderer when WebGL2 is unavailable.
    disposeQuietly(lossSub)
    disposeQuietly(addon)
    if (!session.webgl) removeOrphanWebglCanvases(session.host)
    if (env.gated) recordWebglFailure('activate')
    onRendererChanged()
  }
}
