import type { VoicePolishFallbackReason } from '../../../../shared/voice-polish.ts'
import type { VoicePolishOutcome, VoicePolishOutcomeReason } from './voice-polish-runner.ts'

export type VoicePolishNoticeTier = 'actionable' | 'quiet'

export interface VoicePolishNotice {
  tier: VoicePolishNoticeTier
  reason: VoicePolishFallbackReason
  message: string
  actionLabel: string | null
  count: number
  elapsedMs: number
}

// Per-reason episode: repeats within the window fold into one card (no stacking); after a user
// dismisses a reason, repeats stay hidden for the cooldown; a polished dictation resets episodes.
export const POLISH_EPISODE_WINDOW_MS = 60_000
export const POLISH_DISMISS_COOLDOWN_MS = 60_000

export interface FallbackEpisode {
  firstAt: number
  count: number
  dismissedAt: number | null
}

export interface FallbackEpisodeState {
  visible: VoicePolishNotice | null
  episodes: Readonly<Record<string, FallbackEpisode>>
}

const ACTIONABLE_REASONS = [
  'unauthorized',
  'forbidden',
  'not_configured',
  'invalid_endpoint',
] as const
type ActionableReason = (typeof ACTIONABLE_REASONS)[number]
const ACTIONABLE_SET: ReadonlySet<VoicePolishFallbackReason> = new Set(ACTIONABLE_REASONS)

type QuietReason = Exclude<
  VoicePolishFallbackReason,
  'inactive' | 'empty_input' | 'aborted' | ActionableReason
>

const NOTICE_COPY: Record<QuietReason, string> = {
  timeout: '润色超时，已保留原稿',
  truncated: '润色输出被截断，已保留原稿',
  guard_rejected: '润色结果未通过校验，已保留原稿',
  rate_limited: '润色服务请求过于频繁，已保留原稿',
  server_error: '润色服务暂时不可用，已保留原稿',
  network_error: '无法连接润色服务，已保留原稿',
  bad_request: '润色请求不被支持，已保留原稿',
  not_found: '润色接口或模型不存在，已保留原稿',
  bad_response: '润色返回内容异常，已保留原稿',
  too_long: '转写内容过长，未润色（原稿已插入）',
}

const ACTIONABLE_COPY: Record<ActionableReason, string> = {
  unauthorized: '润色鉴权失败，API Key 无效或已过期（已保留原稿）',
  forbidden: '润色请求被拒绝，账号或 Key 无权限（已保留原稿）',
  not_configured: '尚未配置润色模型服务（已保留原稿）',
  invalid_endpoint: '润色接口地址无效（已保留原稿）',
}

const isActionableReason = (reason: VoicePolishFallbackReason): reason is ActionableReason =>
  ACTIONABLE_SET.has(reason)

const isQuietReason = (reason: VoicePolishFallbackReason): reason is QuietReason =>
  !isActionableReason(reason) && reason in NOTICE_COPY

export const resolveVoicePolishNoticeTier = (
  reason: VoicePolishOutcomeReason
): VoicePolishNoticeTier | null => {
  if (
    !reason ||
    reason === 'skipped' ||
    reason === 'inactive' ||
    reason === 'empty_input' ||
    reason === 'aborted'
  ) {
    return null
  }
  return ACTIONABLE_SET.has(reason) ? 'actionable' : 'quiet'
}

const noticeMessage = (reason: VoicePolishFallbackReason, tier: VoicePolishNoticeTier): string => {
  if (tier === 'actionable' && isActionableReason(reason)) return ACTIONABLE_COPY[reason]
  if (isQuietReason(reason)) return NOTICE_COPY[reason]
  return '润色未完成，已保留原稿'
}

const buildNotice = (
  reason: VoicePolishFallbackReason,
  tier: VoicePolishNoticeTier,
  count: number,
  elapsedMs: number
): VoicePolishNotice => ({
  tier,
  reason,
  message: noticeMessage(reason, tier),
  actionLabel: tier === 'actionable' ? '模型服务' : null,
  count,
  elapsedMs,
})

export const reducePolishOutcome = (
  state: FallbackEpisodeState,
  outcome: Pick<VoicePolishOutcome, 'polished' | 'reason' | 'elapsedMs'>,
  nowMs: number
): FallbackEpisodeState => {
  if (outcome.polished) {
    if (!state.visible && Object.keys(state.episodes).length === 0) return state
    return { visible: null, episodes: {} }
  }
  const tier = resolveVoicePolishNoticeTier(outcome.reason)
  if (!tier || outcome.reason === null || outcome.reason === 'skipped') return state
  const { reason } = outcome
  const previous = state.episodes[reason]
  const withinWindow = previous && nowMs - previous.firstAt < POLISH_EPISODE_WINDOW_MS
  const episode: FallbackEpisode = withinWindow
    ? { ...previous, count: previous.count + 1 }
    : { firstAt: nowMs, count: 1, dismissedAt: null }
  const episodes = { ...state.episodes, [reason]: episode }
  if (state.visible?.reason === reason) {
    return {
      visible: buildNotice(reason, tier, episode.count, outcome.elapsedMs),
      episodes,
    }
  }
  const coolingDown =
    previous?.dismissedAt !== null &&
    previous?.dismissedAt !== undefined &&
    nowMs - previous.dismissedAt < POLISH_DISMISS_COOLDOWN_MS
  if (coolingDown) return { visible: state.visible, episodes }
  return { visible: buildNotice(reason, tier, episode.count, outcome.elapsedMs), episodes }
}

export const dismissVisiblePolishNotice = (
  state: FallbackEpisodeState,
  nowMs: number
): FallbackEpisodeState => {
  if (!state.visible) return state
  const { reason } = state.visible
  const episode = state.episodes[reason]
  return {
    visible: null,
    episodes: {
      ...state.episodes,
      [reason]: {
        firstAt: episode?.firstAt ?? nowMs,
        count: episode?.count ?? 1,
        dismissedAt: nowMs,
      },
    },
  }
}

export const emptyFallbackState: FallbackEpisodeState = { visible: null, episodes: {} }

const states = new Map<string, FallbackEpisodeState>()
const listeners = new Set<() => void>()

const notify = () => {
  for (const listener of [...listeners]) listener()
}

const update = (nodeId: string, next: FallbackEpisodeState) => {
  const previous = states.get(nodeId) ?? emptyFallbackState
  if (next === previous || next.visible === previous.visible) {
    if (next !== previous) states.set(nodeId, next)
    return
  }
  states.set(nodeId, next)
  notify()
}

export const recordVoicePolishOutcome = (
  nodeId: string,
  outcome: Pick<VoicePolishOutcome, 'polished' | 'reason' | 'elapsedMs'>,
  nowMs: number = Date.now()
): void =>
  update(nodeId, reducePolishOutcome(states.get(nodeId) ?? emptyFallbackState, outcome, nowMs))

export const dismissVoicePolishNotice = (nodeId: string, nowMs: number = Date.now()): void =>
  update(nodeId, dismissVisiblePolishNotice(states.get(nodeId) ?? emptyFallbackState, nowMs))

export const getVoicePolishNotice = (nodeId: string): VoicePolishNotice | null =>
  states.get(nodeId)?.visible ?? null

export const subscribeVoicePolishNotices = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const resetVoicePolishNoticesForTest = (): void => {
  states.clear()
}
