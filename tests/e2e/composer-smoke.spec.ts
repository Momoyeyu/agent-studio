import { expect, test } from '@playwright/test'
import {
  callHarness,
  clickAtTextOffset,
  draftOf,
  editorOf,
  editorRootOf,
  elementBox,
  expectDraft,
  focusComposer,
  openHarness,
  paintedCursorRect,
  pasteData,
  readMarkdownSummary,
  sendWithEnter,
  showcaseSource,
  typeSource,
} from './helpers.ts'

test.beforeEach(async ({ page }) => {
  await openHarness(page)
})

test('empty caret shares the first placeholder line and typing does not collapse the composer', async ({
  page,
}) => {
  await focusComposer(page)
  const editor = editorOf(page)
  const placeholder = await elementBox(editor.locator('.cm-placeholder'))
  const empty = await elementBox(editor)
  const caret = await paintedCursorRect(page)
  if (!caret) throw new Error('Missing empty composer caret')
  expect(
    Math.abs(caret.top + caret.height / 2 - (placeholder.y + placeholder.height / 2))
  ).toBeLessThan(3)
  await page.keyboard.insertText('你')
  await expectDraft(page, '你')
  expect(Math.abs((await elementBox(editor)).height - empty.height)).toBeLessThan(1)
})

test('renders markdown hierarchy with markers hidden outside caret and saves dark/light screenshots', async ({
  page,
}, testInfo) => {
  const source = showcaseSource()
  await focusComposer(page)
  await pasteData(page, { 'text/plain': source })
  await expectDraft(page, source)
  // Move caret off constructs into final line's tail (already at end) -> markers stay hidden.
  const s = await readMarkdownSummary(page)
  expect(s.strong.some((x) => x.weight >= 600 && x.text.includes('粗体'))).toBe(true)
  expect(s.emphasis.some((x) => x.style === 'italic')).toBe(true)
  expect(s.strike.some((x) => x.line.includes('line-through'))).toBe(true)
  expect(s.inlineCode.some((x) => x.hasPillBg && /mono/i.test(x.family))).toBe(true)
  expect(s.links.some((x) => x.hasUnderline && x.text.includes('链接'))).toBe(true)
  expect(s.strong.some((x) => x.text.includes('中文加粗'))).toBe(true)
  expect(s.hiddenTexts).toContain('# ')
  expect(s.hiddenTexts).toContain('**')
  expect(s.hiddenTexts).not.toContain('结尾')
  expect(s.collapsedFences).toBe(2)
  expect(s.langBadges).toEqual(['ts'])
  expect(s.codeBlockLines).toBe(2)
  expect(s.quoteLines).toBe(1)
  expect(s.headingLines).toBe(2)
  expect(s.checkboxes).toEqual([{ checked: false }, { checked: true }])
  const formLuminance = () =>
    editorRootOf(page).evaluate((el) => {
      const form = el.closest('form')
      const rgb = (form ? getComputedStyle(form).backgroundColor.match(/\d+/g) : null) ?? []
      const nums = rgb.slice(0, 3).map(Number)
      return nums.length === 3 ? (nums[0]! + nums[1]! + nums[2]!) / 3 : -1
    })
  const scrollComposerTop = () =>
    editorRootOf(page).evaluate((el) => {
      const scroller = el.querySelector('.cm-scroller')
      if (scroller) scroller.scrollTop = 0
    })
  await scrollComposerTop()
  await page.screenshot({
    path: `coverage/e2e-shots/smoke-${testInfo.project.name}-dark.png`,
  })
  // Wait for the form's theme color transition to settle (no fixed sleeps) before sampling/shots.
  await callHarness(page, (api) => api.setTheme('light'))
  await expect
    .poll(formLuminance, { message: 'light theme form surface settled' })
    .toBeGreaterThan(180)
  const headingLuminance = await editorRootOf(page).evaluate((el) => {
    const heading = el.querySelector('.as-md-heading')
    const nums = (heading ? getComputedStyle(heading).color.match(/\d+/g) : null) ?? []
    const rgb = nums.slice(0, 3).map(Number)
    return rgb.length === 3 ? (rgb[0]! + rgb[1]! + rgb[2]!) / 3 : 255
  })
  expect(headingLuminance).toBeLessThan(120)
  await scrollComposerTop()
  await page.screenshot({
    path: `coverage/e2e-shots/smoke-${testInfo.project.name}-light.png`,
  })
  await callHarness(page, (api) => api.setTheme('dark'))
  await expect.poll(formLuminance, { message: 'dark theme restored' }).toBeLessThan(80)
  await editorRootOf(page).evaluate((el) => el.querySelector<HTMLElement>('.cm-content')?.focus())
  await expect(editorRootOf(page).locator('.cm-editor.cm-focused')).toHaveCount(1)
  const outline = await editorRootOf(page)
    .locator('.cm-editor')
    .evaluate((el) => getComputedStyle(el).outlineStyle)
  expect(outline).toBe('none')
  // Visible fence lines are actually collapsed (not merely attributed) when the caret is away.
  const fenceVisibility = await editorOf(page).evaluate((el) =>
    Array.from(el.querySelectorAll<HTMLElement>('[data-md-fence-collapsed]')).map(
      (line) => getComputedStyle(line).visibility
    )
  )
  expect(fenceVisibility).toEqual(['hidden', 'hidden'])
})

