import { expect, test } from '@playwright/test'
import {
  callHarness,
  draftOf,
  editorOf,
  expectDraft,
  focusComposer,
  openHarness,
  pasteData,
  readMarkdownSummary,
  sendWithEnter,
  typeSource,
} from './helpers.ts'

// Full #19 fidelity matrix (owner direction + Boss addendum): what the user typed/pasted is what
// the draft stores AND what the real Enter send path delivers — zero serialization, escaping,
// language injection, or underscore drift.
const TYPED_CASES: Array<[string, string]> = [
  ['bold', '**粗体**'],
  ['italic', '*斜体*'],
  ['bold-italic', '***粗斜体***'],
  ['strike', '~~删除线~~'],
  ['inline-code', 'use `code` here'],
  ['nested-inline', '**bold *italic* bold**'],
  ['headings', '# H1\n## H2\n### H3\n#### H4\n##### H5\n###### H6'],
  ['lists', '- item\n1. num\n2. two\n- [ ] todo\n- [x] done'],
  ['quote', '> quote line\nplain'],
  ['fenced-with-lang', '```ts\nconst x = 1\nconsole.log(x)\n```\nafter'],
  ['fenced-no-lang', '```\nconst x = 1\n```'],
  ['parens-link', '[wiki](https://en.wikipedia.org/wiki/Foo_(bar))'],
  ['bare-parens-url', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
  ['intraword-underscores', 'a_b_c'],
  ['windows-path', 'C:\\Users\\name\\dir\\file.txt'],
  ['escaped-underscores-path', 'WritersStudio\\_sample\\_project and a\\_b'],
  ['long-backticked-command', `run \`cmd --a=b --c=${'x'.repeat(500)}\` end`],
  ['cjk-bold-punct', '**中文加粗。**后续文字'],
  ['cjk-italic-strike-punct', '*中文斜体。*后 ~~删。~~后'],
  ['regex', 'b*ab*ab*'],
]

const editorRootScrollToEnd = (page: import('@playwright/test').Page) =>
  editorOf(page).evaluate((el) => {
    const scroller = el.closest('.cm-editor')?.querySelector('.cm-scroller')
    if (scroller) scroller.scrollTop = scroller.scrollHeight
  })

test.beforeEach(async ({ page }) => {
  await openHarness(page)
})

for (const [id, sample] of TYPED_CASES) {
  test(`typed source sends byte-identically (${id})`, async ({ page }) => {
    await focusComposer(page)
    await typeSource(page, sample)
    await expectDraft(page, sample)
    expect(await draftOf(page)).not.toContain('﻿')
    await sendWithEnter(page)
    await expect
      .poll(async () => (await callHarness(page, (api) => api.sentBodies())).length)
      .toBe(1)
    const sent = await callHarness(page, (api) => api.sentBodies())
    expect(sent).toHaveLength(1)
    const body = sent[0] ?? ''
    // Real send path trims outer whitespace (unchanged codec); no other transformation is allowed.
    expect(body).toBe(sample.trim())
    // Zero escape drift in both directions: never inject `\_`, never drop user-typed escapes.
    if (!sample.includes('\\_')) expect(body).not.toContain('\\_')
    expect(body.match(/\\_/g)?.length ?? 0).toBe(sample.match(/\\_/g)?.length ?? 0)
    if (!sample.includes('\\')) expect(body).not.toContain('\\`')
    await expectDraft(page, '')
    await expect(editorOf(page).locator('.cm-placeholder')).toBeVisible()
  })
}

test('regex b*ab*ab* renders deterministically (CommonMark intraword emphasis) and stays verbatim on edit', async ({
  page,
}) => {
  await focusComposer(page)
  await typeSource(page, 'b*ab*ab*')
  await expectDraft(page, 'b*ab*ab*')
  const s = await readMarkdownSummary(page)
  // Documented rendering: CommonMark allows intraword '*' emphasis -> `b<em>ab</em>ab*` (caret at
  // doc end is past construct, so its markers hide; NO '*' character is dropped/rewritten).
  expect(s.emphasis.length).toBeGreaterThanOrEqual(1)
  expect(s.hiddenTexts.filter((t) => t === '*').length).toBeGreaterThanOrEqual(1)
  expect(s.hiddenTexts.join('')).not.toContain('a')
  await page.keyboard.press('Home')
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowRight')
  await page.keyboard.type('X')
  await expectDraft(page, 'b*aXb*ab*')
})

test('escaped Windows-style paths & underscores show zero drift (no inserted or dropped escapes) across edit/send', async ({
  page,
}) => {
  const sample = 'WritersStudio\\_sample\\_project, C:\\Users\\name, a_b_c, keep \\*literal\\*'
  await focusComposer(page)
  await pasteData(page, { 'text/plain': sample })
  await expectDraft(page, sample)
  const renderedMarks = await readMarkdownSummary(page)
  // Escaped '*' is literal in CommonMark (renders as '*' inside text — doc keeps the user's backslashes).
  expect(renderedMarks.emphasis).toEqual([])
  await page.keyboard.type(' end')
  await expectDraft(page, `${sample} end`)
  await sendWithEnter(page)
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentBodies())).at(-1))
    .toBe(`${sample} end`)
})

