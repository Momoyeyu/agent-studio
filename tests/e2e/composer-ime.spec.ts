import { expect, test } from '@playwright/test'
import {
  callHarness,
  clickAtTextOffset,
  draftOf,
  editorOf,
  expectDraft,
  focusComposer,
  openHarness,
  pasteData,
  readMarkdownSummary,
  typeSource,
} from './helpers.ts'

const chromiumImeOnly = (projectName: string) => {
  test.skip(projectName !== 'chromium', 'Composition injection requires Chromium CDP')
}

const commitComposition = async (
  page: import('@playwright/test').Page,
  preedit: string,
  committed: string
) => {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Input.imeSetComposition', {
      text: preedit,
      selectionStart: preedit.length,
      selectionEnd: preedit.length,
    })
    await cdp.send('Input.insertText', { text: committed })
  } finally {
    await cdp.detach()
  }
}

test.beforeEach(async ({ page }) => {
  await openHarness(page)
})

test('a native text commit without compositionend resumes preview and Enter', async ({ page }) => {
  await page.clock.install()
  await focusComposer(page)
  await editorOf(page).evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  })
  const draft = '输入 **中文** 结束'
  await page.keyboard.insertText(draft)
  await expectDraft(page, draft)
  await expect(editorOf(page).locator('.as-md-strong')).toHaveText('中文')
  expect(await callHarness(page, (api) => api.sentBodies())).toEqual([])
  await page.clock.runFor(150)
  await page.keyboard.type(' ok')
  await page.keyboard.press('Enter')
  await expect.poll(() => callHarness(page, (api) => api.sentBodies())).toEqual([`${draft} ok`])
})

test('CDP IME composition commits cleanly in lists/headings/CJK bold with decoration recovery', async ({
  page,
}, testInfo) => {
  chromiumImeOnly(testInfo.project.name)
  await focusComposer(page)
  await page.keyboard.type('1. ')
  await commitComposition(page, 'ni', '你好')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('2. ')
  await commitComposition(page, 'shi', '世界')
  await page.keyboard.type('X')
  await expectDraft(page, '1. 你好\n2. 世界X')

  // Bold via IME composition between typed markers: decorations recover after composition ends.
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await page.keyboard.type('**')
  await commitComposition(page, 'jia', '加粗。')
  await page.keyboard.type('** 后续')
  const doc = '**加粗。** 后续'
  await expectDraft(page, doc)
  await expect
    .poll(async () => (await readMarkdownSummary(page)).strong.some((x) => x.text.includes('加粗')))
    .toBe(true)

  // Composition mid-decorated construct (caret clicked into bold text) stays verbatim & intact.
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await pasteData(page, { 'text/plain': '前缀 **bold** 后缀' })
  await clickAtTextOffset(page, 'bold', 0.5)
  await commitComposition(page, 'ke', '可')
  const edited = await draftOf(page)
  expect(edited.startsWith('前缀 **b')).toBe(true)
  expect(edited.endsWith('ld** 后缀')).toBe(true)
  expect(edited).toContain('可')
  await expect
    .poll(async () => (await readMarkdownSummary(page)).strong.length)
    .toBeGreaterThanOrEqual(1)

  // Heading via IME (no heading marker dropped; hierarchy styling applies).
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await page.keyboard.type('## ')
  await commitComposition(page, 'biao', '标题')
  await expectDraft(page, '## 标题')
  await expect.poll(() => editorOf(page).locator('.as-md-h2').count()).toBe(1)
})

test('CDP IME composition beside reference chips keeps chips atomic/intact and draft byte-exact on switch mid-composition', async ({
  page,
}, testInfo) => {
  chromiumImeOnly(testInfo.project.name)
  await focusComposer(page)
  await page.keyboard.type('@beta')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await commitComposition(page, 'zai', '在旁边')
  await expectDraft(page, '@[node:n-beta "beta-worker"] 在旁边')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)

  await page.keyboard.press('Home')
  await commitComposition(page, 'qian', '前面')
  await expectDraft(page, '前面@[node:n-beta "beta-worker"] 在旁边')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)

  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await typeSource(page, 'main draft a_b\\_c ')
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Input.imeSetComposition', { text: 'shi', selectionStart: 3, selectionEnd: 3 })
    await page.getByTestId('switch-n-beta').click()
    await page.getByTestId('switch-n-alpha').click()
    await expect.poll(async () => (await draftOf(page)).startsWith('main draft a_b\\_c')).toBe(true)
    expect(await draftOf(page)).not.toContain('世界')
  } finally {
    await cdp.detach()
  }
})

test('CDP IME: Enter while composing never sends (documented CDP artifact observed; imefix OFF), Esc rules hold', async ({
  page,
}, testInfo) => {
  chromiumImeOnly(testInfo.project.name)
  testInfo.annotations.push({
    type: 'note',
    description:
      'CDP Enter-during-composition is a synthetic-input artifact (observed stray line break(s) possible; never sends); gated prevention probe stays OFF until validated with real OS IME.',
  })
  await focusComposer(page)
  await page.keyboard.type('go ')
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Input.imeSetComposition', { text: 'hao', selectionStart: 3, selectionEnd: 3 })
    await page.keyboard.press('Enter')
    expect((await callHarness(page, (api) => api.sentBodies())).length).toBe(0)
    await cdp.send('Input.insertText', { text: '好' })
    // Escape while composing must not interrupt the running agent; after commit + grace, Esc interrupts.
    await callHarness(page, (api) => api.clearInterrupts())
    await cdp.send('Input.imeSetComposition', { text: 'zai', selectionStart: 3, selectionEnd: 3 })
    await page.keyboard.press('Escape')
    expect((await callHarness(page, (api) => api.interrupts())).length).toBe(0)
    await cdp.send('Input.insertText', { text: '在' })
    expect((await draftOf(page)).includes('好')).toBe(true)
    await page.clock.install()
    await page.clock.runFor(200)
    await page.keyboard.press('Escape')
    await expect.poll(() => callHarness(page, (api) => api.interrupts().length)).toBe(1)
  } finally {
    await cdp.detach()
  }
})

test('cross-engine guard: late compositionend without active composition leaves Enter sendable (no re-arm), and normal paste/type flow stays clean', async ({
  page,
}) => {
  // Dispatching a stray compositionend (no active composition) must not swallow the next Enter.
  await focusComposer(page)
  await editorOf(page).evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionend', { data: '好', bubbles: true }))
  })
  await typeSource(page, 'sendable a_b')
  await page.keyboard.press('Enter')
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentBodies())).at(-1))
    .toBe('sendable a_b')
})
