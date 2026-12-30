import { type AgentStudioBridge, detectHostPlatformFromUserAgent } from './bridge/host-bridge.ts'
import { getHostBridge, getHostBridgeOrNull, setHostBridge } from './bridge/runtime.ts'

const createLazyTauriApi = (): AgentStudioBridge =>
  new Proxy({} as AgentStudioBridge, {
    get: (_target, prop) => {
      const bridge = getHostBridgeOrNull()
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

export const api: AgentStudioBridge = createLazyTauriApi()

export const installHostBridge = setHostBridge
export type { AgentStudioBridge } from './bridge/host-bridge.ts'
export { getHostBridge }