test('pasted diff hunks (+/-/@@) are stored & sent verbatim (rendering-only lists never rewrite text; no auto-continuation)', async ({
  page,
}) => {
  const diff = [
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,3 +1,3 @@',
    '- const removed = 1',
    '+ const added = 2',
    ' unchanged()',
    '@@ -9 +9 @@',
    '- tail',
    '+ tail2',
  ].join('\n')
  await focusComposer(page)
  await pasteData(page, { 'text/plain': diff })
  await expectDraft(page, diff)
  // Purely visual rendering of `- `/`+ ` leading lines is fine (bullet widget); DOM never mutates source.
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('note')
  await expectDraft(page, `${diff}\nnote`)
  await sendWithEnter(page)
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentBodies())).at(-1))
    .toBe(`${diff}\nnote`)
})

test('draft byte-stability across unkeyed chat switches (mid-typing/mention/voice), StrictMode remount, and reload', async ({
  page,
}) => {
  const tricky = [
    'a_b_c WritersStudio\\_sample\\_project C:\\Users\\name',
    'b*ab*ab*',
    '**中文加粗。**后续文字 *斜体* ***粗斜体*** ~~删~~ `inline`',
    '+ added',
    '- removed',
    '@@ -1 +1 @@',
    '[wiki](https://en.wikipedia.org/wiki/Foo_(bar)) and https://example.com/a_(b)',
    '```',
    'langless()',
    '```',
    `run \`cmd ${'y'.repeat(500)}\``,
    '# Title',
    '- [ ] todo',
    '> quote',
    'end draft',
  ].join('\n')
  await focusComposer(page)
  await pasteData(page, { 'text/plain': tricky })
  // Real @-mention chip inserted through the popup (keyboard).
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('ask @rou')
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  await page.keyboard.press('Enter')
  const fullDraft = `${tricky}\nask @[node:n-router "router-worker"] `
  await expectDraft(page, fullDraft)
  await page.keyboard.type('live')

  // Switch away and back (same mounted composer, as ChatView does) with pending mention popup open.
  await page.keyboard.type(' @be')
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  const withPopupDraft = `${fullDraft}live @be`
  await page.getByTestId('switch-n-beta').click()
  await focusComposer(page)
  await typeSource(page, 'beta side\\_note a_b')
  await page.getByTestId('switch-n-alpha').click()
  await expectDraft(page, withPopupDraft)
  expect(await draftOf(page)).toBe(withPopupDraft)
  // StrictMode double-invoked mount/unmount round-trip via remount. CM6 mounts viewport DOM for the
  // visible window, so bring the tail into view via a real scroll before asserting the chip widget.
  await page.getByTestId('remount-editor').click()
  await expectDraft(page, withPopupDraft)
  await editorRootScrollToEnd(page)
  await expect(editorOf(page).getByTestId('composer-chip')).toHaveCount(1)
  // Voice preview open during a switch stays out of the draft and does not clobber content.
  await focusComposer(page)
  await callHarness(page, (api) => api.voice.setPreview('provisional', true))
  await page.getByTestId('switch-n-beta').click()
  await page.getByTestId('switch-n-alpha').click()
  await expectDraft(page, withPopupDraft)
  await callHarness(page, (api) => api.voice.clearPreview())

  // Close the popup cleanly and confirm byte-stability on browser reload (real store persistence).
  await focusComposer(page)
  await page.keyboard.press('Escape')
  await expectDraft(page, withPopupDraft)
  await page.reload()
  await expect(editorOf(page)).toBeVisible()
  await expect.poll(() => draftOf(page)).toBe(withPopupDraft)
  expect(withPopupDraft).toContain('\\_sample\\_')
  const loaded = await draftOf(page)
  expect(loaded).not.toContain('\\\\_')
  expect(loaded.match(/\\_/g)?.length).toBe(withPopupDraft.match(/\\_/g)?.length)
  await focusComposer(page)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await typeSource(page, 'retyped ok')
  await sendWithEnter(page)
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentBodies())).at(-1))
    .toBe('retyped ok')
})

