import { expect, type Page, test } from '@playwright/test'
import {
  callHarness,
  draftOf,
  editorOf,
  editorRootOf,
  expectDraft,
  focusComposer,
  openHarness,
  paintedCursorRect,
  sendWithEnter,
} from './helpers.ts'

// Deterministic empty-composer placeholder layout contract (line-1 TOP alignment, DOM shape,
// height == typed-1-line baseline, voice-preview exclusivity, wrapped 2-line clamp bounding) —
// all tolerances are derived from computed line-height/font metrics (no hard-coded offsets,
// no sleeps). Refs #14, #19.
// Theme settling below polls computed form luminance across animation frames (no fixed waits).
// Neutral stand-ins only for explicitly-labeled runtime DOM-text length/clamp probes.
const MID_PLACEHOLDER = '发消息给 nimbus-orbit-sample-unit-42…'
const LONG_PLACEHOLDER =
  '发消息给 nimbus-orbit-extended-sample-identifier-9001-with-extra-length-for-wrap-check…'
// Runtime simulation of the pre-eb5b52b6 rendered-mode rule (block-level box after inline
// widget-buffer children creates anonymous inline lines above/below the placeholder).
const LEGACY_BLOCK_RULE_CSS =
  '.as-composer-editor[data-composer-view-mode="rendered"] .cm-placeholder { display: -webkit-box; max-width: none; }'

interface EmptyGeometry {
  draft: string
  lineCount: number
  hasLeadingBlankLine: boolean
  placeholderCount: number
  placeholderText: string | null
  placeholderInFirstLine: boolean
  outsidePlaceholderText: string
  lineTop: number | null
  lineHeightPx: number
  placeholderTextTop: number | null
  placeholderTextLeft: number | null
  placeholderBoxHeight: number | null
  caretTop: number | null
  caretHeight: number | null
  caretLeft: number | null
  scrollerHeight: number
  contentPaddingY: number
  lineClamp: string | null
  topGapVsLine: number | null
  topGapVsCaret: number | null
  horizontalOffset: number | null
  previewActive: boolean
}

const measureEmptyGeometry = async (page: Page): Promise<EmptyGeometry> => {
  const caret = await paintedCursorRect(page)
  const m = await editorOf(page).evaluate((content) => {
    const editor = content.closest('.cm-editor')
    const scroller = editor?.querySelector<HTMLElement>('.cm-scroller') ?? null
    const lines = Array.from(content.querySelectorAll<HTMLElement>('.cm-line'))
    const first = lines[0] ?? null
    const cs = getComputedStyle(content)
    const lineHeightPx = Number.parseFloat(cs.lineHeight)
    const ph = content.querySelector<HTMLElement>('.cm-placeholder') ?? null
    const firstText = (() => {
      if (!ph) return null
      const walker = document.createTreeWalker(ph, NodeFilter.SHOW_TEXT)
      let n = walker.nextNode()
      while (n && !n.textContent) n = walker.nextNode()
      return n
    })()
    const firstRect = (() => {
      if (!firstText) return null
      const range = document.createRange()
      range.setStart(firstText, 0)
      range.setEnd(firstText, Math.min(1, firstText.textContent?.length ?? 0))
      const r = range.getBoundingClientRect()
      return { top: r.top, left: r.left }
    })()
    const outsideText = lines
      .map((line) => {
        const clone = line.cloneNode(true) as HTMLElement
        for (const node of Array.from(clone.querySelectorAll('.cm-placeholder'))) node.remove()
        for (const node of Array.from(clone.querySelectorAll('br'))) node.remove()
        return clone.textContent ?? ''
      })
      .join('')
    const hasLeadingBlank = lines.length > 1 && (lines[0]?.textContent?.trim() ?? '') === ''
    return {
      lineCount: lines.length,
      hasLeadingBlankLine: hasLeadingBlank,
      placeholderCount: content.querySelectorAll('.cm-placeholder').length,
      placeholderText: ph?.textContent ?? null,
      placeholderInFirstLine: Boolean(first && ph && first.contains(ph)),
      outsidePlaceholderText: outsideText,
      lineTop: first ? first.getBoundingClientRect().top : null,
      lineHeightPx,
      placeholderTextTop: firstRect?.top ?? null,
      placeholderTextLeft: firstRect?.left ?? null,
      placeholderBoxHeight: ph ? ph.getBoundingClientRect().height : null,
      scrollerHeight: scroller ? scroller.getBoundingClientRect().height : 0,
      contentPaddingY: Number.parseFloat(cs.paddingTop) + Number.parseFloat(cs.paddingBottom),
      lineClamp: ph ? getComputedStyle(ph).getPropertyValue('-webkit-line-clamp').trim() : null,
      lineLeft: first ? first.getBoundingClientRect().left : null,
    }
  })
  const lh = m.lineHeightPx
  const draft = await draftOf(page)
  const previewActive = await callHarness(page, (api) => api.voice.hasPreview())
  return {
    draft,
    lineCount: m.lineCount,
    hasLeadingBlankLine: m.hasLeadingBlankLine,
    placeholderCount: m.placeholderCount,
    placeholderText: m.placeholderText,
    placeholderInFirstLine: m.placeholderInFirstLine,
    outsidePlaceholderText: m.outsidePlaceholderText,
    lineTop: m.lineTop,
    lineHeightPx: lh,
    placeholderTextTop: m.placeholderTextTop,
    placeholderTextLeft: m.placeholderTextLeft,
    placeholderBoxHeight: m.placeholderBoxHeight,
    caretTop: caret ? caret.top : null,
    caretHeight: caret ? caret.height : null,
    caretLeft: caret ? caret.left : null,
    scrollerHeight: m.scrollerHeight,
    contentPaddingY: m.contentPaddingY,
    lineClamp: m.lineClamp,
    topGapVsLine:
      m.placeholderTextTop !== null && m.lineTop !== null ? m.placeholderTextTop - m.lineTop : null,
    topGapVsCaret: m.placeholderTextTop !== null && caret ? m.placeholderTextTop - caret.top : null,
    horizontalOffset:
      m.placeholderTextLeft !== null
        ? m.placeholderTextLeft - (caret ? caret.left : (m.lineLeft ?? 0))
        : null,
    previewActive,
  }
}

