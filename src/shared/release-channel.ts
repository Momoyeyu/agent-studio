declare const __AGENT_STUDIO_CHANNEL__: string | undefined
declare const __AGENT_STUDIO_BUILD_SHA__: string | undefined

export type ReleaseChannel = 'stable' | 'beta'

export interface ReleaseIdentity {
  channel: ReleaseChannel
  isBeta: boolean
  appName: string
  appId: string
  userDataDirName: string
  homeDirName: string
}

export const resolveReleaseChannel = (raw: string | null | undefined): ReleaseChannel =>
  raw?.trim().toLowerCase() === 'beta' ? 'beta' : 'stable'

export const resolveReleaseIdentity = (channel: ReleaseChannel): ReleaseIdentity => {
  if (channel === 'beta') {
    return {
      channel,
      isBeta: true,
      appName: 'Agent Studio Beta',
      appId: 'dev.agentstudio.app.beta',
      userDataDirName: 'agent-studio-beta',
      homeDirName: '.agent-studio-beta',
    }
  }
  return {
    channel,
    isBeta: false,
    appName: 'Agent Studio',
    appId: 'dev.agentstudio.app',
    userDataDirName: 'agent-studio',
    homeDirName: '.agent-studio',
  }
}

export const resolveAppIconNames = (
  isBeta: boolean,
  platform: NodeJS.Platform | string
): readonly string[] => {
  const stableNames = platform === 'win32' ? ['icon.ico', 'icon.png'] : ['icon.png']
  if (!isBeta) return stableNames
  const betaNames = platform === 'win32' ? ['icon-beta.ico', 'icon-beta.png'] : ['icon-beta.png']
  return [...betaNames, ...stableNames]
}

export const BUILD_CHANNEL: ReleaseChannel = resolveReleaseChannel(
  typeof __AGENT_STUDIO_CHANNEL__ === 'string' ? __AGENT_STUDIO_CHANNEL__ : undefined
)

export const BUILD_IDENTITY: ReleaseIdentity = resolveReleaseIdentity(BUILD_CHANNEL)

export const BUILD_SHA: string =
  typeof __AGENT_STUDIO_BUILD_SHA__ === 'string' ? __AGENT_STUDIO_BUILD_SHA__ : ''

export const formatChannelVersion = (
  channel: ReleaseChannel,
  baseVersion: string,
  buildSha = BUILD_SHA
): string => {
  if (channel !== 'beta') return baseVersion
  const base = baseVersion.trim().split('-')[0] || baseVersion.trim()
  const sha = buildSha.trim().slice(0, 7) || 'dev'
  return `${base}-beta.${sha}`
}
