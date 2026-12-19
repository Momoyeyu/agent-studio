import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { describeSessionIssue } from '../../src/renderer/src/session-issue.ts'
import {
  releaseSessionConflictFromBanner,
  runSessionIssueAction,
} from '../../src/renderer/src/session-issue-actions.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const readSrc = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8')

const SYNTHETIC_SID = '11111111-1111-4111-8111-111111111111'
const SYNTHETIC_DETAIL =
  'Demo Project / Alpha Task / Worker-2 (n-2222aaaa) · 状态：running · 活跃绑定；Demo Project / Beta Task / Worker-9 (n-9999bbbb) · 状态：stopped · 未关闭段'

const flushPromises = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('owner_conflict locatable description (K4)', () => {
  it('shows holder details after the short session id when detail is present', () => {
    const info = describeSessionIssue('owner_conflict', `  ${SYNTHETIC_DETAIL}  `, SYNTHETIC_SID)
    expect(info).toMatchObject({
      badgeLabel: '归属冲突',
      bannerTitle: '会话归属冲突',
      description: `会话 11111111 被占用：${SYNTHETIC_DETAIL}`,
      tone: 'warning',
      canFreshStart: true,
      primaryAction: 'release_conflict',
      primaryLabel: '解除占用并恢复',
    })
  })

  it('omits the session prefix cleanly when sessionId is empty', () => {
    const single = 'Demo Project / Alpha Task / Worker-2 (n-2222aaaa) · 状态：idle · 待恢复'
    expect(describeSessionIssue('owner_conflict', single, null)?.description).toBe(
      `被占用：${single}`
    )
    expect(describeSessionIssue('owner_conflict', single, '   ')?.description).toBe(
      `被占用：${single}`
    )
  })

  it('falls back to the previous copy when detail is missing or blank', () => {
    for (const detail of [null, undefined, '', '   ']) {
      expect(describeSessionIssue('owner_conflict', detail, SYNTHETIC_SID)?.description).toBe(
        '会话 11111111 已由其他节点持有，已暂停启动避免串话'
      )
    }
  })

  it('keeps missing_transcript and spawn_fault retry actions unchanged', () => {
    expect(
      describeSessionIssue('missing_transcript', SYNTHETIC_DETAIL, SYNTHETIC_SID)
    ).toMatchObject({
      primaryAction: 'retry',
      primaryLabel: '重试恢复',
      canFreshStart: true,
    })
    expect(describeSessionIssue('spawn_fault', 'synthetic failure', SYNTHETIC_SID)).toMatchObject({
      primaryAction: 'retry',
      primaryLabel: '重试启动',
      description: 'synthetic failure',
    })
  })
})