test('plain-text paste safety (HTML stripped/CRLF normalized/no script), paste over chip selection, image-paste attachment flow, and send-now flag', async ({
  page,
}) => {
  await focusComposer(page)
  await pasteData(page, {
    'text/plain': 'line1\r\nline2\r<b>tag</b>',
    'text/html':
      '<b>bold</b><img src=x onerror="window.__composerXss=1"><script>window.__composerXss=2</script>',
  })
  await expectDraft(page, 'line1\nline2\n<b>tag</b>')
  expect(
    await page.evaluate(
      () => (window as unknown as { __composerXss?: number }).__composerXss ?? null
    )
  ).toBeNull()

  // Insert chip via popup (clean @query at caret), add trailing text, then drag-select spanning the
  // chip with a real mouse and paste plain text over it (also exercises selection expansion).
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await page.keyboard.type('a @beta')
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await expectDraft(page, 'a @[node:n-beta "beta-worker"] ')
  await page.keyboard.type('b')
  const chipBox = await page.getByTestId('composer-chip').boundingBox()
  expect(chipBox).not.toBeNull()
  const box = chipBox!
  // Start the drag on surrounding text left of the chip (chip clicks intentionally snap caret out)
  // and sweep across the chip to the right edge.
  await page.mouse.move(box.x - 3, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width + 3, box.y + box.height / 2, { steps: 6 })
  await page.mouse.up()
  await pasteData(page, { 'text/plain': 'PASTED' })
  const afterPasteOver = await draftOf(page)
  expect(afterPasteOver.startsWith('a')).toBe(true)
  expect(afterPasteOver).toContain('PASTED')
  expect(afterPasteOver).not.toContain('@[node:n-beta')
  expect(afterPasteOver.endsWith('b')).toBe(true)
  expect(afterPasteOver).not.toContain('\uFEFF')

  // Image paste routes to attachment capture (composer text unchanged) and sends image path reference.
  await callHarness(page, (api) => {
    api.seedDraft('')
    api.setPasteImage(true)
  })
  await focusComposer(page)
  await pasteData(page, {}, true)
  await expect.poll(() => callHarness(page, (api) => api.storeAttachments().length)).toBe(1)
  await expectDraft(page, '')
  await page.keyboard.type('look ')
  await sendWithEnter(page)
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentBodies())).at(-1))
    .toBe('look\n\n图片 1: /tmp/composer-e2e-clipboard-1.png')

  // Cmd/Ctrl+Enter sends interrupt:true (send-now) without modifying bytes; plain Enter does not.
  await focusComposer(page)
  await typeSource(page, 'urgent **b** a_b')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentInputs())).at(-1)?.interrupt)
    .toBe(true)
  expect((await callHarness(page, (api) => api.sentInputs())).at(-1)?.body).toBe('urgent **b** a_b')
  await focusComposer(page)
  await typeSource(page, 'plain send')
  await sendWithEnter(page)
  expect((await callHarness(page, (api) => api.sentInputs())).at(-1)?.interrupt).toBe(false)
})

test('caret & render fidelity across consecutive Shift+Enter edits after chips and constructs', async ({
  page,
}) => {
  await focusComposer(page)
  await page.keyboard.type('see @beta')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await page.keyboard.press('Shift+Enter')
  await typeSource(page, '**b**\nnext')
  await expect(page.getByTestId('chat-mention-popup')).toHaveCount(0)
  const d = await draftOf(page)
  expect(d).toBe('see @[node:n-beta "beta-worker"] \n**b**\nnext')
  expect(d).not.toContain('\uFEFF')
  await sendWithEnter(page)
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentBodies())).at(-1))
    .toBe('see @[node:n-beta "beta-worker"] \n**b**\nnext')
})
