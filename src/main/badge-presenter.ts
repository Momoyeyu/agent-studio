import { app, type BaseWindow } from 'electron'
import type { BadgePresentation } from '../shared/notifications/badge-presentation.ts'

export {
  type BadgePresentation,
  type BadgePresentationInput,
  computeBadgePresentation,
  formatBadgeLabel,
  formatWindowTitle,
} from '../shared/notifications/badge-presentation.ts'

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
