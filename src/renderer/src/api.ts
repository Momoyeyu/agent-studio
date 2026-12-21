import { type AgentStudioBridge, detectHostPlatformFromUserAgent } from './bridge/host-bridge.ts'
import { getHostBridge, getHostBridgeOrNull, setHostBridge } from './bridge/runtime.ts'

const createLazyTauriApi = (): AgentStudioBridge =>
  new Proxy({} as AgentStudioBridge, {
    get: (_target, prop) => {
      const bridge = getHostBridgeOrNull()
      // Static imports (e.g. theme.ts / AppHeader.tsx) read `api.platform` at module eval, before
      // the async bootstrap finishes; answer from the UA until `installHostBridge` corrects it.
      if (!bridge && prop === 'platform') {
        return detectHostPlatformFromUserAgent(
          typeof navigator === 'undefined' ? '' : navigator.userAgent
        )
      }
      return Reflect.get((bridge ?? getHostBridge()).api, prop)
    },
    has: (_target, prop) => Reflect.has(getHostBridge().api, prop),
    ownKeys: () => Reflect.ownKeys(getHostBridge().api),
    getOwnPropertyDescriptor: (_target, prop) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(getHostBridge().api, prop)
      return descriptor ? { ...descriptor, configurable: true } : undefined
    },
  })

// `main.tsx` awaits `bootstrapTauriBridge()` and calls `installHostBridge()` before rendering App.
export const api: AgentStudioBridge = createLazyTauriApi()

export const installHostBridge = setHostBridge
export type { AgentStudioBridge } from './bridge/host-bridge.ts'
export { getHostBridge }