// Anchors all tolerances to measured font/line metrics: the placeholder must start ON line 1
// (never offset below the caret/line by ~one line-height).
const expectEmptyShape = (g: EmptyGeometry) => {
  expect(g.draft).toBe('')
  expect(g.lineCount).toBe(1)
  expect(g.hasLeadingBlankLine).toBe(false)
  expect(g.outsidePlaceholderText).toBe('')
  expect(g.placeholderCount).toBe(1)
  expect(g.placeholderInFirstLine).toBe(true)
  expect((g.placeholderText ?? '').trim().length).toBeGreaterThan(0)
}

const expectLineOneAnchor = (g: EmptyGeometry, opts: { requireCaret: boolean }) => {
  expectEmptyShape(g)
  const lh = g.lineHeightPx
  const gap = g.topGapVsLine
  expect(gap).not.toBeNull()
  expect(gap!).toBeGreaterThanOrEqual(-0.15 * lh)
  expect(gap!).toBeLessThan(0.35 * lh)
  if (opts.requireCaret) {
    expect(g.caretTop).not.toBeNull()
    expect(g.caretHeight!).toBeGreaterThan(0.4 * lh)
    expect(g.caretHeight!).toBeLessThanOrEqual(1.1 * lh)
    expect(Math.abs(g.topGapVsCaret!)).toBeLessThan(0.3 * lh)
    expect(g.caretTop!).toBeGreaterThanOrEqual(g.lineTop! - 0.2 * lh)
    expect(g.caretTop!).toBeLessThan(g.lineTop! + 0.4 * lh)
  }
  expect(g.horizontalOffset).not.toBeNull()
  expect(Math.abs(g.horizontalOffset!)).toBeLessThanOrEqual(2)
}

// Expected empty scroller height derived from DOM metrics (min-height or 1 line + padding).
const singleLineScrollerHeight = async (page: Page, g: EmptyGeometry) => {
  const scrollerMin = await editorOf(page).evaluate((content) => {
    const scroller = content.closest('.cm-editor')?.querySelector('.cm-scroller')
    return scroller ? Number.parseFloat(getComputedStyle(scroller).minHeight) || 0 : 0
  })
  return Math.max(scrollerMin, g.lineHeightPx + g.contentPaddingY)
}

