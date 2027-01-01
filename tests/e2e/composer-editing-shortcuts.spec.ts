import { expect, test } from '@playwright/test'
import {
  callHarness,
  draftOf,
  editorOf,
  elementBox,
  expectDraft,
  focusComposer,
  openHarness,
  paintedCursorRect,
  pasteData,
  sendWithEnter,
  typeSource,
} from './helpers.ts'

const dispatchClipboard = (page: import('@playwright/test').Page, type: 'copy' | 'cut') =>
  editorOf(page).evaluate((el, kind) => {
    const dt = new DataTransfer()
    el.focus()
    el.dispatchEvent(
      new ClipboardEvent(kind, { clipboardData: dt, bubbles: true, cancelable: true })
    )
    const out: Record<string, string> = {}
    for (const t of Array.from(dt.types)) out[t] = dt.getData(t)
    return out
  }, type)

test.beforeEach(async ({ page }) => {
  await openHarness(page)
})

test('chips: atomic arrow stepping, delete/cut/copy round-trip (private MIME + chip HTML), hover preview', async ({
  page,
}) => {
  await focusComposer(page)
  await page.keyboard.type('ping @beta')
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await page.keyboard.type('ok')
  const chipToken = '@[node:n-beta "beta-worker"]'
  const doc = `ping ${chipToken} ok`
  await expectDraft(page, doc)
  expect(doc).not.toContain('﻿')

  // ArrowLeft/Right repeatedly across the chip: caret never enters the chip island, never stuck.
  await page.keyboard.press('End')
  const everInChip: boolean[] = []
  const rects: Array<string | null> = []
  for (let i = 0; i < doc.length + 2; i += 1) {
    const before = await paintedCursorRect(page)
    await page.keyboard.press('ArrowLeft')
    const after = await paintedCursorRect(page)
    rects.push(after ? `${Math.round(after.left)},${Math.round(after.top)}` : null)
    everInChip.push(
      await editorOf(page).evaluate(() => {
        const n = getSelection()?.anchorNode ?? null
        const el = n ? (n.nodeType === Node.TEXT_NODE ? n.parentElement : (n as Element)) : null
        return Boolean(el?.closest?.('[data-as-ref]'))
      })
    )
    void before
  }
  expect(everInChip.every((v) => !v)).toBe(true)
  await page.keyboard.press('Home')
  for (let i = 0; i < doc.length + 2; i += 1) await page.keyboard.press('ArrowRight')
  // Real click on the chip snaps the caret outside it (never inside) and keeps editor focused.
  const box = await elementBox(page.getByTestId('composer-chip'))
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  expect(
    await editorOf(page).evaluate(() => {
      const n = getSelection()?.anchorNode ?? null
      const el = n ? (n.nodeType === Node.TEXT_NODE ? n.parentElement : (n as Element)) : null
      return Boolean(el?.closest?.('[data-as-ref]'))
    })
  ).toBe(false)

  // Real hover shows the chip preview tooltip; leaving dismisses it.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await expect(page.getByTestId('composer-chip-preview')).toBeVisible()
  await page.mouse.move(2, 2)
  await expect(page.getByTestId('composer-chip-preview')).toHaveCount(0)

  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Shift+ArrowLeft')
  const copied = await dispatchClipboard(page, 'copy')
  expect(copied['text/plain']).toBe('ping @beta-worker')
  expect(copied['application/x-agent-studio-refs']).toContain('n-beta')

  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Shift+ArrowLeft')
  const cut = await dispatchClipboard(page, 'cut')
  expect(cut).toEqual(copied)
  await expectDraft(page, ' ok')
  await page.keyboard.press('ControlOrMeta+z')
  await expectDraft(page, doc)

  // Paste private MIME (holding the copied "ping <chip>" selection) into an empty composer: full
  // segments + chip restored verbatim, undoable as one unit.
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await pasteData(page, {
    'application/x-agent-studio-refs': copied['application/x-agent-studio-refs']!,
    'text/plain': '',
  })
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await expectDraft(page, `ping ${chipToken}`)
  await page.keyboard.press('ControlOrMeta+z')
  await expectDraft(page, '')

  // Own-chip HTML fallback (no private MIME) also restores text + chip; external HTML stays plain.
  const html = copied['text/html']!
  expect(html).toContain('data-as-ref')
  await pasteData(page, { 'text/html': html })
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await expectDraft(page, `ping ${chipToken}`)
  await page.keyboard.press('End')
  await pasteData(page, { 'text/plain': 'x', 'text/html': '<b>y</b>' })
  expect((await draftOf(page)).endsWith('x')).toBe(true)
})

