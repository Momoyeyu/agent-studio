import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dismissVisiblePolishNotice,
  dismissVoicePolishNotice,
  emptyFallbackState,
  getVoicePolishNotice,
  POLISH_DISMISS_COOLDOWN_MS,
  POLISH_EPISODE_WINDOW_MS,
  recordVoicePolishOutcome,
  reducePolishOutcome,
  resetVoicePolishNoticesForTest,
  resolveVoicePolishNoticeTier,
  subscribeVoicePolishNotices,
} from '../../src/renderer/src/components/chat/voice-polish-fallback.ts'
import type { VoicePolishFallbackReason } from '../../src/shared/voice-polish.ts'

const fallback = (reason: VoicePolishFallbackReason | 'skipped' | null, elapsedMs = 120) => ({
  polished: false,
  reason,
  elapsedMs,
})

describe('voice polish fallback tiering & dedupe (#25)', () => {
  beforeEach(() => resetVoicePolishNoticesForTest())

  it('tiers every reason: silent (skip/inactive/empty/aborted/null), actionable (auth/config), quiet (rest)', () => {
    for (const reason of [null, 'skipped', 'inactive', 'empty_input', 'aborted'] as const) {
      expect(resolveVoicePolishNoticeTier(reason)).toBeNull()
    }
    for (const reason of [
      'unauthorized',
      'forbidden',
      'not_configured',
      'invalid_endpoint',
    ] as const) {
      expect(resolveVoicePolishNoticeTier(reason)).toBe('actionable')
    }
    for (const reason of [
      'timeout',
      'truncated',
      'guard_rejected',
      'rate_limited',
      'server_error',
      'network_error',
      'bad_request',
      'not_found',
      'bad_response',
      'too_long',
    ] as const) {
      expect(resolveVoicePolishNoticeTier(reason)).toBe('quiet')
    }
  })

  it('folds same-reason repeats within an episode (count, no re-stack), keeps honest copy, and shows newer reasons', () => {
    let s = reducePolishOutcome(emptyFallbackState, fallback('timeout', 5000), 0)
    s = reducePolishOutcome(s, fallback('timeout', 3000), 10_000)
    s = reducePolishOutcome(s, fallback('timeout', 1500), 20_000)
    expect(s.visible).toMatchObject({
      tier: 'quiet',
      reason: 'timeout',
      count: 3,
      elapsedMs: 1500,
      actionLabel: null,
    })
    expect(s.visible?.message).toContain('已保留原稿')

    s = reducePolishOutcome(s, fallback('unauthorized', 90), 25_000)
    expect(s.visible).toMatchObject({
      tier: 'actionable',
      reason: 'unauthorized',
      count: 1,
      actionLabel: '模型服务',
    })

    // Silent outcomes (user skip / aborted / inactive) never disturb an existing card.
    const before = s.visible
    for (const r of ['skipped', 'aborted', 'inactive', 'empty_input', null] as const) {
      s = reducePolishOutcome(s, fallback(r), 26_000)
    }
    expect(s.visible).toBe(before)
  })

  it('suppresses repeats after dismiss for the cooldown, re-arms after cooldown/window, and resets on polished success', () => {
    let s = reducePolishOutcome(emptyFallbackState, fallback('guard_rejected'), 0)
    s = dismissVisiblePolishNotice(s, 1_000)
    expect(s.visible).toBeNull()
    s = reducePolishOutcome(s, fallback('guard_rejected'), 20_000)
    expect(s.visible).toBeNull()
    expect(s.episodes.guard_rejected?.count).toBe(2)

    // Rollover past the episode window during cooldown still suppresses (dismiss at 50s, check at 61s).
    let late = reducePolishOutcome(emptyFallbackState, fallback('timeout'), 0)
    late = dismissVisiblePolishNotice(late, 50_000)
    late = reducePolishOutcome(late, fallback('timeout'), 61_000)
    expect(late.visible).toBeNull()

    s = reducePolishOutcome(
      s,
      fallback('guard_rejected'),
      1_000 + POLISH_DISMISS_COOLDOWN_MS + POLISH_EPISODE_WINDOW_MS
    )
    expect(s.visible).toMatchObject({ reason: 'guard_rejected', count: 1 })

    s = reducePolishOutcome(s, { polished: true, reason: null, elapsedMs: 200 }, 999_999)
    expect(s.visible).toBeNull()
    expect(s.episodes).toEqual({})
    // Polished success also resets a dismissed reason so a later relapse surfaces again immediately.
    let relapsed = reducePolishOutcome(emptyFallbackState, fallback('timeout'), 0)
    relapsed = dismissVisiblePolishNotice(relapsed, 1_000)
    relapsed = reducePolishOutcome(relapsed, { polished: true, reason: null, elapsedMs: 50 }, 2_000)
    relapsed = reducePolishOutcome(relapsed, fallback('timeout'), 3_000)
    expect(relapsed.visible).toMatchObject({ reason: 'timeout', count: 1 })
  })

  it('isolates per-node notices, notifies subscribers only on visible changes, and resets cleanly on recovery', () => {
    const listener = vi.fn()
    const off = subscribeVoicePolishNotices(listener)
    recordVoicePolishOutcome('n-a', fallback('unauthorized', 80), 0)
    expect(getVoicePolishNotice('n-a')).toMatchObject({
      tier: 'actionable',
      reason: 'unauthorized',
    })
    expect(getVoicePolishNotice('n-b')).toBeNull()
    expect(listener).toHaveBeenCalledTimes(1)

    recordVoicePolishOutcome('n-a', fallback('skipped'), 100)
    expect(listener).toHaveBeenCalledTimes(1)

    recordVoicePolishOutcome('n-b', fallback('truncated', 400), 200)
    expect(getVoicePolishNotice('n-b')).toMatchObject({ tier: 'quiet', reason: 'truncated' })
    expect(getVoicePolishNotice('n-a')?.reason).toBe('unauthorized')

    dismissVoicePolishNotice('n-a', 300)
    expect(getVoicePolishNotice('n-a')).toBeNull()
    expect(getVoicePolishNotice('n-b')).not.toBeNull()
    recordVoicePolishOutcome('n-b', { polished: true, reason: null, elapsedMs: 150 }, 400)
    expect(getVoicePolishNotice('n-b')).toBeNull()
    off()
  })
})