const waitThemeSettled = async (page: Page, theme: 'dark' | 'light') => {
  await callHarness(page, (api, t) => api.setTheme(t as 'dark' | 'light'), theme)
  await expect
    .poll(
      () =>
        editorOf(page).evaluate(
          (content, t) =>
            new Promise<boolean>((resolve) => {
              const lum = () => {
                const form = content.closest('form')
                const nums =
                  (form ? getComputedStyle(form).backgroundColor : '').match(/\d+(?:\.\d+)?/g) ?? []
                return nums.slice(0, 3).reduce((s, n) => s + Number(n), 0) / 3
              }
              requestAnimationFrame(() =>
                requestAnimationFrame(() => {
                  const a = lum()
                  requestAnimationFrame(() => {
                    const b = lum()
                    resolve(Math.abs(a - b) < 0.5 && (t === 'light' ? b > 150 : b < 80))
                  })
                })
              )
            }),
          theme
        ),
      { message: `${theme} theme settled`, intervals: [50] }
    )
    .toBe(true)
}

const clearAllWithKeyboard = async (page: Page) => {
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await expectDraft(page, '')
}

const substitutePlaceholderText = (page: Page, text: string | null) =>
  editorOf(page).evaluate((content, next) => {
    const ph = content.querySelector<HTMLElement>('.cm-placeholder')
    if (!ph) return
    const host = window as unknown as { __origPlaceholderText?: string }
    if (typeof host.__origPlaceholderText !== 'string') {
      host.__origPlaceholderText = ph.textContent ?? ''
    }
    ph.textContent = next === null ? host.__origPlaceholderText : next
  }, text)

test.beforeEach(async ({ page }) => {
  await openHarness(page)
})

test('empty placeholder stays anchored on line 1 across lifecycle states, themes, and widths', async ({
  page,
}) => {
  // Unfocused fresh mount: top-aligned on line 1 (no painted caret before focus — expected).
  const unfocused = await measureEmptyGeometry(page)
  expectLineOneAnchor(unfocused, { requireCaret: false })
  const baseline = await singleLineScrollerHeight(page, unfocused)

  const expectBaselineAligned = async (label: string) => {
    const g = await measureEmptyGeometry(page)
    expect(g.placeholderBoxHeight, label).not.toBeNull()
    expect(g.placeholderBoxHeight!, label).toBeLessThan(1.3 * g.lineHeightPx)
    expect(g.scrollerHeight, label).toBeLessThanOrEqual(baseline + 1.5)
    expectLineOneAnchor(g, { requireCaret: true })
    return g
  }

  await focusComposer(page)
  await expectBaselineAligned('fresh_focused')
  await page.keyboard.type('hello')
  await sendWithEnter(page)
  await expectDraft(page, '')
  await expectBaselineAligned('post_send')
  await page.keyboard.press('Escape')
  await expectBaselineAligned('post_escape')

  // View-only voice preview hides the placeholder (no overlap), draft remains empty.
  await callHarness(page, (api) => api.voice.setPreview('provisional sample', true))
  await expect.poll(async () => (await measureEmptyGeometry(page)).previewActive).toBe(true)
  const previewState = await measureEmptyGeometry(page)
  expect(previewState.placeholderCount).toBe(0)
  expect(previewState.draft).toBe('')
  expect(previewState.caretHeight!).toBeGreaterThan(0)
  await callHarness(page, (api) => api.voice.clearPreview())
  await expectBaselineAligned('post_preview_clear')

  await page.keyboard.type('clear me')
  await clearAllWithKeyboard(page)
  await expectBaselineAligned('post_clear_all')

  await page.getByTestId('composer-source-toggle').click()
  await expect(editorRootOf(page)).toHaveAttribute('data-composer-view-mode', 'source')
  await expectLineOneAnchor(await measureEmptyGeometry(page), { requireCaret: true })
  await page.getByTestId('composer-source-toggle').click()
  await expect(editorRootOf(page)).toHaveAttribute('data-composer-view-mode', 'rendered')
  await expectBaselineAligned('back_to_rendered')

  for (const theme of ['light', 'dark'] as const) {
    await waitThemeSettled(page, theme)
    await expectBaselineAligned(`theme_${theme}`)
  }
  for (const width of [480, 360, 320, 960]) {
    await page.setViewportSize({ width, height: 760 })
    await expectBaselineAligned(`width_${width}`)
  }
})