test('plain @name paste stays literal until Enter confirms a matching reference', async ({
  page,
}) => {
  await focusComposer(page)
  const plain = '请 @beta-worker'
  await pasteData(page, { 'text/plain': plain })
  await expectDraft(page, plain)
  await expect(page.getByTestId('composer-chip')).toHaveCount(0)
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  await page.keyboard.press('Enter')
  const wire = '请 @[node:n-beta "beta-worker"]'
  await expectDraft(page, `${wire} `)
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  expect(await callHarness(page, (api) => api.sentBodies())).toEqual([])
  await sendWithEnter(page)
  await expect.poll(() => callHarness(page, (api) => api.sentBodies())).toEqual([wire])
})

test('copy uses current labels for plain text and keeps chip identity and blank lines in Studio', async ({
  page,
}) => {
  const wire = '\n@[node:n-beta "old"]\n\n@[file:"src/main.ts"] @[folder:"src/ui"] @[图片 2]\n'
  const plain = '\n@beta-worker\n\n@main.ts @ui @图片 2\n'
  await focusComposer(page)
  await pasteData(page, { 'text/plain': wire })
  await page.keyboard.press('ControlOrMeta+a')
  const data = await dispatchClipboard(page, 'copy')
  expect(data['text/plain']).toBe(plain)
  const html = data['text/html']!
  const wrapped = `<body><!--StartFragment-->${html.replaceAll('</div><div>', '</div>\r\n<div>')}<!--EndFragment--></body>`
  for (const formats of [
    data,
    { 'text/html': html, 'text/plain': plain },
    { 'text/html': wrapped },
  ]) {
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await pasteData(page, formats)
    await expectDraft(page, wire)
    await expect(page.getByTestId('composer-chip')).toHaveCount(4)
  }
  await page.keyboard.press('ControlOrMeta+a')
  await pasteData(page, { 'text/plain': plain })
  await expectDraft(page, plain)
  await expect(page.getByTestId('composer-chip')).toHaveCount(0)
})

test('chip atomic Backspace/Delete from boundaries (one undo restores) and mention keyboard navigation (wrap/Tab/Shift+Tab/Esc)', async ({
  page,
}) => {
  await focusComposer(page)
  await page.keyboard.type('hi @beta')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  // Caret sits right after the chip's inserted trailing space; ArrowLeft lands at chip end.
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Backspace')
  await expect(page.getByTestId('composer-chip')).toHaveCount(0)
  await expectDraft(page, 'hi  ')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  // Place caret left of chip from line start (step over 'hi ' = 3 chars) and Delete removes it whole.
  await page.keyboard.press('Home')
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Delete')
  await expect(page.getByTestId('composer-chip')).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)

  // Popup navigation: ArrowDown/Up wrap; Shift+Tab never selects/inserts (returns control to native
  // browser tab handling, matching prior behavior — so re-focus afterwards before testing Tab select).
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await page.keyboard.type('@')
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByTestId('composer-chip')).toHaveCount(0)
  expect((await draftOf(page)).includes('\n')).toBe(false)
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await page.keyboard.type('@ro')
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('composer-chip')).toHaveCount(1)
  await expectDraft(page, '@[node:n-router "router-worker"] ')
})

