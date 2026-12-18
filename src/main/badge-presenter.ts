import { app, type BaseWindow } from 'electron'
import { BUILD_IDENTITY } from '../shared/release-channel.ts'

export const APP_WINDOW_TITLE = 'Agent Studio'

export interface BadgePresentationInput {
  platform: NodeJS.Platform
  dockBadgeEnabled: boolean
  count: number
  unfocused: boolean
  hasNewAttention: boolean
}

export interface BadgePresentation {
  badgeCount: number
  badgeText: string
  title: string
  bounce: boolean
  flash: boolean | null
}

export const formatBadgeLabel = (count: number): string => {
  if (count <= 0) return ''
  return count > 99 ? '99+' : String(count)
}

export const formatWindowTitle = (
  count: number,
  enabled: boolean,
  appName = BUILD_IDENTITY.appName
): string => {
  if (!enabled || count <= 0) return appName
  return `(${formatBadgeLabel(count)}) ${appName}`
}

export const computeBadgePresentation = (
  previousEffectiveCount: number,
  input: BadgePresentationInput
): BadgePresentation => {
  const { platform, dockBadgeEnabled, unfocused, hasNewAttention } = input
  const effectiveCount = dockBadgeEnabled ? Math.max(0, input.count) : 0
  const isMac = platform === 'darwin'
  const isWindows = platform === 'win32'

  let flash: boolean | null = null
  if (isWindows) {
    if (!dockBadgeEnabled || !unfocused || effectiveCount === 0) flash = false
    else if (hasNewAttention) flash = true
  }

  return {
    badgeCount: isMac && effectiveCount > 99 ? 0 : effectiveCount,
    badgeText: isMac ? formatBadgeLabel(effectiveCount) : '',
    title: formatWindowTitle(effectiveCount, dockBadgeEnabled),
    bounce: isMac && unfocused && previousEffectiveCount === 0 && effectiveCount > 0,
    flash,
  }
}

export class ElectronBadgePresenter {
  private lastBadgeText: string | null = null
  private lastTitle: string | null = null
  private lastFlash: boolean | null = null

  constructor(private readonly getWindow: () => BaseWindow | null) {}

  apply(presentation: BadgePresentation): void {
    if (process.platform === 'darwin' && presentation.badgeText !== this.lastBadgeText) {
      this.lastBadgeText = presentation.badgeText
      try {
        if (presentation.badgeText === '99+') app.dock?.setBadge('99+')
        else app.setBadgeCount(presentation.badgeCount)
      } catch {
        // Dock APIs may be unavailable in headless environments.
      }
    }
    if (presentation.bounce) {
      try {
        app.dock?.bounce('informational')
      } catch {
        // Ignore bounce failures.
      }
    }

    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    if (presentation.title !== this.lastTitle) {
      this.lastTitle = presentation.title
      win.setTitle(presentation.title)
    }
    if (presentation.flash !== null && presentation.flash !== this.lastFlash) {
      this.lastFlash = presentation.flash
      win.flashFrame(presentation.flash)
    }
  }

  reset(): void {
    this.lastBadgeText = null
    this.lastTitle = null
    this.lastFlash = null
  }
}
