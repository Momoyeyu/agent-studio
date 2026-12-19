export { createElectronBridge, normalizeHostPlatform } from './electron-bridge.ts'
export type {
  AgentStudioBridge,
  BridgeKind,
  HostNotificationClick,
  HostNotificationPorts,
  HostNotificationRequest,
  HostPlatform,
  StudioHostBridge,
  Unsubscribe,
} from './host-bridge.ts'
export {
  createTauriBridge,
  detectHostPlatformFromUserAgent,
  type TauriBridgeTransport,
  type TauriListen,
  type TauriUnlisten,
  wrapAsyncUnlisten,
} from './tauri-bridge.ts'
export { isWKWebView, isWKWebViewUserAgent } from './web-engine.ts'
