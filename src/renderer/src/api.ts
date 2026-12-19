import { createElectronBridge } from './bridge/electron-bridge.ts'
import type { AgentStudioBridge, StudioHostBridge } from './bridge/host-bridge.ts'
import {
  getHostBridge,
  getHostBridgeOrNull,
  isTauriRuntime,
  setHostBridge,
} from './bridge/runtime.ts'
import { detectHostPlatformFromUserAgent } from './bridge/tauri-bridge.ts'

const createLazyTauriApi = (): AgentStudioBridge =>
  new Proxy({} as AgentStudioBridge, {
    get: (_target, prop) => {
      const bridge = getHostBridgeOrNull()
      // Static imports (e.g. theme.ts / AppHeader.tsx) read `api.platform` at module eval, before
      // Tauri's async bootstrap finishes; answer from the UA until `installHostBridge` corrects it.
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

// Electron initializes synchronously at module load (zero behavior change). Under Tauri, `main.tsx`
// awaits `bootstrapTauriBridge()` and calls `installHostBridge()` before rendering App.
const tauri = isTauriRuntime()
const electronBridge: StudioHostBridge | null = tauri
  ? null
  : createElectronBridge(window.agentStudio)
if (electronBridge) setHostBridge(electronBridge)

export const api: AgentStudioBridge = electronBridge ? electronBridge.api : createLazyTauriApi()

export const installHostBridge = setHostBridge
export { getHostBridge }
