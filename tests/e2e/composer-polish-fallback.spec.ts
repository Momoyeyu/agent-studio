import { expect, test } from '@playwright/test'
import {
  callHarness,
  draftOf,
  expectDraft,
  focusComposer,
  openHarness,
  type PolishScriptOutcome,
  pasteData,
} from './helpers.ts'

// Real composer + voice controller + polish runner + fallback store + workspace shortcut hook +
// Settings view controller (harness-stubbed voice/polish backend; no mic/audio/host calls).
const voiceAction = (page: import('@playwright/test').Page) =>
  page.getByTestId('composer-voice-action')
const notice = (page: import('@playwright/test').Page) =>
  page.getByTestId('composer-voice-polish-notice')
const settingsPanel = (page: import('@playwright/test').Page) => page.getByTestId('settings-panel')
// Harness advertises api.platform 'macos' (non-'darwin'), so production resolves Ctrl+Shift+M
// labels/shortcut here (unit specs pin macOS '⌘⇧M' labels with a 'darwin' platform stub).
const SHORTCUT = 'Control+Shift+M'
const SHORTCUT_LABEL = 'Ctrl+Shift+M'

const enablePolish = async (page: import('@playwright/test').Page, transcript?: string) => {
  await callHarness(
    page,
    async (api, text) => {
      if (typeof text === 'string') api.polish.setTranscript(text)
      await api.polish.setActive(true)
    },
    transcript ?? null
  )
}

const dictateOnce = async (
  page: import('@playwright/test').Page,
  outcome: PolishScriptOutcome,
  transcript = '确认今天的发布计划'
) => {
  await enablePolish(page, transcript)
  await callHarness(page, (api, o) => api.polish.queueResult(o as PolishScriptOutcome), outcome)
  const action = voiceAction(page)
  await action.click()
  await expect(action).toHaveAttribute('data-voice-state', 'recording')
  await action.click()
  await expect(action).toHaveAttribute('data-voice-state', 'idle')
}

test.beforeEach(async ({ page }) => {
  await openHarness(page)
})

for (const reason of ['unauthorized', 'forbidden', 'not_configured', 'invalid_endpoint'] as const) {
  test(`auth/config fallback (${reason}) shows actionable notice; button opens Settings → 模型服务 ('llm')`, async ({
    page,
  }) => {
    await focusComposer(page)
    // Seed the existing draft via paste (real handler path). Synthetic WebKit batch CJK typing into
    // the empty composer triggers a separate CM6/WebKit native caret-placement issue (reported to
    // lead for tracking; this spec pins the voice controller/toolbar/notice path, not key typing).
    await pasteData(page, { 'text/plain': '草稿 ' })
    await expectDraft(page, '草稿 ')
    await dictateOnce(page, { polished: false, reason, elapsed_ms: 180 })

    const card = notice(page)
    await expect(card).toHaveAttribute('data-tier', 'actionable')
    await expect(card).toHaveAttribute('data-reason', reason)
    await expect(card).toHaveAttribute('role', 'alert')
    await expect(card).toContainText('已保留原稿')
    expect(await draftOf(page)).toBe('草稿 确认今天的发布计划')

    await expect(settingsPanel(page)).toHaveAttribute('data-open', 'false')
    await page.getByTestId('composer-voice-polish-settings').click()
    await expect(settingsPanel(page)).toHaveAttribute('data-open', 'true')
    await expect(settingsPanel(page)).toHaveAttribute('data-section', 'llm')
    await expect(settingsPanel(page)).toHaveAttribute('data-label', '模型服务')
    await expect(card).toHaveCount(0)
  })
}

test('dirty Settings form guards deep-link: cancel keeps edits/section; proceed opens llm', async ({
  page,
}) => {
  await page.getByTestId('settings-open-general').click()
  await page.getByTestId('settings-mark-dirty').click()
  await dictateOnce(page, { polished: false, reason: 'unauthorized' })
  await page.getByTestId('composer-voice-polish-settings').click()

  await expect(settingsPanel(page)).toHaveAttribute('data-pending-exit', 'true')
  await expect(settingsPanel(page)).toHaveAttribute('data-section', 'general')
  await page.getByTestId('settings-cancel-exit').click()
  await expect(settingsPanel(page)).toHaveAttribute('data-pending-exit', 'false')
  await expect(settingsPanel(page)).toHaveAttribute('data-section', 'general')
  await expect(settingsPanel(page)).toHaveAttribute('data-open', 'true')

  // Dismissed the auth card via click; a new (different) auth failure prompts again — proceeding opens llm.
  await dictateOnce(page, { polished: false, reason: 'forbidden' })
  await page.getByTestId('composer-voice-polish-settings').click()
  await expect(settingsPanel(page)).toHaveAttribute('data-pending-exit', 'true')
  await page.getByTestId('settings-confirm-exit').click()
  await expect(settingsPanel(page)).toHaveAttribute('data-section', 'llm')
})

