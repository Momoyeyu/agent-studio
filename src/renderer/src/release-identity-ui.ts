import { BUILD_IDENTITY, type ReleaseIdentity } from '../../shared/release-channel.ts'
import type { AppInfo } from '../../shared/types.ts'

export const BETA_BADGE_LABEL = 'Beta'
export const BETA_BADGE_TOOLTIP = 'Beta 测试版 · 数据与正式版隔离'

export const shouldShowBetaBadge = (
  identity: Pick<ReleaseIdentity, 'isBeta'> = BUILD_IDENTITY
): boolean => identity.isBeta

export const formatNotificationPermissionHint = (
  appName: string = BUILD_IDENTITY.appName
): string => `系统通知权限未开启，请在系统设置中允许 ${appName} 发送通知；Dock 角标仍会正常显示。`

export interface AboutIdentityView {
  appName: string
  versionLabel: string | null
  isBeta: boolean
}

export const resolveAboutIdentity = (
  info: Pick<AppInfo, 'app_name' | 'display_version' | 'channel'> | null | undefined,
  buildIdentity: Pick<ReleaseIdentity, 'appName' | 'isBeta'> = BUILD_IDENTITY
): AboutIdentityView => {
  if (!info) {
    return {
      appName: buildIdentity.appName,
      versionLabel: null,
      isBeta: buildIdentity.isBeta,
    }
  }
  const displayVersion = info.display_version?.trim()
  return {
    appName: info.app_name?.trim() || buildIdentity.appName,
    versionLabel: displayVersion ? `v${displayVersion}` : null,
    isBeta: info.channel === 'beta',
  }
}
