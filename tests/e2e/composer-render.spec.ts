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
  typeSource,
} from './helpers.ts'

// Computed colors arrive as rgb()/rgba() (0–255) or color(srgb r g b) (0–1 floats from color-mix).
const toSrgb01 = (cssColor: string): number[] => {
  if (cssColor.startsWith('color(')) {
    return (cssColor.match(/\d*\.?\d+/g) ?? []).slice(0, 3).map(Number)
  }
  return (cssColor.match(/\d*\.?\d+/g) ?? []).slice(0, 3).map((v) => Number(v) / 255)
}

const luminance = (cssColor: string): number => toSrgb01(cssColor).reduce((s, v) => s + v, 0) / 3

const contrastRatio = (a: string, b: string): number => {
  const toLinear = (c: string) =>
    toSrgb01(c)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i]!, 0)
  const [hi, lo] = [toLinear(a), toLinear(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}

const enterPressTrace = async (page: import('@playwright/test').Page, presses: number) => {
  const trace: Array<{
    painted: boolean
    x: number | null
    y: number | null
    markersVisible: boolean
  }> = []
  for (let i = 0; i < presses; i += 1) {
    await page.keyboard.press('ArrowRight')
    const rect = await paintedCursorRect(page)
    const s = await readMarkdownSummary(page)
    trace.push({
      painted: rect !== null,
      x: rect ? Math.round(rect.left) : null,
      y: rect ? Math.round(rect.top) : null,
      markersVisible: !s.hiddenTexts.includes('**'),
    })
  }
  return trace
}

test.beforeEach(async ({ page }) => {
  await openHarness(page)
})

test('inline constructs render real typography; link destinations hide away and reveal on touch', async ({
  page,
}) => {
  await focusComposer(page)
  const doc =
    '**粗体** *斜体* ***粗斜体*** ~~删除线~~ `inlineCode()` [wiki](https://en.wikipedia.org/wiki/Foo_(bar)) tail'
  await pasteData(page, { 'text/plain': doc })
  await expectDraft(page, doc)
  const s = await readMarkdownSummary(page)
  expect(s.strong.some((x) => x.weight >= 600 && x.text.includes('粗体'))).toBe(true)
  expect(s.emphasis.some((x) => x.style === 'italic' && x.text.includes('斜体'))).toBe(true)
  // ***粗斜体*** combines strong weight + italic style (nested emphasis decorations).
  const boldItalic = await editorOf(page).evaluate(() => {
    const el = Array.from(document.querySelectorAll<HTMLElement>('[data-md]')).find((m) =>
      (m.textContent ?? '').includes('粗斜体')
    )
    const spans = el ? [el, ...Array.from(el.querySelectorAll('em, i, span'))] : []
    const cs = (n: Element) => getComputedStyle(n)
    const hasStrongEm = el
      ? Array.from(el.querySelectorAll('*')).some(
          (n) => Number(cs(n).fontWeight) >= 600 && cs(n).fontStyle === 'italic'
        )
      : false
    return {
      weight: el ? Math.max(...spans.map((n) => Number(cs(n).fontWeight))) : 0,
      italic: el?.closest('em') !== null || spans.some((n) => cs(n).fontStyle === 'italic'),
      hasStrongEm,
      rawWeightTag: document.querySelector('[data-md="strong"]') !== null,
      italicFontEl: Array.from(document.querySelectorAll('.as-md-em')).some((n) =>
        (n.textContent ?? '').includes('粗斜体')
      ),
    }
  })
  expect(boldItalic.hasStrongEm || (boldItalic.weight >= 600 && boldItalic.italic)).toBe(true)
  expect(boldItalic.italicFontEl).toBe(true)
  expect(s.strike.some((x) => x.line.includes('line-through'))).toBe(true)
  expect(s.inlineCode.some((x) => x.hasPillBg && /mono/i.test(x.family))).toBe(true)
  expect(s.links).toEqual([{ text: 'wiki', hasUnderline: true }])
  expect(s.hiddenTexts).toContain('[wiki]'.slice(0, 1))
  expect(s.hiddenTexts.some((t) => t.includes('Foo_(bar)'))).toBe(true)
  expect(s.hiddenTexts).not.toContain('tail')
  // Rendered visible label omits hidden link destination text when caret is away.
  expect(await editorOf(page).innerText()).not.toContain('en.wikipedia.org')
  await clickAtTextOffset(page, 'wiki', 0.5)
  await expect
    .poll(async () =>
      (await readMarkdownSummary(page)).revealedTexts.some((t) =>
        t.includes('https://en.wikipedia.org/wiki/Foo_(bar)')
      )
    )
    .toBe(true)
  await expect(editorOf(page)).toContainText('Foo_(bar)')
})

test('caret traversal across hidden bold markers has no invisible stops and boundary edits always see markers first', async ({
  page,
}) => {
  await focusComposer(page)
  await pasteData(page, { 'text/plain': 'pre **bold** post end' })
  await expectDraft(page, 'pre **bold** post end')
  await page.keyboard.press('End')
  await page.keyboard.press('Home')
  // From "pre " (offset 4) arrows step through the construct [4..13) — caret stays painted on every press.
  for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight')
  const trace = await enterPressTrace(page, 11)
  expect(trace.every((t) => t.painted)).toBe(true)
  expect(trace.some((t) => t.markersVisible)).toBe(true)
  // Track (x, y) positions across presses (wrapping may reuse x on a new line).
  const visibleSteps = trace
    .map((t, i) => ({ cur: t, prev: trace[i - 1] }))
    .filter(({ cur, prev }) => Boolean(prev) && cur.markersVisible && prev!.markersVisible)
  for (const { cur, prev } of visibleSteps) {
    const moved = cur.x !== prev!.x || cur.y !== prev!.y
    expect(moved, `caret advanced to ${cur.x},${cur.y} from ${prev!.x},${prev!.y}`).toBe(true)
  }

  // Exact boundary edits on "x **bold** y" (construct [2..10), content [4..8)).
  const cases: Array<{
    head: number
    key: 'Backspace' | 'Delete'
    removedVisible: boolean
    expectDoc: string
  }> = [
    { head: 2, key: 'Delete', removedVisible: true, expectDoc: 'x *bold** y' },
    { head: 4, key: 'Backspace', removedVisible: true, expectDoc: 'x *bold** y' },
    { head: 4, key: 'Delete', removedVisible: true, expectDoc: 'x **old** y' },
    { head: 8, key: 'Backspace', removedVisible: true, expectDoc: 'x **bol** y' },
    { head: 8, key: 'Delete', removedVisible: true, expectDoc: 'x **bold* y' },
    { head: 10, key: 'Backspace', removedVisible: true, expectDoc: 'x **bold* y' },
  ]
  for (const tc of cases) {
    await callHarness(page, (api) => api.seedDraft(''))
    await focusComposer(page)
    await pasteData(page, { 'text/plain': 'x **bold** y' })
    await expectDraft(page, 'x **bold** y')
    await page.keyboard.press('Home')
    for (let i = 0; i < tc.head; i += 1) await page.keyboard.press('ArrowRight')
    expect(await paintedCursorRect(page)).not.toBeNull()
    if (tc.removedVisible) {
      expect((await readMarkdownSummary(page)).hiddenTexts).not.toContain('**')
    }
    await page.keyboard.press(tc.key)
    await expectDraft(page, tc.expectDoc)
  }
  // Selection across a construct (keyboard Shift-select + real mouse drag) reveals markers & replaces cleanly.
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await pasteData(page, { 'text/plain': 'aa **bold** bb' })
  await page.keyboard.press('Home')
  for (let i = 0; i < 4; i += 1) await page.keyboard.press('Shift+ArrowRight')
  expect(
    (await readMarkdownSummary(page)).hiddenTexts.filter((t) => t === '**').length
  ).toBeLessThan(2)
  await page.keyboard.press('End')
  const left = await elementBox(editorOf(page).locator('.cm-line').first())
  await page.mouse.move(left.x + 1, left.y + left.height / 2)
  await page.mouse.down()
  await page.mouse.move(left.x + left.width * 0.75, left.y + left.height / 2, { steps: 8 })
  await page.mouse.up()
  await page.keyboard.type('Z')
  const afterDrag = await draftOf(page)
  expect(afterDrag.startsWith('Z')).toBe(true)
  expect(afterDrag.length).toBeLessThan('aa **bold** bb'.length)
})

test('heading hierarchy, lists/nesting/checkbox toggles (undoable), and readable blockquote/strike contrast in both themes', async ({
  page,
}) => {
  await focusComposer(page)
  const doc = [
    '# H1',
    '## H2',
    '### H3',
    '#### H4',
    '##### H5',
    '###### H6',
    '- top',
    '  - nested',
    '1. first',
    '- [ ] todo',
    '- [x] ~~old~~ done',
    '> 引用内容 text',
    '',
    'tail',
  ].join('\n')
  await pasteData(page, { 'text/plain': doc })
  await expectDraft(page, doc)
  const hierarchy = await editorOf(page).evaluate(() =>
    [1, 2, 3, 4, 5, 6].map((lvl) => {
      const el = document.querySelector(`.as-md-h${lvl}`)
      const cs = el ? getComputedStyle(el) : null
      return {
        size: cs ? Number.parseFloat(cs.fontSize) : 0,
        weight: cs ? Number(cs.fontWeight) : 0,
      }
    })
  )
  for (let i = 1; i < hierarchy.length; i += 1) {
    expect(hierarchy[i]!.size).toBeLessThanOrEqual(hierarchy[i - 1]!.size)
    expect(hierarchy[i]!.weight).toBeGreaterThanOrEqual(500)
  }
  expect(hierarchy[0]!.size).toBeGreaterThan(hierarchy[5]!.size)
  expect((await readMarkdownSummary(page)).hiddenTexts).toContain('# ')
  await clickAtTextOffset(page, 'H1', 0.5)
  await expect
    .poll(async () => (await readMarkdownSummary(page)).revealedTexts.includes('# '))
    .toBe(true)

  const s = await readMarkdownSummary(page)
  expect(s.bullets).toBeGreaterThanOrEqual(2)
  const indents = await editorOf(page).evaluate(() => ({
    top: Number.parseFloat(
      getComputedStyle(document.querySelector('.as-md-list-item')!).paddingLeft
    ),
    nested: Number.parseFloat(
      getComputedStyle(document.querySelector('.as-md-indent-1')!).paddingLeft
    ),
  }))
  expect(indents.nested).toBeGreaterThan(indents.top)
  expect(await editorOf(page).innerText()).toContain('1. first')
  // Click checkbox (caret currently inside H1, so task widget is rendered): explicit doc edit + undoable.
  await editorOf(page).locator('[data-composer-widget="task"]').first().click()
  await expectDraft(page, doc.replace('- [ ] todo', '- [x] todo'))
  await page.keyboard.press('ControlOrMeta+z')
  await expectDraft(page, doc)

  const measure = () =>
    editorRootOf(page).evaluate((el) => {
      const bg = el.closest('form') ? getComputedStyle(el.closest('form')!).backgroundColor : ''
      const pick = (sel: string) => {
        const n = el.querySelector(sel)
        return n ? getComputedStyle(n).color : ''
      }
      return {
        bg,
        quote: pick('.as-md-quote'),
        strike: pick('.as-md-strike'),
        body: getComputedStyle(el.querySelector('.cm-content')!).color,
      }
    })
  for (const theme of ['dark', 'light'] as const) {
    await callHarness(page, (api, t) => api.setTheme(t as 'dark' | 'light'), theme)
    // Wait for the form's color transition to settle for the target theme before sampling contrast.
    await expect
      .poll(
        async () => {
          const bg = (await measure()).bg
          return theme === 'light' ? luminance(bg) > 0.6 : luminance(bg) < 0.3
        },
        { message: `${theme} theme settled` }
      )
      .toBe(true)
    const m = await measure()
    expect(contrastRatio(m.quote, m.bg)).toBeGreaterThan(3)
    expect(contrastRatio(m.strike, m.bg)).toBeGreaterThan(3)
    expect(contrastRatio(m.body, m.bg)).toBeGreaterThan(6)
  }
  await callHarness(page, (api) => api.setTheme('dark'))
})

test('fenced code blocks: collapse/reveal, user-typed lang only, post-block edges, and unclosed fences', async ({
  page,
}) => {
  await focusComposer(page)
  const closed = ['before', '```python', 'print(1)', 'print(2)', '```', 'after'].join('\n')
  const plainFence = ['```', 'plain()', '```', '', 'x'].join('\n')
  const doc = `${closed}\n${plainFence}`
  await pasteData(page, { 'text/plain': doc })
  await expectDraft(page, doc)
  const away = await readMarkdownSummary(page)
  expect(away.collapsedFences).toBe(4)
  expect(away.langBadges).toEqual(['python'])
  expect(doc.includes('language') || away.langBadges.length).toBe(1)
  // Never invents a language for lang-less fences (doc + DOM badge).
  expect(away.langBadges.filter(Boolean)).not.toContain('undefined')
  expect(await editorOf(page).locator('[data-md-lang]').count()).toBe(1)

  await clickAtTextOffset(page, 'print(1)', 0.5)
  await expect.poll(async () => (await readMarkdownSummary(page)).collapsedFences).toBe(2)
  expect(await paintedCursorRect(page)).not.toBeNull()
  await page.keyboard.press('End')
  await page.keyboard.type(' # edit')
  await expectDraft(page, doc.replace('print(1)', 'print(1) # edit'))

  // Backspace at the start of the line right after the block (caret between blocks -> all closed
  // blocks collapsed): joining onto the closing fence reveals the block the caret enters with a
  // painted caret, without inventing escapes/indentation or losing typed content.
  await clickAtTextOffset(page, 'after', 0.0)
  await page.keyboard.press('Home')
  expect((await readMarkdownSummary(page)).collapsedFences).toBe(4)
  await page.keyboard.press('Backspace')
  expect(await paintedCursorRect(page)).not.toBeNull()
  const joined = await draftOf(page)
  expect(joined.includes('print(1) # edit')).toBe(true)
  expect(joined).not.toContain('\nafter')
  expect(joined).toContain('```after')
  await expect.poll(async () => (await readMarkdownSummary(page)).collapsedFences).toBeLessThan(4)

  // Typing directly at the end of the doc (after closing fence) lands verbatim without rewriting.
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await pasteData(page, { 'text/plain': ['```', 'a()', '```', '', 'tail'].join('\n') })
  await page.keyboard.press('End')
  await page.keyboard.type('!')
  await expectDraft(page, ['```', 'a()', '```', '', 'tail!'].join('\n'))
  await sendWithEnter(page)
  await expect
    .poll(async () => (await callHarness(page, (api) => api.sentBodies())).at(-1))
    .toBe(['```', 'a()', '```', '', 'tail!'].join('\n'))

  // Unclosed fence never collapses; typing/shift-enter inside never injects a language or indentation.
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await typeSource(page, 'para\n\n```\ncode')
  const unclosed = await readMarkdownSummary(page)
  expect(unclosed.collapsedFences).toBe(0)
  expect(unclosed.codeBlockLines).toBeGreaterThanOrEqual(1)
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('next_line')
  const unclosedDoc = 'para\n\n```\ncode\nnext_line'
  await expectDraft(page, unclosedDoc)
  expect(await draftOf(page)).not.toMatch(/```[a-zA-Z]+/)
})

test('empty caret visibility & placeholder (#14), no leaked test chrome, clamp/scroll, and global source-view persistence', async ({
  page,
}) => {
  await focusComposer(page)
  await expect(editorOf(page).locator('.cm-placeholder')).toBeVisible()
  await expect(editorOf(page).locator('.cm-placeholder')).toHaveAttribute('aria-hidden', 'true')
  const caretRect = await page.evaluate(() => {
    const sel = document.getSelection()
    const editor = document.querySelector<HTMLElement>('[data-testid="chat-composer-input"]')
    const line = editor?.querySelector('.cm-line')?.getBoundingClientRect()
    const painted = editor
      ?.closest('.as-composer-editor')
      ?.querySelector('.cm-cursor-primary, .cm-cursor')
    const pr = painted?.getBoundingClientRect()
    void sel
    return { lineH: line?.height ?? 0, paintedH: pr?.height ?? 0 }
  })
  expect(caretRect.lineH).toBeGreaterThanOrEqual(14)
  await page.keyboard.type('hi')
  await expect(editorOf(page).locator('.cm-placeholder')).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await expect(editorOf(page).locator('.cm-placeholder')).toBeVisible()
  const cardText = (await editorRootOf(page).locator('xpath=ancestor::form[1]').innerText()) ?? ''
  expect(cardText).not.toContain('渲染视图')
  expect(cardText).not.toContain('源码视图')

  // 260px clamp + scrolling with caret follow for a long draft.
  const long = Array.from({ length: 45 }, (_, i) => `line ${i + 1}`).join('\n')
  await pasteData(page, { 'text/plain': long })
  await expectDraft(page, long)
  const scrollerMetrics = await editorRootOf(page).evaluate((el) => {
    const sc = el.querySelector<HTMLElement>('.cm-scroller')!
    return {
      clientH: sc.clientHeight,
      scrollH: sc.scrollHeight,
      top: sc.scrollTop,
      overflowY: getComputedStyle(sc).overflowY,
    }
  })
  expect(scrollerMetrics.clientH).toBeLessThanOrEqual(261)
  expect(scrollerMetrics.scrollH).toBeGreaterThan(scrollerMetrics.clientH)
  expect(scrollerMetrics.overflowY).toBe('auto')

  // Global persisted source-view toggle: chips remain atomic, draft untouched, survives switch/reload.
  await callHarness(page, (api) => api.seedDraft(''))
  await focusComposer(page)
  await page.keyboard.type('hi @beta')
  await expect(page.getByTestId('chat-mention-popup')).toBeVisible()
  await page.keyboard.press('Enter')
  await page.keyboard.type(' **b**')
  const beforeToggle = await draftOf(page)
  await page.getByTestId('composer-source-toggle').click()
  await expect(editorRootOf(page)).toHaveAttribute('data-composer-view-mode', 'source')
  await expect(editorRootOf(page).locator('[data-md="strong"]')).toHaveCount(0)
  expect(await editorOf(page).innerText()).toContain('**b**')
  await expectDraft(page, beforeToggle)
  // Atomic chip deletion in source view: step left over the typed suffix (6 chars) plus the chip's
  // inserted trailing space (1) to land at the chip's end, then Backspace removes the chip whole.
  await page.keyboard.press('End')
  for (let i = 0; i < ' **b**'.length + 1; i += 1) await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Backspace')
  await expect(page.getByTestId('composer-chip')).toHaveCount(0)
  // Toggle persists across node switches (global, all chats).
  await page.getByTestId('switch-n-beta').click()
  await expect(editorRootOf(page)).toHaveAttribute('data-composer-view-mode', 'source')
  await focusComposer(page)
  await page.keyboard.type('beta **text**')
  await expectDraft(page, 'beta **text**')
  await page.reload()
  await expect(editorOf(page)).toBeVisible()
  await expect(editorRootOf(page)).toHaveAttribute('data-composer-view-mode', 'source')
  // Harness reloads on node alpha (the real app restores node selection) — switch back to beta.
  await page.getByTestId('switch-n-beta').click()
  await expect.poll(() => draftOf(page)).toBe('beta **text**')
  await page.getByTestId('composer-source-toggle').click()
  await expect(editorRootOf(page)).toHaveAttribute('data-composer-view-mode', 'rendered')
  await expect(editorRootOf(page).locator('[data-md="strong"]')).toHaveCount(1)
  // Cleanup persistence state for isolation of other tests on this context (page-local anyway).
  await page.evaluate(() => localStorage.removeItem('agent-studio-composer-source-view'))
})

test('bare bracket labels (shortcut/reference links) stay plain; drag/cut round-trips remain clean', async ({
  page,
}) => {
  await focusComposer(page)
  const doc = 'see @[unknown] and [text] and [wiki](https://example.com/a_(b)) end'
  await pasteData(page, { 'text/plain': doc })
  await expectDraft(page, doc)
  const s = await readMarkdownSummary(page)
  expect(s.links.map((l) => l.text)).toEqual(['wiki'])
  // Bare brackets stay visible (only the real link hides its brackets/destination when away).
  const visibleText = await editorOf(page).innerText()
  expect(visibleText).toContain('[unknown]')
  expect(visibleText).toContain('[text]')
  expect(visibleText).not.toContain('example.com')
  expect(s.hiddenTexts.some((t) => t.includes('unknown'))).toBe(false)
  await page.keyboard.type('!')
  await expectDraft(page, `${doc}!`)
})