test('quiet fallbacks show lightweight dismissible cards, fold episode repeats, respect dismiss cooldown, and reset on success', async ({
  page,
}) => {
  await focusComposer(page)
  await callHarness(page, (api) => api.polish.setTranscript('原始转写内容'))
  await callHarness(page, (api) => api.polish.setActive(true))
  const action = voiceAction(page)
  const runQueued = async (outcome: PolishScriptOutcome) => {
    await callHarness(page, (api, o) => api.polish.queueResult(o as PolishScriptOutcome), outcome)
    await action.click()
    await expect(action).toHaveAttribute('data-voice-state', 'recording')
    await action.click()
    await expect(action).toHaveAttribute('data-voice-state', 'idle')
  }

  for (const reason of ['truncated', 'guard_rejected', 'too_long', 'rate_limited'] as const) {
    await runQueued({ polished: false, reason })
    await expect(notice(page)).toHaveAttribute('data-tier', 'quiet')
    await expect(notice(page)).toHaveAttribute('data-reason', reason)
    await expect(notice(page)).toHaveAttribute('role', 'status')
    await expect(page.getByTestId('composer-voice-polish-settings')).toHaveCount(0)
    await page.getByTestId('composer-voice-polish-dismiss').click()
    await expect(notice(page)).toHaveCount(0)
  }

  // Same-reason repeats within an episode fold into one card (count increments; still one card).
  await runQueued({ polished: false, reason: 'timeout', elapsed_ms: 5000 })
  await runQueued({ polished: false, reason: 'timeout', elapsed_ms: 3000 })
  await runQueued({ polished: false, reason: 'timeout', elapsed_ms: 1500 })
  await expect(notice(page)).toHaveCount(1)
  await expect(notice(page)).toHaveAttribute('data-count', '3')
  await expect(notice(page)).toContainText('（×3）')

  // Dismiss cooldown suppresses repeats; polished dictation resets episodes (recovery visible).
  await page.getByTestId('composer-voice-polish-dismiss').click()
  await runQueued({ polished: false, reason: 'timeout' })
  await expect(notice(page)).toHaveCount(0)
  await runQueued({ polished: true, text: '已润色的内容。' })
  await runQueued({ polished: false, reason: 'timeout' })
  await expect(notice(page)).toHaveAttribute('data-count', '1')

  // Rejected RPC (no reason field on wire) maps honestly to a quiet network_error hint.
  await page.getByTestId('composer-voice-polish-dismiss').click()
  await callHarness(page, (api) => api.polish.queueReject())
  await action.click()
  await expect(action).toHaveAttribute('data-voice-state', 'recording')
  await action.click()
  await expect(action).toHaveAttribute('data-voice-state', 'idle')
  await expect(notice(page)).toHaveAttribute('data-reason', 'network_error')
})

