import { expect, test } from '@playwright/test'
import {
  callHarness,
  draftOf,
  editorOf,
  expectDraft,
  focusComposer,
  openHarness,
  sendWithEnter,
  typeSource,
} from './helpers.ts'

// Empty-state batch insertion order (#34). Real keyboard typing only — NO paste seeding and NO
// sleeps/artificial delays/throttling in typing-order assertions.
// Honest scope note: Playwright's batch `keyboard.type` delivers CJK characters to WebKit as
// keydown-less `insertText` events (no composition events); real OS IME composition is a distinct
// input chain and has NOT been shown broken (packaged real-app verification planned; Windows
// WebView2 unverified). Composition neutrality is pinned by unit guard tests
// (composer-caret-anchor.test.ts) and the Chromium CDP IME suite (WebKit CDP IME skipped — no API).

// Read-only observation of DOM caret anchors on beforeinput (product assertions stay behavioral).
const observeInsertCarets = (page: import('@playwright/test').Page) =>
  editorOf(page).evaluate((el) => {
    const entries: string[] = []
    const w = window as unknown as { __insertCaretObs: string[] }
    w.__insertCaretObs = entries
    el.addEventListener(
      'beforeinput',
      (e) => {
        const ie = e as InputEvent
        if (ie.inputType !== 'insertText') return
        const sel = document.getSelection()
        const node = sel?.anchorNode ?? null
        const kind = node?.nodeType === Node.TEXT_NODE ? '#text' : node?.nodeName
        const lineChildren = el.querySelector('.cm-line')?.childNodes.length ?? 0
        entries.push(`${ie.data}@${kind}(${sel?.anchorOffset ?? -1})[kids=${lineChildren}]`)
      },
      true
    )
  })

const readInsertCaretObs = (page: import('@playwright/test').Page) =>
  page.evaluate(() => (window as unknown as { __insertCaretObs?: string[] }).__insertCaretObs ?? [])

const typeBatch = async (page: import('@playwright/test').Page, text: string) => {
  await page.keyboard.type(text)
  await expectDraft(page, text)
}

test.beforeEach(async ({ page }, testInfo) => {
  await openHarness(page)
  testInfo.annotations.push({
    type: 'note',
    description:
      'Synthetic keydown-less batch insertText (distinct from OS IME composition; real-app exposure requires packaged verification).',
  })
})

test('fresh empty composer batch insertion keeps exact CJK-first order across variants (#34)', async ({
  page,
}, testInfo) => {
  await observeInsertCarets(page)
  const variants = ['草稿 ', '中文，标点。 空格', '一二三四', '测试输入abc', '　前后 空格']
  const seen: string[] = []
  for (let i = 0; i < variants.length; i += 1) {
    const sample = variants[i] ?? ''
    await focusComposer(page)
    await expect(editorOf(page).locator('.cm-placeholder')).toHaveCount(1)
    // Exact stored draft text (leading/trailing whitespace preserved in the draft; send trims outer spaces).
    await typeBatch(page, sample)
    seen.push(...(await readInsertCaretObs(page)).slice(-sample.length))
    // Appending one more character lands at the end of the batch (caret order intact).
    await page.keyboard.type('!')
    await expectDraft(page, `${sample}!`)
    // Real keyboard clear-all returns to the empty placeholder state for the next variant (#14).
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await expectDraft(page, '')
  }
  // Multi-line batch typing (Shift+Enter between lines) preserves line order too.
  await focusComposer(page)
  await typeSource(page, '首行草稿\n第二段中文')
  await expectDraft(page, '首行草稿\n第二段中文')
  testInfo.annotations.push({
    type: 'beforeinput-caret-observation',
    description: seen.slice(0, 12).join(' '),
  })
})

test('post-send empty composer keeps CJK-first batch insertion order (8 deterministic cycles) (#34)', async ({
  page,
}) => {
  const cycles = 8
  for (let i = 0; i < cycles; i += 1) {
    const sample = `草稿${i}号，测试${i}完成`
    await focusComposer(page)
    await expectDraft(page, '')
    await typeBatch(page, sample)
    await sendWithEnter(page)
    await expectDraft(page, '')
    await expect(editorOf(page).locator('.cm-placeholder')).toHaveCount(1)
  }
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentBodies())).length)
    .toBe(cycles)
  const sent = await callHarness(page, (api) => api.sentBodies())
  expect(sent).toEqual(Array.from({ length: cycles }, (_, i) => `草稿${i}号，测试${i}完成`))
})

test('post-clear-all (and external draft reset) keeps CJK-first batch insertion order (#34)', async ({
  page,
}) => {
  // Each cycle starts from an empty draft (fresh page at i=0; end-of-cycle clear leaves it empty).
  const cycles = 8
  const clearAll = async () => {
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await expectDraft(page, '')
  }
  for (let i = 0; i < cycles; i += 1) {
    await focusComposer(page)
    await expectDraft(page, '')
    await typeBatch(page, `清空前的内容${i}`)
    await clearAll()
    await focusComposer(page)
    await typeBatch(page, `草稿${i} 测试${i}号`)
    await clearAll()
    await focusComposer(page)
    await typeBatch(page, `再清空草稿${i}。`)
    await clearAll()
  }
  // External draft resets to empty (same empty->text transition path as the original repro loop).
  for (let i = 0; i < 6; i += 1) {
    await callHarness(page, (api) => api.seedDraft(''))
    await expectDraft(page, '')
    await focusComposer(page)
    await typeBatch(page, `重置后草稿${i}，测试完成`)
  }
})

test('controls stay clean (per-char, ASCII-first, existing text, chip-adjacent) + empty-state refocus order (#34)', async ({
  page,
}) => {
  // Per-char control (IPC/frame gaps between characters).
  await focusComposer(page)
  for (const ch of ['草', '稿', ' ', '好']) await page.keyboard.type(ch)
  await expectDraft(page, '草稿 好')

  // ASCII-first batch control.
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await focusComposer(page)
  await typeBatch(page, 'a草稿 测试')

  // Existing text (append + mid-text batch CJK insert) control.
  await page.keyboard.press('End')
  await page.keyboard.type(' 末尾')
  await expectDraft(page, 'a草稿 测试 末尾')
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.type('中间')
  await expectDraft(page, 'a中间草稿 测试 末尾')

  // Chip-adjacent control (real @-mention popup insertion; chip remains intact & atomic).
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await focusComposer(page)
  await page.keyboard.type('@beta')
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await page.keyboard.type('草稿 ')
  const afterChip = await draftOf(page)
  expect(afterChip).toBe('@[node:n-beta "beta-worker"] 草稿 ')
  await page.keyboard.press('Home')
  await page.keyboard.type('前')
  expect(await draftOf(page)).toBe(`前${afterChip}`)
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)

  // Explicit blur + refocus click into the empty composer (empty-state batch order check).
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await expectDraft(page, '')
  await page.getByTestId('remount-editor').focus()
  await focusComposer(page)
  await typeBatch(page, '重聚焦后的草稿 ')
})
