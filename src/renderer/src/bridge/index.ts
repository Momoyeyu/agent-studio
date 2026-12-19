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
  buildKernelWsUrl,
  createKernelTransport,
  KERNEL_WS_RECONNECT_MS,
  type KernelTransport,
  redactKernelToken,
} from './kernel-transport.ts'
export { installProductionRefreshGuard, shouldBlockRefreshShortcut } from './refresh-guard.ts'
export { getHostBridge, isTauriRuntime, onKernelReconnect, setHostBridge } from './runtime.ts'
export {
  createTauriBridge,
  detectHostPlatformFromUserAgent,
  type TauriBridgeTransport,
  type TauriListen,
  type TauriUnlisten,
  wrapAsyncUnlisten,
} from './tauri-bridge.ts'
export {
  createTauriHost,
  type KernelBootError,
  type KernelBootErrorCode,
  type KernelInfo,
  type NotificationPermissionState,
  normalizeNotificationClick,
  parseKernelBootError,
  type TauriHost,
} from './tauri-host.ts'
export {
  bootstrapTauriBridge,
  createFocusAggregator,
  type TauriRuntimeBridge,
} from './tauri-transport.ts'
export { isWKWebView, isWKWebViewUserAgent } from './web-engine.ts'