test('empty height equals typed one-line height; wrapped long placeholders clamp bounded on line 1', async ({
  page,
}) => {
  await focusComposer(page)
  const empty = await measureEmptyGeometry(page)
  const baseline = await singleLineScrollerHeight(page, empty)
  expect(empty.scrollerHeight).toBeLessThanOrEqual(baseline + 1.5)
  expectLineOneAnchor(empty, { requireCaret: true })

  const inserts: Array<{
    label: string
    type: () => Promise<void>
    chars: number
    expected: string
  }> = [
    {
      label: 'cjk_insert_text',
      type: () => page.keyboard.insertText('你'),
      chars: 1,
      expected: '你',
    },
    {
      label: 'cjk_batch_order',
      type: () => page.keyboard.type('草稿 '),
      chars: 3,
      expected: '草稿 ',
    },
    { label: 'ascii_type', type: () => page.keyboard.type('a'), chars: 1, expected: 'a' },
  ]
  for (const ins of inserts) {
    await focusComposer(page)
    await ins.type()
    await expectDraft(page, ins.expected)
    await expect(editorOf(page).locator('.cm-placeholder')).toHaveCount(0)
    const typed = await measureEmptyGeometry(page)
    expect(Math.abs(typed.scrollerHeight - empty.scrollerHeight), ins.label).toBeLessThanOrEqual(
      1.5
    )
    for (let i = 0; i < ins.chars; i += 1) await page.keyboard.press('Backspace')
    await expectDraft(page, '')
    const restored = await measureEmptyGeometry(page)
    expect(restored.scrollerHeight, ins.label).toBeLessThanOrEqual(baseline + 1.5)
    expectLineOneAnchor(restored, { requireCaret: true })
  }

  // Explicit runtime DOM-text length/clamp probes (neutral stand-ins; restored afterwards).
  for (const width of [360, 960]) {
    await page.setViewportSize({ width, height: 760 })
    await focusComposer(page)
    await substitutePlaceholderText(page, MID_PLACEHOLDER)
    const mid = await measureEmptyGeometry(page)
    expect(mid.placeholderBoxHeight!).toBeLessThan(1.3 * mid.lineHeightPx)
    expect(mid.scrollerHeight, `mid_w${width}`).toBeLessThanOrEqual(baseline + 1.5)
    expectLineOneAnchor(mid, { requireCaret: true })

    await substitutePlaceholderText(page, LONG_PLACEHOLDER)
    const long = await measureEmptyGeometry(page)
    expectLineOneAnchor(long, { requireCaret: true })
    // Rendered-mode placeholder keeps its 2-line clamp: grows only to a clamped 2-line box.
    expect(long.lineClamp).toBe('2')
    expect(long.placeholderBoxHeight!).toBeLessThanOrEqual(2.15 * long.lineHeightPx)
    const clampedCap = width === 360 ? baseline + 1.15 * long.lineHeightPx : baseline + 1.5
    expect(long.scrollerHeight, `long_w${width}`).toBeLessThanOrEqual(clampedCap)
    await substitutePlaceholderText(page, null)
    const back = await measureEmptyGeometry(page)
    expect(back.scrollerHeight, `restored_w${width}`).toBeLessThanOrEqual(baseline + 1.5)
    expectLineOneAnchor(back, { requireCaret: true })
  }
  await page.setViewportSize({ width: 960, height: 760 })
})

test('detector guard: forcing legacy block display drops placeholder ~1 line below caret; removal restores line 1', async ({
  page,
}, testInfo) => {
  await focusComposer(page)
  const before = await measureEmptyGeometry(page)
  expectLineOneAnchor(before, { requireCaret: true })

  const style = await page.addStyleTag({ content: LEGACY_BLOCK_RULE_CSS })
  const legacy = await measureEmptyGeometry(page)
  // Root-cause sensitivity proof: block display creates anonymous inline lines above/below the box.
  expect(legacy.topGapVsCaret!).toBeGreaterThanOrEqual(0.6 * legacy.lineHeightPx)
  expect(legacy.scrollerHeight).toBeGreaterThan(before.scrollerHeight + 0.75 * legacy.lineHeightPx)
  testInfo.annotations.push({
    type: 'legacy-block-offset',
    description: `topGapVsCaret=${legacy.topGapVsCaret?.toFixed(1)}px (lh=${legacy.lineHeightPx.toFixed(1)}px) scroller ${before.scrollerHeight.toFixed(1)}->${legacy.scrollerHeight.toFixed(1)}px`,
  })
  await style.evaluate((el) => el.parentElement?.removeChild(el))
  const after = await measureEmptyGeometry(page)
  expectLineOneAnchor(after, { requireCaret: true })
  expect(after.scrollerHeight).toBeLessThanOrEqual(before.scrollerHeight + 1.5)
})
