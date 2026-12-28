export {
  type BootRetryController,
  type BootRetrySnapshot,
  createBootRetryController,
} from './boot-retry.ts'
export type {
  AgentStudioBridge,
  AgentStudioPlatform,
  HostNotificationClick,
  HostNotificationPorts,
  HostNotificationRequest,
  HostPlatform,
  StudioHostBridge,
  Unsubscribe,
} from './host-bridge.ts'
export { detectHostPlatformFromUserAgent, normalizeHostPlatform } from './host-bridge.ts'
export {
  buildKernelWsUrl,
  createKernelTransport,
  KERNEL_WS_RECONNECT_MS,
  KernelRpcError,
  type KernelRpcErrorInit,
  type KernelTransport,
  redactKernelToken,
} from './kernel-transport.ts'
export { installProductionRefreshGuard, shouldBlockRefreshShortcut } from './refresh-guard.ts'
export { getHostBridge, onKernelReconnect, setHostBridge } from './runtime.ts'
export {
  createTauriHost,
  type KernelBootError,
  type KernelBootErrorCode,
  type KernelInfo,
  kernelBootRetryLabel,
  type NotificationPermissionState,
  normalizeNotificationClick,
  parseKernelBootError,
  parseVoiceError,
  type TauriHost,
} from './tauri-host.ts'
export {
  bootstrapTauriBridge,
  createFocusAggregator,
  retryTauriBridge,
  type TauriRuntimeBridge,
} from './tauri-transport.ts'
export { isWKWebView, isWKWebViewUserAgent } from './web-engine.ts'