test('send/shortcut rules: empty Enter no-op, Alt+Enter ignored, Esc picker-close before interrupt (and interrupt outside chat or idle never fires), send-now, interaction gate', async ({
  page,
}) => {
  await focusComposer(page)
  await page.keyboard.press('Enter')
  await page.keyboard.type('   ')
  await page.keyboard.press('Enter')
  expect((await callHarness(page, (api) => api.sentBodies())).length).toBe(0)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await expectDraft(page, '')
  await page.keyboard.press('Alt+Enter')
  expect((await callHarness(page, (api) => api.sentBodies())).length).toBe(0)
  await expectDraft(page, '')

  // Running node + empty draft -> primary action interrupts the node (no send).
  await page.getByTestId('composer-primary-action').click()
  await expect.poll(() => callHarness(page, (api) => api.interrupts().length)).toBe(1)
  expect((await callHarness(page, (api) => api.sentBodies())).length).toBe(0)
  await callHarness(page, (api) => api.clearInterrupts())

  // Esc with open mention popup closes popup first (no interrupt); next Esc (chat focused) interrupts.
  await focusComposer(page)
  await page.keyboard.type('see @be')
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('chat-mention-popup')).toHaveCount(0)
  expect((await callHarness(page, (api) => api.interrupts())).length).toBe(0)
  await page.keyboard.press('Escape')
  await expect.poll(() => callHarness(page, (api) => api.interrupts().length)).toBe(1)
  expect((await callHarness(page, (api) => api.interrupts()))[0]?.nodeId).toBe('n-alpha')

  // Esc does not interrupt when node is idle, interaction is pending, or focus left the chat root.
  await callHarness(page, (api) => api.clearInterrupts())
  await page.getByTestId('toggle-status').click()
  await focusComposer(page)
  await page.keyboard.press('Escape')
  expect((await callHarness(page, (api) => api.interrupts())).length).toBe(0)
  await page.getByTestId('toggle-status').click()
  await page.getByTestId('switch-n-alpha').click()
  await page.keyboard.press('Escape')
  expect((await callHarness(page, (api) => api.interrupts())).length).toBe(0)

  // Interaction-pending (read-only composer): typing blocked, send blocked, Esc does not interrupt.
  await page.getByTestId('toggle-interaction').click()
  await expect(editorRootAttr(page, 'data-readonly')).resolves.toBe('true')
  await focusComposer(page)
  await page.keyboard.type('nope')
  await expectDraft(page, 'see @be')
  await page.keyboard.press('Escape')
  expect((await callHarness(page, (api) => api.interrupts())).length).toBe(0)
  await page.getByTestId('toggle-interaction').click()

  // Send-now shortcut sends interrupt:true verbatim.
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await typeSource(page, 'rush **now**')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentInputs())).at(-1)?.interrupt)
    .toBe(true)
})

const editorRootAttr = (page: import('@playwright/test').Page, attr: string) =>
  page.locator('.as-composer-editor').getAttribute(attr)

test('#12 Zap steer (queued echo) & #15 interrupt-pending action (pending_sync echo) remain intact; no duplicate bubbles', async ({
  page,
}) => {
  await focusComposer(page)
  // Delivered echo (pending_sync): distinct stop button, never re-sends, single bubble.
  await typeSource(page, 'already queued inside cli')
  await sendWithEnter(page)
  await expect(page.getByTestId('echo-interrupt-pending')).toHaveCount(1)
  await expect(page.getByTestId('echo-steer-queued')).toHaveCount(0)
  const bubblesBefore = await page.locator('[data-chat-prompt-style]').count()
  const sentBefore = (await callHarness(page, (api) => api.sentBodies())).length
  await callHarness(page, (api) => api.setInterruptOutcome('interrupted'))
  await page.getByTestId('echo-interrupt-pending').click()
  await expect.poll(() => callHarness(page, (api) => api.interrupts().length)).toBe(1)
  expect((await callHarness(page, (api) => api.sentBodies())).length).toBe(sentBefore)
  expect(await page.locator('[data-chat-prompt-style]').count()).toBe(bubblesBefore)

  // Studio-queued echo (preempted with message_id): Zap steer promotes once and settles.
  await callHarness(page, (api) => api.setDelivery('queued_preempted'))
  await focusComposer(page)
  await typeSource(page, 'hold **bold** a_b')
  await sendWithEnter(page)
  await expect(page.getByTestId('echo-steer-queued')).toHaveCount(1)
  await page.getByTestId('echo-steer-queued').click()
  await expect.poll(() => callHarness(page, (api) => api.steerCalls().length)).toBe(1)
  await expect(page.getByTestId('echo-steer-queued')).toHaveCount(0)
  expect(await page.locator('[data-chat-prompt-style]').count()).toBe(bubblesBefore + 1)
  await expectDraft(page, '')
})

test('G1–G8 residuals: caret after Shift+Enter lands in text flow, inline styles never leak on join, multi-line highlight/render spans all lines', async ({
  page,
}) => {
  await focusComposer(page)
  await typeSource(page, '1. first\n2. second\n3. third')
  expect(await editorOf(page).innerText()).toContain('2. second')
  await page.keyboard.type('!')
  await expectDraft(page, '1. first\n2. second\n3. third!')
  // Join lines (Home + Backspace on line 2) never leaks engine style spans into the DOM.
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Home')
  await page.keyboard.press('Backspace')
  const leaked = await editorOf(page).evaluate((el) =>
    Array.from(el.querySelectorAll('span[style]')).some((sp) =>
      /tap-highlight|font-family/i.test(sp.getAttribute('style') ?? '')
    )
  )
  expect(leaked).toBe(false)
  await expectDraft(page, '1. first2. second\n3. third!')
})
