import { expect, test } from '@playwright/test'
import {
  callHarness,
  clickAtTextOffset,
  draftOf,
  editorOf,
  editorRootOf,
  expectDraft,
  focusComposer,
  openHarness,
  pasteData,
  readMarkdownSummary,
  typeSource,
} from './helpers.ts'

// Browser checks drive the REAL composer view/session/applier via the composer's imperative handle
// (no microphone, no audio playback, no host/engine calls). Controller-level orchestration (recording
// state machine, Enter send gating while recording/transcribing, Esc/skip polish-skip, #7
// range-mapped + IME-deferred polished->raw revert) is pinned in unit suites: voice-composer-ui,
// voice-composer-trust, voice-polish-revert, voice-polish-runner, voice-input-controller,
// composer-voice-state (see invariant mapping in report).

test.beforeEach(async ({ page }) => {
  await openHarness(page)
})

test('provisional preview renders in view only (never enters draft), blocks Enter-send, cancels cleanly (#14 empty caret)', async ({
  page,
}) => {
  await focusComposer(page)
  await callHarness(page, (api) => api.voice.setPreview('你好世界', true))
  await expect(editorRootOf(page).locator('.as-voice-preview')).toContainText('你好世界')
  await expectDraft(page, '')
  expect(await callHarness(page, (api) => api.voice.hasPreview())).toBe(true)
  await page.keyboard.press('Enter')
  expect((await callHarness(page, (api) => api.sentBodies())).length).toBe(0)
  await callHarness(page, (api) => api.voice.clearPreview())
  await expect(editorRootOf(page).locator('.as-voice-preview')).toHaveCount(0)
  await expectDraft(page, '')
  await focusComposer(page)
  await expect(editorOf(page).locator('.cm-placeholder')).toBeVisible()
  await page.keyboard.type('ok')
  await expectDraft(page, 'ok')
})

test('Backspace at caret right after provisional preview dismisses ONLY the preview (text preserved)', async ({
  page,
}) => {
  await focusComposer(page)
  await typeSource(page, 'prefix')
  await page.keyboard.press('End')
  await callHarness(page, (api) => api.voice.setPreview(' tail words', true))
  await expect(editorRootOf(page).locator('.as-voice-preview')).toBeVisible()
  await page.keyboard.press('Backspace')
  await expect(editorRootOf(page).locator('.as-voice-preview')).toHaveCount(0)
  await expectDraft(page, 'prefix')
})

test('voice commit inserts literal Markdown verbatim (rendering-only afterwards) and undoes as a single step', async ({
  page,
}) => {
  await focusComposer(page)
  await typeSource(page, 'note: ')
  await callHarness(page, (api) => api.voice.commitPreview('**bold** a_b c*ab*ab*', true))
  const expected = 'note: **bold** a_b c*ab*ab*'
  await expectDraft(page, expected)
  await expect(editorRootOf(page).locator('.as-voice-preview')).toHaveCount(0)
  await expect
    .poll(async () => (await readMarkdownSummary(page)).strong.some((s) => s.text.includes('bold')))
    .toBe(true)
  await page.keyboard.press('ControlOrMeta+z')
  await expectDraft(page, 'note: ')
  await page.keyboard.press('ControlOrMeta+Shift+z')
  await expectDraft(page, expected)
})

test('preview/commit at a clicked mid-doc caret stays adjacent to typed source and never leaks zero-width chars', async ({
  page,
}) => {
  await focusComposer(page)
  await pasteData(page, { 'text/plain': 'start > quote end' })
  await clickAtTextOffset(page, 'quote', 0.5)
  await page.keyboard.type('|')
  const marked = await draftOf(page)
  expect(marked).toContain('|')
  const idx = marked.indexOf('|')
  expect(idx).toBeGreaterThan('start > '.length)
  // Caret stays adjacent to typed text; commit appends literally (no FEFF / inserted escapes).
  await callHarness(page, (api) => api.voice.setPreview(' speak', true))
  await expectDraft(page, marked)
  await callHarness(page, (api) => api.voice.commitPreview('spoken', true))
  const after = await draftOf(page)
  expect(after.includes('spoken')).toBe(true)
  expect(after).not.toContain('﻿')
  expect(after.replace('spoken', '')).toBe(marked)
})

test('polished commit (paired raw retained) stays byte-exact across continued typing & rendering', async ({
  page,
}) => {
  await focusComposer(page)
  await callHarness(page, (api) => api.voice.commitPolishedAtCaret('sum(a, b)', 'sum a b'))
  await expectDraft(page, 'sum(a, b)')
  await page.keyboard.type(' -> a_b')
  await expectDraft(page, 'sum(a, b) -> a_b')
})