describe('releaseSessionConflictFromBanner (K5)', () => {
  it('calls releaseSessionConflict(task_id, node.id) immediately without confirmation and toggles busy', async () => {
    let resolveRelease: ((node: unknown) => void) | undefined
    const release = vi.fn(
      () =>
        new Promise<unknown>((resolvePromise) => {
          resolveRelease = resolvePromise
        })
    )
    const busy: boolean[] = []
    const onError = vi.fn()

    const pending = releaseSessionConflictFromBanner(
      { id: 'n-1111aaaa', task_id: 't-synthetic', session_issue: 'owner_conflict' },
      release,
      { onBusyChange: (next) => busy.push(next), onError }
    )

    expect(release).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledWith('t-synthetic', 'n-1111aaaa')
    expect(busy).toEqual([true])

    resolveRelease?.({ id: 'n-1111aaaa', status: 'starting' })
    await expect(pending).resolves.toBe(true)
    expect(busy).toEqual([true, false])
    expect(onError).not.toHaveBeenCalled()
  })

  it('routes rejections and synchronous throws to onError and always clears busy', async () => {
    const rejection = new Error('synthetic release failure')
    const syncThrow = new TypeError('api.releaseSessionConflict is not a function')
    const busy: boolean[] = []
    const onError = vi.fn()
    const runner = { onBusyChange: (next: boolean) => busy.push(next), onError }
    const node = {
      id: 'n-1111aaaa',
      task_id: 't-synthetic',
      session_issue: 'owner_conflict' as const,
    }

    await expect(
      releaseSessionConflictFromBanner(
        node,
        async () => {
          throw rejection
        },
        runner
      )
    ).resolves.toBe(true)
    expect(onError).toHaveBeenLastCalledWith(rejection)
    expect(busy).toEqual([true, false])

    await expect(
      releaseSessionConflictFromBanner(
        node,
        () => {
          throw syncThrow
        },
        runner
      )
    ).resolves.toBe(true)
    expect(onError).toHaveBeenLastCalledWith(syncThrow)
    expect(busy).toEqual([true, false, true, false])
  })

  it('ignores non-owner_conflict issues', async () => {
    const release = vi.fn(async () => undefined)
    for (const issue of ['missing_transcript', 'spawn_fault', null] as const) {
      await expect(
        releaseSessionConflictFromBanner(
          { id: 'n-1111aaaa', task_id: 't-synthetic', session_issue: issue },
          release,
          { onBusyChange: vi.fn(), onError: vi.fn() }
        )
      ).resolves.toBe(false)
    }
    expect(release).not.toHaveBeenCalled()
  })

  it('runSessionIssueAction settles busy and reports errors for shared retry/fresh-start paths', async () => {
    const busy: boolean[] = []
    const onError = vi.fn()
    const runner = { onBusyChange: (next: boolean) => busy.push(next), onError }

    await runSessionIssueAction(async () => 'ok', runner)
    await runSessionIssueAction(() => Promise.reject(new Error('synthetic retry failure')), runner)
    await runSessionIssueAction(() => {
      throw new Error('synthetic sync retry failure')
    }, runner)

    expect(busy).toEqual([true, false, true, false, true, false])
    expect(onError).toHaveBeenCalledTimes(2)
    await flushPromises()
  })
})

describe('SessionIssueBanner and WorkspaceStage wiring contracts', () => {
  it('renders release-and-resume as the primary action for owner_conflict while keeping fresh start and full-text title', () => {
    const banners = readSrc('src/renderer/src/components/WorkspaceBanners.tsx')
    const banner = banners.slice(
      banners.indexOf('export const SessionIssueBanner'),
      banners.indexOf('export const InteractionBanner')
    )
    expect(banner).toContain('className="min-w-0 truncate text-muted" title={info.description}')
    expect(banner).toContain("const releaseConflict = info.primaryAction === 'release_conflict'")
    expect(banner).toContain('onClick={releaseConflict ? onReleaseConflict : onRetry}')
    expect(banner).toContain('{releaseConflict ? <Unlink /> : <RotateCw />}')
    expect(banner).toContain('{info.primaryLabel}')
    const freshStartButton = banner.slice(
      banner.indexOf('{info.canFreshStart && ('),
      banner.indexOf('以新会话启动')
    )
    expect(freshStartButton).toContain('variant="ghost"')
    expect(freshStartButton).toContain('disabled={busy}')
    expect(freshStartButton).toContain('onClick={onFreshStart}')
    const primaryButton = banner.slice(banner.indexOf('以新会话启动'))
    expect(primaryButton).toContain('variant="secondary"')
    expect(primaryButton).toContain('loading={busy}')
    expect(banner).not.toContain('重试恢复')
    expect(banner).not.toContain('ConfirmDialog')
  })

  it('wires WorkspaceStage releaseConflict to api.releaseSessionConflict with shared busy and onError handling', () => {
    const stage = readSrc('src/renderer/src/components/WorkspaceStage.tsx')
    expect(stage).toContain('api.releaseSessionConflict(taskId, target)')
    expect(stage).toContain('releaseSessionConflictFromBanner(')
    expect(stage).toContain('onReleaseConflict={sessionIssue.releaseConflict}')
    expect(stage).toContain('onRetry={sessionIssue.retry}')
    expect(stage).toContain('onFreshStart={sessionIssue.freshStart}')
    expect(stage).toContain('api.startNode(node.task_id, node.id)')
    expect(stage).toContain('api.setNodeSession(node.task_id, node.id, null, true)')
  })
})
