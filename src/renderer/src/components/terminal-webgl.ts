import type { WebglAddon } from '@xterm/addon-webgl'
import type { Terminal } from '@xterm/xterm'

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

let webglModulePromise: Promise<typeof import('@xterm/addon-webgl')> | null = null

const loadWebglModule = () => {
  webglModulePromise ??= import('@xterm/addon-webgl').catch((error: unknown) => {
    webglModulePromise = null
    throw error
  })
  return webglModulePromise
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
  try {
    binding.lossSub.dispose()
  } catch {
    // Ignore listener teardown errors.
  }
  try {
    binding.addon.dispose()
  } catch {
    // Ignore already-disposed WebGL addon.
  }
}

export const attachWebgl = async <Session extends WebglSessionTarget>(
  session: Session,
  id: string,
  refs: WebglSessionRefs<Session>,
  onAttached: () => void
) => {
  if (session.webgl || !session.host.isConnected) return
  let WebglAddonCtor: typeof WebglAddon
  try {
    ;({ WebglAddon: WebglAddonCtor } = await loadWebglModule())
  } catch {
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
  try {
    const addon = new WebglAddonCtor({ customGlyphs: true })
    const lossSub = addon.onContextLoss(() => {
      detachWebgl(session, refs.activeWebglSessionRef)
      if (
        refs.activeIdRef.current === id &&
        refs.sessionsRef.current.get(id) === session &&
        session.webglRetries < 2
      ) {
        session.webglRetries += 1
        requestAnimationFrame(() => {
          if (refs.activeIdRef.current === id && refs.sessionsRef.current.get(id) === session) {
            void attachWebgl(session, id, refs, onAttached)
          }
        })
      }
    })
    session.term.loadAddon(addon)
    session.webgl = { addon, lossSub }
    refs.activeWebglSessionRef.current = session
    onAttached()
  } catch {
    // Fall back gracefully to xterm's built-in DOM renderer when WebGL2 is unavailable.
  }
}
