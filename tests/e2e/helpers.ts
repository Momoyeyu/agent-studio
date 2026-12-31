import { expect, type Locator, type Page } from '@playwright/test'
import type { PolishScriptOutcome } from './harness/voice-settings-stub.tsx'

export type { PolishScriptOutcome } from './harness/voice-settings-stub.tsx'

export const EDITOR = '[data-testid="chat-composer-input"]'
export const EDITOR_ROOT = '.as-composer-editor'
export const PLACEHOLDER = '给 alpha-lead 发送消息…'

export type HarnessApi = {
  nodeId: () => string
  storeDraft: (id?: string) => string
  storeAttachments: (id?: string) => readonly string[]
  sentBodies: () => string[]
  sentInputs: () => Array<{ nodeId: string; body: string; interrupt: boolean }>
  interrupts: () => Array<{ taskId: string; nodeId: string }>
  steerCalls: () => Array<{ messageId: string }>
  clearSent: () => void
  clearInterrupts: () => void
  setDelivery: (mode: 'delivered' | 'queued_still_busy' | 'queued_preempted') => void
  setInterruptOutcome: (
    outcome:
      | 'steered'
      | 'interrupted'
      | 'already_idle'
      | 'queued'
      | 'not_running'
      | 'blocked'
      | 'still_busy'
  ) => void
  setTheme: (theme: 'dark' | 'light') => void
  setPasteImage: (enabled: boolean) => void
  switchNode: (id: string) => void
  setRemountKey: (next: number) => void
  focusEditor: () => void
  seedDraft: (text: string, id?: string) => void
  voice: {
    setPreview: (text: string, atCurrentCaret?: boolean) => void
    commitPreview: (text: string, atCurrentCaret?: boolean) => void
    clearPreview: () => void
    hasPreview: () => boolean
    commitPolishedAtCaret: (text: string, raw: string) => void
  }
  setCaretAtEnd: () => void
  viewMode: () => string | undefined
  polish: {
    setActive: (active: boolean) => Promise<void>
    holdActivation: () => void
    releaseActivation: (active: boolean) => Promise<void>
    setTranscript: (text: string) => void
    holdStop: () => void
    releaseStop: () => void
    queueResult: (outcome: PolishScriptOutcome) => void
    queueHang: () => void
    queueReject: () => void
    resolveHang: (outcome: PolishScriptOutcome) => void
    cancelCalls: () => string[]
    clearCancelCalls: () => void
    resetNotices: () => void
  }
  phaseHistory: () => string[]
  clearPhaseHistory: () => void
}

export const openHarness = async (page: Page): Promise<void> => {
  await page.goto('/')
  await expect(page.locator(EDITOR)).toBeVisible()
  await page.evaluate(() => {
    const w = window as unknown as { __composerTest?: HarnessApi }
    const id = new URLSearchParams(window.location.search).get('node') ?? undefined
    if (id) w.__composerTest?.switchNode(id)
  })
  await page.evaluate(() => {
    const w = window as unknown as { __composerTest: HarnessApi }
    w.__composerTest.clearSent()
    w.__composerTest.clearInterrupts()
    w.__composerTest.setDelivery('delivered')
    w.__composerTest.seedDraft('')
  })
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('agent-studio:chat-draft')) localStorage.removeItem(key)
    }
  })
  await expectEditorText(page, '')
}

export const callHarness = async <T>(
  page: Page,
  fn: (api: HarnessApi, args: unknown) => T,
  args?: unknown
): Promise<T> =>
  page.evaluate(
    ([source, payload]) => {
      const w = window as unknown as { __composerTest: HarnessApi }
      // Serialized callback pattern keeps tests self-contained without a global DSL.
      const callback = new Function('api', 'args', `return (${source})(api, args)`) as (
        api: HarnessApi,
        args: unknown
      ) => unknown
      return callback(w.__composerTest, payload)
    },
    [fn.toString(), args ?? null] as const
  ) as Promise<T>

export const editorOf = (page: Page): Locator => page.locator(EDITOR)
export const editorRootOf = (page: Page): Locator => page.locator(EDITOR_ROOT)