test('touch-reveals markers on click/caret entry and edits inside constructs verbatim', async ({
  page,
}) => {
  await focusComposer(page)
  await typeSource(page, 'start **bold** end')
  await expectDraft(page, 'start **bold** end')
  await page.keyboard.press('End')
  await page.keyboard.type(' ')
  const sAway = await readMarkdownSummary(page)
  expect(sAway.hiddenTexts.filter((t) => t === '**').length).toBe(2)
  await clickAtTextOffset(page, 'bold', 0.5)
  await expect
    .poll(
      async () => (await readMarkdownSummary(page)).revealedTexts.filter((t) => t === '**').length
    )
    .toBe(2)
  expect(await paintedCursorRect(page)).not.toBeNull()
  await page.keyboard.type('X')
  await expectDraft(page, 'start **boXld** end ')
  await sendWithEnter(page)
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentBodies())).at(-1))
    .toBe('start **boXld** end')
  expect(await draftOf(page)).toBe('')
})

test('single-newline Shift+Enter, mid-doc break, send-then-break, wipe-then-break, and stepwise undo', async ({
  page,
}) => {
  await focusComposer(page)
  await typeSource(page, 'first\nsecond')
  await expectDraft(page, 'first\nsecond')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+Enter')
  await expectDraft(page, 'first\n\nsecond')
  await sendWithEnter(page)
  await expect.poll(async () => (await callHarness(page, (api) => api.sentBodies())).length).toBe(1)
  await page.keyboard.type('after-send')
  await page.keyboard.press('Shift+Enter')
  await expectDraft(page, 'after-send\n')
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await expectDraft(page, '')
  await page.keyboard.press('Shift+Enter')
  await expectDraft(page, '\n')
  await page.keyboard.type('x')
  await expectDraft(page, '\nx')
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await expectDraft(page, '')
  await focusComposer(page)
  // Deterministic clock control separates CM6 history groups without wall-clock sleeps.
  await page.clock.install()
  await page.keyboard.type('one')
  await page.clock.runFor(600)
  await page.keyboard.press('Shift+Enter')
  await page.clock.runFor(600)
  await page.keyboard.type('two')
  await expectDraft(page, 'one\ntwo')
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => draftOf(page)).toBe('one\n')
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => draftOf(page)).toBe('one')
})

test('mention picker replaces @query with an atomic chip, deletes whole chip, undoes, and switches source view', async ({
  page,
}) => {
  await focusComposer(page)
  await page.keyboard.type('ping @beta')
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await expectDraft(page, 'ping @[node:n-beta "beta-worker"] ')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Backspace')
  await expect(page.getByTestId('composer-chip')).toHaveCount(0)
  await expectDraft(page, 'ping  ')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await page.getByTestId('composer-source-toggle').click()
  await expect(editorRootOf(page)).toHaveAttribute('data-composer-view-mode', 'source')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await expectDraft(page, 'ping @[node:n-beta "beta-worker"] ')
  await page.getByTestId('composer-source-toggle').click()
  await expect(editorRootOf(page)).toHaveAttribute('data-composer-view-mode', 'rendered')
})

test('provisional voice preview streams view-only, blocks Enter, commits as one undo step, and cancels cleanly', async ({
  page,
}) => {
  await focusComposer(page)
  await typeSource(page, 'say ')
  await callHarness(page, (api) => {
    api.voice.setPreview('临', true)
    api.voice.setPreview('临时语音', true)
  })
  await expect(page.getByTestId('composer-voice-partial')).toHaveText('临时语音')
  await expectDraft(page, 'say ')
  await page.keyboard.press('Enter')
  expect((await callHarness(page, (api) => api.sentBodies())).length).toBe(0)
  await page.keyboard.type(' hello')
  await expectDraft(page, 'say  hello')
  await callHarness(page, (api) => api.voice.commitPreview('最终文本', true))
  await expectDraft(page, 'say 最终文本 hello')
  await expect(page.getByTestId('composer-voice-partial')).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await callHarness(page, (api) => api.voice.setPreview('取消内容', true))
  await callHarness(page, (api) => api.voice.clearPreview())
  await expect(page.getByTestId('composer-voice-partial')).toHaveCount(0)
  await expectDraft(page, '')
  expect((await paintedCursorRect(page)) || (await editorOf(page).isVisible())).toBeTruthy()
})
