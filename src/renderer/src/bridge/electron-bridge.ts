import type { AgentStudioBridge, HostPlatform, StudioHostBridge } from './host-bridge.ts'

export const normalizeHostPlatform = (platform: string): HostPlatform => {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

/**
 * Wave 1 default host bridge: delegates verbatim to the Electron preload object (identity-preserving,
 * zero behavior change). `notifications` is `null` because Electron Main owns notifications and keeps
 * them alive after macOS window close destroys the WebContentsView.
 */
export const createElectronBridge = (preload: AgentStudioBridge): StudioHostBridge => ({
  kind: 'electron',
  platform: normalizeHostPlatform(preload.platform),
  api: preload,
  notifications: null,
})
