import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  COMPOSER_MIN_HEIGHT,
  measureComposerHeight,
} from '../../src/renderer/src/components/chat/composer-preview.ts'

const readSource = (relative: string): string =>
  readFileSync(new URL(relative, import.meta.url), 'utf8')

describe('composer height measurement', () => {
  it('reads scrollHeight directly without writing height=auto before an explicit height is set', () => {
    const writes: string[] = []
    let currentHeight = ''
    const host = {
      style: {
        get height() {
          return currentHeight
        },
        set height(next: string) {
          writes.push(next)
          currentHeight = next
        },
      },
      scrollHeight: 64,
    }
    expect(measureComposerHeight(host)).toBe(64)
    expect(writes).toEqual([])
    expect(host.style.height).toBe('')
  })

  it('returns the minimum height when no host is mounted', () => {
    expect(measureComposerHeight(null)).toBe(COMPOSER_MIN_HEIGHT)
  })
})

describe('rich composer IME anti-flicker source contracts', () => {
  const hookSource = readSource('../../src/renderer/src/components/chat/use-rich-composer.ts')
  const handlersSource = readSource(
    '../../src/renderer/src/components/chat/rich-composer-handlers.ts'
  )
  const imeSource = readSource('../../src/renderer/src/components/chat/use-composer-ime.ts')

  it('never mutates the DOM between compositionstart and compositionend', () => {
    // Mid-composition `onInput` only reads the wire and publishes it.
    expect(handlersSource).toMatch(
      /if \(deps\.composingRef\.current\) \{\s*deps\.publishWire\(deps\.readWire\(\)\)\s*return\s*\}/
    )
    // Both DOM-writing layout effects bail out while composing; a node switch clears the flag first.
    const composingGuards = hookSource.match(/composingRef\.current\) return/g) ?? []
    expect(composingGuards.length).toBeGreaterThanOrEqual(2)
    expect(hookSource).toMatch(
      /if \(nodeId !== renderedNodeRef\.current\) resetComposition\(\)\s*if \(composingRef\.current\) return/
    )
    expect(imeSource).toMatch(/if \(!editable\) resetComposition\(\)/)
    // The picker stays closed while composing.
    const pickerSource = readSource('../../src/renderer/src/components/chat/use-mention-picker.ts')
    expect(pickerSource).toContain('if (!host || !editable || composingRef.current)')
    // Reconciliation happens on compositionend.
    expect(handlersSource).toContain('deps.composingRef.current = false')
    expect(handlersSource).toContain('deps.refreshDisplays(host)')
  })

  it('renders an uncontrolled contentEditable host with no React-managed children', () => {
    const editorSource = readSource('../../src/renderer/src/components/chat/ChatComposerEditor.tsx')
    expect(editorSource).toContain('contentEditable={editable}')
    expect(editorSource).toContain('suppressContentEditableWarning')
    expect(editorSource).toContain('data-composer-host=""')
    // Self-closing host tag: React never reconciles children inside the editable surface.
    expect(editorSource).toMatch(/data-composer-host=""[\s\S]{0,600}?\/>/)
  })

  it('skips height measurement when native CSS field-sizing is supported and dedupes state writes', () => {
    expect(hookSource).toContain('if (nativeFieldSizing) return')
    expect(hookSource).toContain('setHeight((prev) => (prev === next ? prev : next))')
    expect(hookSource).toContain('if (host.clientWidth === width) return')
  })
})
