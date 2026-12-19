import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  attachCompositionEndListener,
  createImeCompositionTracker,
  IME_COMPOSITION_GRACE_MS,
} from '../../src/renderer/src/components/ime-guard.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const readSrc = (rel: string) => readFileSync(join(REPO_ROOT, 'src/renderer/src', rel), 'utf8')

const reactHarness = vi.hoisted(() => {
  const slots: Array<{ current: unknown }> = []
  let cursor = 0
  return {
    beginRender: () => {
      cursor = 0
    },
    useRef: <T>(initial: T) => {
      const index = cursor
      cursor += 1
      slots[index] ??= { current: initial }
      return slots[index] as { current: T }
    },
  }
})

vi.mock('react', () => ({ useRef: reactHarness.useRef }))

import { useImeCompositionGuard } from '../../src/renderer/src/components/use-ime-composition-guard.ts'

const ESCAPE_AFTER_COMPOSITION = { key: 'Escape', keyCode: 27, isComposing: false }
const ENTER_AFTER_COMPOSITION = { key: 'Enter', keyCode: 13, isComposing: false }

afterEach(() => {
  vi.useRealTimers()
})

describe('createImeCompositionTracker + attachCompositionEndListener', () => {
  it('blocks Enter/Esc while composing and within 100ms after compositionend, then releases', () => {
    let now = 1_000
    const tracker = createImeCompositionTracker(() => now)
    expect(tracker.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(false)

    tracker.onCompositionStart()
    expect(tracker.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(true)
    expect(tracker.isImeKey(ENTER_AFTER_COMPOSITION)).toBe(true)

    now = 2_000
    tracker.onCompositionEnd()
    expect(tracker.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(true)
    now = 2_000 + IME_COMPOSITION_GRACE_MS - 1
    expect(tracker.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(true)
    expect(tracker.isImeKey(ENTER_AFTER_COMPOSITION)).toBe(true)
    now = 2_000 + IME_COMPOSITION_GRACE_MS
    expect(tracker.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(false)
    expect(tracker.isImeKey(ENTER_AFTER_COMPOSITION)).toBe(false)
  })

  it('attaches capture composition listeners symmetrically and stops tracking after cleanup', () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const target = new EventTarget()
    const added: Array<[string, unknown]> = []
    const removed: Array<[string, unknown]> = []
    const origAdd = target.addEventListener.bind(target)
    const origRemove = target.removeEventListener.bind(target)
    vi.spyOn(target, 'addEventListener').mockImplementation((type, fn, opts) => {
      added.push([type, opts])
      origAdd(type, fn, opts)
    })
    vi.spyOn(target, 'removeEventListener').mockImplementation((type, fn, opts) => {
      removed.push([type, opts])
      origRemove(type, fn, opts)
    })

    const tracker = createImeCompositionTracker()
    const detach = attachCompositionEndListener(target, tracker)
    expect(added).toEqual([
      ['compositionstart', { capture: true }],
      ['compositionend', { capture: true }],
    ])

    target.dispatchEvent(new Event('compositionstart'))
    expect(tracker.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(true)
    target.dispatchEvent(new Event('compositionend'))
    vi.advanceTimersByTime(50)
    expect(tracker.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(true)

    detach()
    expect(removed).toEqual([
      ['compositionstart', { capture: true }],
      ['compositionend', { capture: true }],
    ])
    // Cleanup resets state and later events on the target are ignored.
    expect(tracker.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(false)
    target.dispatchEvent(new Event('compositionend'))
    expect(tracker.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(false)
  })

  it('overlay Esc pattern (popover/settings/drawer): ignores candidate-cancel Esc at +50ms, closes at +100ms', () => {
    vi.useFakeTimers()
    vi.setSystemTime(50_000)
    const target = new EventTarget()
    const tracker = createImeCompositionTracker()
    const detach = attachCompositionEndListener(target, tracker)
    const onClose = vi.fn()
    target.addEventListener('keydown', (raw) => {
      const event = raw as Event & { key: string; keyCode: number; isComposing: boolean }
      if (event.key !== 'Escape' || event.defaultPrevented || tracker.isImeKey(event)) return
      onClose()
    })

    target.dispatchEvent(new Event('compositionend'))
    vi.advanceTimersByTime(50)
    target.dispatchEvent(Object.assign(new Event('keydown'), ESCAPE_AFTER_COMPOSITION))
    expect(onClose).not.toHaveBeenCalled()

    vi.advanceTimersByTime(50)
    target.dispatchEvent(Object.assign(new Event('keydown'), ESCAPE_AFTER_COMPOSITION))
    expect(onClose).toHaveBeenCalledTimes(1)
    detach()
  })
})

describe('useImeCompositionGuard', () => {
  it('returns one stable tracker across renders with composition grace', () => {
    vi.useFakeTimers()
    vi.setSystemTime(90_000)
    reactHarness.beginRender()
    const first = useImeCompositionGuard()
    reactHarness.beginRender()
    const second = useImeCompositionGuard()
    expect(second).toBe(first)

    first.onCompositionEnd()
    vi.advanceTimersByTime(99)
    expect(second.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(true)
    vi.advanceTimersByTime(1)
    expect(second.isImeKey(ESCAPE_AFTER_COMPOSITION)).toBe(false)
  })
})

describe('IME-guarded Escape/Enter call-site wiring contract', () => {
  it('ModelPickerPopover guards document Esc with popover-scoped composition capture', () => {
    const src = readSrc('components/ModelPickerPopover.tsx')
    expect(src).toContain('useImeCompositionGuard()')
    expect(src).toContain('useDismissOnOutside(rootRef, anchorEl, onClose, ime.isImeKey)')
    expect(src).toContain("event.key !== 'Escape' || event.defaultPrevented || isImeKey(event)")
    expect(src).toContain('onCompositionStartCapture={ime.onCompositionStart}')
    expect(src).toContain('onCompositionEndCapture={ime.onCompositionEnd}')
  })

  it('WorkspaceStage diff drawer and Settings Esc attach window composition listeners only while open', () => {
    const stage = readSrc('components/WorkspaceStage.tsx')
    expect(stage).toMatch(
      /if \(!drawerOpen\) return\s+const ime = createImeCompositionTracker\(\)\s+const detachIme = attachCompositionEndListener\(window, ime\)/
    )
    expect(stage).toContain("event.key !== 'Escape' || ime.isImeKey(event)")
    expect(stage).toContain('target?.closest(\'[role="dialog"], [data-diff-comment-editor]\')')
    expect(stage).toContain('detachIme()')

    const settings = readSrc('hooks/useSettingsView.ts')
    expect(settings).toMatch(
      /if \(!settingsOpen\) return\s+const ime = createImeCompositionTracker\(\)\s+const detachIme = attachCompositionEndListener\(window, ime\)/
    )
    expect(settings).toContain('if (ime.isImeKey(event) || hasOpenOverlayLayer()) return')
    expect(settings).toContain('requestCloseRef.current()')
    expect(settings).toContain('detachIme()')
    // Dirty-flag flips must not tear down the IME tracker mid-composition.
    expect(settings).toMatch(/detachIme\(\)\s+\}\s+\}, \[settingsOpen\]\)/)
  })

  it('DiffCommentEditor and AgentSidebarHeader wire element-scoped composition handlers', () => {
    const diff = readSrc('components/diff/DiffCommentEditor.tsx')
    expect(diff).toContain('data-diff-comment-editor=""')
    expect(diff).toContain('onCompositionStart={ime.onCompositionStart}')
    expect(diff).toContain('onCompositionEnd={ime.onCompositionEnd}')
    expect(diff).toContain('if (ime.isImeKey(e.nativeEvent)) return')

    const sidebar = readSrc('components/AgentSidebarHeader.tsx')
    expect(sidebar).toContain('onCompositionStart={ime.onCompositionStart}')
    expect(sidebar).toContain('onCompositionEnd={ime.onCompositionEnd}')
    expect(sidebar).toContain("event.key !== 'Escape' || ime.isImeKey(event.nativeEvent)")
    expect(sidebar).toContain('if (!searchOpen) ime.reset()')
  })
})
