import { createElectronBridge } from './bridge/electron-bridge.ts'
import type { StudioHostBridge } from './bridge/host-bridge.ts'

export const hostBridge: StudioHostBridge = createElectronBridge(window.agentStudio)

export const api = hostBridge.api
