import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  BETA_BADGE_LABEL,
  BETA_BADGE_TOOLTIP,
  formatNotificationPermissionHint,
  resolveAboutIdentity,
  shouldShowBetaBadge,
} from '../../src/renderer/src/release-identity-ui.ts'
import {
  BUILD_IDENTITY,
  formatChannelVersion,
  resolveReleaseIdentity,
} from '../../src/shared/release-channel.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const readRendererSrc = (rel: string) =>
  readFileSync(join(REPO_ROOT, 'src/renderer/src', rel), 'utf8')

const STABLE = resolveReleaseIdentity('stable')
const BETA = resolveReleaseIdentity('beta')

describe('beta channel renderer identity helpers', () => {
  it('shows the Beta badge only for beta builds and defaults to the stable build under tests', () => {
    expect(BUILD_IDENTITY.channel).toBe('stable')
    expect(shouldShowBetaBadge()).toBe(false)
    expect(shouldShowBetaBadge(STABLE)).toBe(false)
    expect(shouldShowBetaBadge(BETA)).toBe(true)
    expect(BETA_BADGE_LABEL).toBe('Beta')
    expect(BETA_BADGE_TOOLTIP).toContain('Beta')
  })

  it('keeps the stable About identity and version label unchanged', () => {
    expect(
      resolveAboutIdentity(
        { app_name: 'Agent Studio', display_version: '0.7.10', channel: 'stable' },
        STABLE
      )
    ).toEqual({ appName: 'Agent Studio', versionLabel: 'v0.7.10', isBeta: false })

    expect(resolveAboutIdentity(null, STABLE)).toEqual({
      appName: 'Agent Studio',
      versionLabel: null,
      isBeta: false,
    })
  })

  it('surfaces the Beta app name, channel version, and badge flag on beta builds', () => {
    const displayVersion = formatChannelVersion('beta', '0.7.10', '1e1c1bbf873f60e4')
    expect(
      resolveAboutIdentity(
        { app_name: BETA.appName, display_version: displayVersion, channel: 'beta' },
        BETA
      )
    ).toEqual({
      appName: 'Agent Studio Beta',
      versionLabel: 'v0.7.10-beta.1e1c1bb',
      isBeta: true,
    })

    expect(resolveAboutIdentity(undefined, BETA)).toEqual({
      appName: 'Agent Studio Beta',
      versionLabel: null,
      isBeta: true,
    })
    expect(
      resolveAboutIdentity({ app_name: '  ', display_version: '  ', channel: 'beta' }, BETA)
    ).toEqual({ appName: 'Agent Studio Beta', versionLabel: null, isBeta: true })
  })

  it('names the current app in the notification permission hint while preserving stable copy', () => {
    expect(formatNotificationPermissionHint(STABLE.appName)).toBe(
      '系统通知权限未开启，请在系统设置中允许 Agent Studio 发送通知；Dock 角标仍会正常显示。'
    )
    expect(formatNotificationPermissionHint()).toBe(
      formatNotificationPermissionHint('Agent Studio')
    )
    expect(formatNotificationPermissionHint(BETA.appName)).toBe(
      '系统通知权限未开启，请在系统设置中允许 Agent Studio Beta 发送通知；Dock 角标仍会正常显示。'
    )
  })
})

describe('beta channel renderer wiring contracts', () => {
  it('renders the header Beta badge across task, empty-project, and settings headers but nothing on stable', () => {
    const header = readRendererSrc('components/AppHeader.tsx')
    const badgeBody = header.slice(
      header.indexOf('const HeaderBetaBadge'),
      header.indexOf('const reportsToggleTooltip')
    )
    expect(badgeBody).toContain('if (!shouldShowBetaBadge()) return null')
    expect(badgeBody).toContain('tone="warning"')
    expect(badgeBody).toContain('title={BETA_BADGE_TOOLTIP}')
    expect(header.match(/<HeaderBetaBadge \/>/g)).toHaveLength(3)

    const settingsSlice = header.slice(
      header.indexOf('const SettingsHeader'),
      header.indexOf('type HeaderTaskSectionProps')
    )
    const taskSlice = header.slice(
      header.indexOf('const HeaderTaskSection'),
      header.indexOf('type HeaderStageProps')
    )
    expect(settingsSlice).toContain('<HeaderBetaBadge />')
    expect(taskSlice.indexOf('<HeaderBetaBadge />')).toBeGreaterThan(
      taskSlice.indexOf('<TaskSwitcher')
    )
    expect(taskSlice.slice(taskSlice.indexOf('<BrandMark'))).toContain('<HeaderBetaBadge />')
  })

  it('drives About, notification hint, and window title from the release identity contract', () => {
    const about = readRendererSrc('components/settings/AboutSection.tsx')
    expect(about).toContain('resolveAboutIdentity(appInfo)')
    expect(about).toContain('{identity.appName}')
    expect(about).toContain("{identity.versionLabel ?? '…'}")
    expect(about).toContain('{identity.isBeta && (')

    const general = readRendererSrc('components/settings/GeneralSection.tsx')
    expect(general).toContain('formatNotificationPermissionHint()')
    expect(general).not.toContain('允许 Agent Studio 发送通知')

    const main = readRendererSrc('main.tsx')
    expect(main).toContain('document.title = BUILD_IDENTITY.appName')
  })
})
