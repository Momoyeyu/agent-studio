import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { COMPOSER_HIGHLIGHT_NAMES } from '../../src/renderer/src/components/chat/composer-highlights.ts'
import {
  splitComposerLines,
  tokenizeComposerInline,
} from '../../src/renderer/src/components/chat/composer-markdown.ts'
import {
  COMPOSER_FIELD_SIZING_CLASS,
  COMPOSER_MAX_HEIGHT,
  COMPOSER_TEXT_METRICS_CLASS,
  supportsFieldSizing,
} from '../../src/renderer/src/components/chat/composer-preview.ts'

const indexCss = readFileSync(new URL('../../src/renderer/src/index.css', import.meta.url), 'utf8')

describe('composer highlight styling contracts', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('defines a ::highlight() rule for every registered custom highlight name', () => {
    for (const name of COMPOSER_HIGHLIGHT_NAMES) {
      expect(indexCss, name).toContain(`[data-composer-host]::highlight(${name})`)
    }
  })

  it('styles custom highlights with semantic --as-* tokens only (zero raw hex)', () => {
    const blocks =
      indexCss.match(/(?:\[data-composer-host\]::highlight\([^)]+\),?\s*)+\{[^}]*\}/g) ?? []
    expect(blocks.length).toBeGreaterThan(0)
    const covered = blocks.flatMap((block) =>
      Array.from(block.matchAll(/::highlight\(([^)]+)\)/g), (m) => m[1])
    )
    expect(covered.sort()).toEqual([...COMPOSER_HIGHLIGHT_NAMES].sort())
    for (const block of blocks) {
      expect(block).toContain('var(--as-')
      expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    }
  })

  it('shares one literal typography/padding/wrap class string and a literal field-sizing max height', () => {
    for (const token of [
      'whitespace-pre-wrap',
      'break-words',
      'px-4',
      'py-2.5',
      'font-sans',
      'text-[13.5px]',
      'leading-relaxed',
      'font-normal',
      '[scrollbar-gutter:stable]',
    ]) {
      expect(COMPOSER_TEXT_METRICS_CLASS.split(' ')).toContain(token)
    }
    expect(COMPOSER_FIELD_SIZING_CLASS).toContain('[field-sizing:content]')
    expect(COMPOSER_FIELD_SIZING_CLASS).toContain(`max-h-[${COMPOSER_MAX_HEIGHT}px]`)
  })

  it('reproduces every source line losslessly for lists, CJK mix, fences and inline markdown', () => {
    const draft = [
      '1. 这个顶部 @[file:"src/main.ts"] 好像有一点太挤了，需要重新设计UIUX布局，',
      '2. 对话界面的这个输入法有问题，输入 `code` 与 **粗体** [链接](https://example.com)',
      '```ts',
      'const x = "@[图片 2]"',
      '```',
      '这里还是有一点不符合yu',
      '',
    ].join('\n')
    const lines = splitComposerLines(draft)
    expect(lines.map((line) => line.marker + line.body).join('\n')).toBe(draft)
    expect(lines[2]).toMatchObject({ inCode: true, isFence: true })
    expect(lines[3]).toMatchObject({ inCode: true, isFence: false })
    expect(lines[4]).toMatchObject({ inCode: true, isFence: true })
    expect(lines[5]).toMatchObject({ inCode: false })

    for (const line of lines) {
      if (line.inCode) continue
      const inline = tokenizeComposerInline(line.body)
      expect(inline.map((segment) => segment.text).join('')).toBe(line.body)
    }
  })

  it('detects native CSS field-sizing support safely', () => {
    vi.stubGlobal('CSS', { supports: vi.fn(() => true) })
    expect(supportsFieldSizing()).toBe(true)
    vi.stubGlobal('CSS', { supports: vi.fn(() => false) })
    expect(supportsFieldSizing()).toBe(false)
    vi.stubGlobal('CSS', {
      supports: vi.fn(() => {
        throw new Error('blocked')
      }),
    })
    expect(supportsFieldSizing()).toBe(false)
    vi.stubGlobal('CSS', undefined)
    expect(supportsFieldSizing()).toBe(false)
  })
})