export const focusComposer = async (page: Page): Promise<void> => {
  const editor = editorOf(page)
  await editor.click()
}

export const draftOf = (page: Page): Promise<string> => callHarness(page, (api) => api.storeDraft())

export const editorDomText = (page: Page): Promise<string> =>
  editorOf(page).evaluate((el) =>
    Array.from(el.querySelectorAll('.cm-line'))
      .map((line) => line.textContent ?? '')
      .join('\n')
  )

export const expectDraft = (page: Page, expected: string) =>
  expect.poll(() => draftOf(page), { message: 'store draft' }).toBe(expected)

// Rendered DOM omits replaced markers; compare placeholder-emptiness via .cm-line count/text.
export const expectEditorText = async (page: Page, expectedContains: string) => {
  await expect
    .poll(() => editorDomText(page), { message: 'editor DOM text' })
    .toContain(expectedContains)
}

export const pressShiftEnter = (page: Page) => page.keyboard.press('Shift+Enter')

// Types multi-line source with real keystrokes (Shift+Enter for newlines; no insertText).
export const typeSource = async (page: Page, text: string): Promise<void> => {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) await pressShiftEnter(page)
    const line = lines[i]
    if (line) await page.keyboard.type(line)
  }
}

export const sendWithEnter = async (page: Page): Promise<void> => {
  await page.keyboard.press('Enter')
}

// Pastes through a real ClipboardEvent carrying DataTransfer entries (OS clipboard access is not
// scriptable in Playwright WebKit — flagged for real-app QA).
export const pasteData = async (
  page: Page,
  data: Record<string, string>,
  withImageItem = false
) => {
  await editorOf(page).evaluate(
    (target, payload) => {
      const dt = new DataTransfer()
      for (const [k, v] of Object.entries(payload.entries)) dt.setData(k, v)
      if (payload.image) {
        const originalGetItem = dt.items
        const file = new File(['x'], 'clip.png', { type: 'image/png' })
        try {
          dt.items.add(file)
        } catch {
          Object.defineProperty(dt, 'items', {
            value: Object.assign([...originalGetItem], [{ kind: 'file', type: 'image/png' }]),
          })
        }
      }
      target.focus()
      target.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      )
    },
    { entries: data, image: withImageItem }
  )
}

export interface MdSummary {
  strong: Array<{ text: string; weight: number }>
  emphasis: Array<{ text: string; style: string }>
  strike: Array<{ text: string; line: string }>
  inlineCode: Array<{ text: string; family: string; hasPillBg: boolean }>
  links: Array<{ text: string; hasUnderline: boolean }>
  hiddenTexts: string[]
  revealedTexts: string[]
  collapsedFences: number
  langBadges: string[]
  bullets: number
  checkboxes: Array<{ checked: boolean }>
  codeBlockLines: number
  quoteLines: number
  headingLines: number
  lineTexts: string[]
}