test('silent cases (inactive / skip via button, Esc, shortcut / abort) show zero notices; shortcut skips polishing with toolbar parity', async ({
  page,
}) => {
  await focusComposer(page)
  const action = voiceAction(page)
  // Inactive polish → commits raw with NO polishing phase ever observed (flash fix).
  await callHarness(page, (api) => api.polish.setActive(false))
  await callHarness(page, (api) => api.clearPhaseHistory())
  await action.click()
  await expect(action).toHaveAttribute('data-voice-state', 'recording')
  await action.click()
  await expect(action).toHaveAttribute('data-voice-state', 'idle')
  expect(await callHarness(page, (api) => api.phaseHistory())).not.toContain('polishing')
  await expect(notice(page)).toHaveCount(0)
  await expectDraft(page, '今天开会确认发布计划')

  // Polishing: toolbar action button is ENABLED as shortcut-skip w/ accurate label/aria-keyshortcuts.
  await callHarness(page, (api) => api.seedDraft(''))
  await enablePolish(page)
  const startHungPolish = async () => {
    await callHarness(page, (api) => api.polish.queueHang())
    await action.click()
    await expect(action).toHaveAttribute('data-voice-state', 'recording')
    await action.click()
    await expect(action).toHaveAttribute('data-voice-state', 'polishing')
    await expect(action).toBeEnabled()
    await expect(action).toHaveAttribute('aria-label', `跳过润色（${SHORTCUT_LABEL}）`)
    await expect(action).toHaveAttribute('aria-keyshortcuts', SHORTCUT)
  }

  // (1) Primary voice shortcut skips polish (same path as Skip/Esc) — never interrupts/records.
  await callHarness(page, (api) => api.polish.clearCancelCalls())
  await startHungPolish()
  await focusComposer(page)
  await page.keyboard.press(SHORTCUT)
  await expect(action).toHaveAttribute('data-voice-state', 'idle')
  expect(await callHarness(page, (api) => api.polish.cancelCalls())).toHaveLength(1)
  expect((await callHarness(page, (api) => api.interrupts())).length).toBe(0)
  await expect(notice(page)).toHaveCount(0)

  // (2) Toolbar click / dedicated Skip button / Esc (focused chat) skip cleanly: zero notices, zero interrupts.
  for (const action_kind of ['toolbar', 'skip-button', 'escape'] as const) {
    await callHarness(page, (api) => api.seedDraft(''))
    await focusComposer(page)
    await startHungPolish()
    if (action_kind === 'toolbar') await action.click()
    else if (action_kind === 'skip-button')
      await page.getByTestId('composer-voice-skip-polish').click()
    else {
      await focusComposer(page)
      await page.keyboard.press('Escape')
    }
    await expect(action).toHaveAttribute('data-voice-state', 'idle')
    await expect(notice(page)).toHaveCount(0)
    expect((await callHarness(page, (api) => api.interrupts())).length).toBe(0)
    await expectDraft(page, '今天开会确认发布计划')
    await callHarness(page, (api) => api.seedDraft(''))
  }

  // Transcribing (post-stop) stays disabled/inert to record-toggle (documented, no silent cancel).
  await callHarness(page, (api) => api.seedDraft(''))
  await callHarness(page, (api) => api.polish.holdStop())
  await action.click()
  await expect(action).toHaveAttribute('data-voice-state', 'recording')
  await action.click()
  await expect(action).toHaveAttribute('data-voice-state', 'transcribing')
  await expect(action).toBeDisabled()
  await expect(action).toHaveAttribute('aria-label', '正在识别…')
  await page.keyboard.press(SHORTCUT)
  await expect(action).toHaveAttribute('data-voice-state', 'transcribing')
  await callHarness(page, (api) => {
    api.polish.queueResult({ polished: true, text: '今天开会确认发布计划。' })
    api.polish.releaseStop()
  })
  await expect(action).toHaveAttribute('data-voice-state', 'idle')
  await expectDraft(page, '今天开会确认发布计划。')
  await expect(notice(page)).toHaveCount(0)
})

test('slow first settings load holds transcribing (no flash) until polish starts; node isolation & recovery hold', async ({
  page,
}) => {
  const action = voiceAction(page)
  // Fresh page => LLM/voice settings are not loaded yet; gate the real settings fetch so the first
  // dictation's activation check is genuinely pending (no production test seams).
  await callHarness(page, (api) => {
    api.clearPhaseHistory()
    api.polish.holdActivation()
    api.polish.queueHang()
  })
  await action.click()
  await expect(action).toHaveAttribute('data-voice-state', 'recording')
  await action.click()
  await expect(action).toHaveAttribute('data-voice-state', 'transcribing')
  await expect(action).toBeDisabled()
  await callHarness(page, (api) => api.polish.releaseActivation(true))
  await expect(action).toHaveAttribute('data-voice-state', 'polishing')
  const phasesWhileHeld = await callHarness(page, (api) => api.phaseHistory())
  expect(phasesWhileHeld.indexOf('polishing')).toBeGreaterThan(
    phasesWhileHeld.indexOf('transcribing')
  )
  await page.getByTestId('composer-voice-skip-polish').click()
  await expect(action).toHaveAttribute('data-voice-state', 'idle')
  await expect(notice(page)).toHaveCount(0)

  // Slow settings resolving inactive never flashes polishing and surfaces no card.
  await expect(settingsPanel(page)).toHaveAttribute('data-open', 'false')

  // Switching nodes isolates notices (per-node store); successful polish clears cards on recovery.
  await focusComposer(page)
  await dictateOnce(page, { polished: false, reason: 'guard_rejected' })
  await expect(notice(page)).toHaveAttribute('data-reason', 'guard_rejected')
  await page.getByTestId('switch-n-beta').click()
  await expect(notice(page)).toHaveCount(0)
  await page.getByTestId('switch-n-alpha').click()
  await expect(notice(page)).toHaveAttribute('data-reason', 'guard_rejected')
  await dictateOnce(page, { polished: true, text: '修复后的文本。' })
  await expect(notice(page)).toHaveCount(0)
})
