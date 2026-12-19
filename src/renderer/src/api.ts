import { createElectronBridge } from './bridge/electron-bridge.ts'
import type { AgentStudioBridge, StudioHostBridge } from './bridge/host-bridge.ts'
import { getHostBridge, isTauriRuntime, setHostBridge } from './bridge/runtime.ts'

const createLazyTauriApi = (): AgentStudioBridge =>
  new Proxy({} as AgentStudioBridge, {
    get: (_target, prop) => Reflect.get(getHostBridge().api, prop),
    has: (_target, prop) => Reflect.has(getHostBridge().api, prop),
    ownKeys: () => Reflect.ownKeys(getHostBridge().api),
    getOwnPropertyDescriptor: (_target, prop) =>
      Reflect.getOwnPropertyDescriptor(getHostBridge().api, prop),
  })

// Electron initializes synchronously at module load (zero behavior change). Under Tauri, `main.tsx`
// awaits `bootstrapTauriBridge()` and calls `installHostBridge()` before dynamically importing App.
const tauri = isTauriRuntime()
const electronBridge: StudioHostBridge | null = tauri
  ? null
  : createElectronBridge(window.agentStudio)
if (electronBridge) setHostBridge(electronBridge)

export const api: AgentStudioBridge = electronBridge ? electronBridge.api : createLazyTauriApi()

export const installHostBridge = setHostBridge
export { getHostBridge }