export const readMarkdownSummary = (page: Page): Promise<MdSummary> =>
  editorRootOf(page).evaluate((root) => {
    const styled = (el: Element) => getComputedStyle(el)
    const marks = Array.from(root.querySelectorAll<HTMLElement>('[data-md]'))
    const tagged = (tag: string) =>
      marks.filter((el) => (el.dataset.md ?? '').split(/\s+/).includes(tag))
    return {
      strong: tagged('strong').map((el) => ({
        text: el.textContent ?? '',
        weight: Number(styled(el).fontWeight),
      })),
      emphasis: tagged('emphasis').map((el) => ({
        text: el.textContent ?? '',
        style: styled(el).fontStyle,
      })),
      strike: tagged('strike').map((el) => ({
        text: el.textContent ?? '',
        line: styled(el).textDecorationLine,
      })),
      inlineCode: tagged('inline-code').map((el) => {
        const s = styled(el)
        return {
          text: el.textContent ?? '',
          family: s.fontFamily,
          hasPillBg:
            s.backgroundColor !== 'rgba(0, 0, 0, 0)' && s.backgroundColor !== 'transparent',
        }
      }),
      links: tagged('link').map((el) => ({
        text: el.textContent ?? '',
        hasUnderline: styled(el).textDecorationLine.includes('underline'),
      })),
      hiddenTexts: Array.from(root.querySelectorAll<HTMLElement>('[data-md-hidden]')).map(
        (el) => el.dataset.mdText ?? ''
      ),
      revealedTexts: Array.from(root.querySelectorAll<HTMLElement>('[data-md-revealed]')).map(
        (el) => el.dataset.mdText ?? el.textContent ?? ''
      ),
      collapsedFences: root.querySelectorAll('[data-md-fence-collapsed]').length,
      langBadges: Array.from(root.querySelectorAll<HTMLElement>('[data-md-lang]')).map(
        (el) => el.dataset.mdLang ?? ''
      ),
      bullets: root.querySelectorAll('[data-composer-widget="bullet"]').length,
      checkboxes: Array.from(
        root.querySelectorAll<HTMLElement>('[data-composer-widget="task"]')
      ).map((el) => ({ checked: el.dataset.checked === 'true' })),
      codeBlockLines: root.querySelectorAll('.as-md-code-block').length,
      quoteLines: root.querySelectorAll('.as-md-quote').length,
      headingLines: root.querySelectorAll('.as-md-heading').length,
      lineTexts: Array.from(root.querySelectorAll('.cm-line')).map((l) => l.textContent ?? ''),
    }
  })

// CM6 commits drawn-cursor layout on the next animation frame; sample after one render tick so
// assertions reflect the settled caret (render-frame sync, not a wall-clock sleep).
export const paintedCursorRect = (page: Page) =>
  editorRootOf(page).evaluate(
    (root) =>
      new Promise<{ left: number; top: number; height: number } | null>((resolve) => {
        requestAnimationFrame(() => {
          const cursor = root.querySelector('.cm-cursor-primary, .cm-cursor')
          const rect = cursor?.getBoundingClientRect()
          resolve(
            rect && rect.height > 0 ? { left: rect.left, top: rect.top, height: rect.height } : null
          )
        })
      })
  )

export const elementBox = async (locator: Locator) => {
  const box = await locator.first().boundingBox()
  if (!box) throw new Error('element has no bounding box')
  return box
}

// Places caret by real click at a character inside a decorated/text line matching `needle`.
export const clickAtTextOffset = async (
  page: Page,
  needle: string,
  offsetFraction = 0.5
): Promise<void> => {
  const point = await editorOf(page).evaluate(
    (root, opts) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      let n = walker.nextNode()
      while (n) {
        const text = n.textContent ?? ''
        const idx = text.indexOf(opts.needle)
        const hiddenParent =
          n.parentElement?.closest('[data-md-hidden]') ||
          n.parentElement?.closest('.as-md-fence-collapsed')
        if (idx >= 0 && !hiddenParent) {
          n.parentElement?.closest('.cm-line')?.scrollIntoView({ block: 'nearest' })
          const offset = Math.min(
            text.length - 1,
            Math.max(0, Math.floor(opts.needle.length * opts.frac))
          )
          const range = document.createRange()
          range.setStart(n, idx + offset)
          range.setEnd(n, idx + Math.min(offset + 1, text.length))
          const r = range.getBoundingClientRect()
          return { x: r.left + 1, y: r.top + r.height / 2 }
        }
        n = walker.nextNode()
      }
      return null
    },
    { needle, frac: offsetFraction }
  )
  if (!point) throw new Error(`text not found for click: ${needle}`)
  await page.mouse.click(point.x, point.y)
}

export const showcaseSource = () =>
  [
    '# 标题一',
    '## 子标题',
    '这是 **粗体** 与 *斜体* 和 ***粗斜体***，还有 ~~删除线~~ 与 `inlineCode()` 以及 [链接](https://example.com)。',
    '**中文加粗。**后续文字',
    '- 第一项',
    '  - 嵌套项',
    '1. 有序一',
    '- [ ] 待办',
    '- [x] 已完成',
    '> 引用内容',
    '```ts',
    'const a = 1',
    'const b = 2',
    '```',
    '结尾',
  ].join('\n')
