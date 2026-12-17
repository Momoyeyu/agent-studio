import { describe, expect, it } from 'vitest'
import {
  formatFallbackScreen,
  renderFallbackLines,
  shouldShowWaitingFallback,
  stripAnsiSequences,
  usesLiveFallbackScreen,
} from '../../src/renderer/src/components/chat/chat-fallback-screen.ts'

const ESC = '\u001b'
const BEL = '\u0007'

describe('chat fallback screen projection', () => {
  it('strips CSI, OSC, DCS, single-character escapes and control bytes', () => {
    const raw = [
      `${ESC}[2J${ESC}[H${ESC}[31merror${ESC}[0m ok`,
      `${ESC}]0;window title${BEL}`,
      `${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\`,
      `${ESC}P1;2|payload${ESC}\\`,
      `${ESC}c${ESC}(0`,
      `a\u0000b\u0007c\u001fd\u007fe`,
    ].join(' ')
    const cleaned = stripAnsiSequences(raw)
    expect(cleaned).toBe('error ok  link   abcde')
    expect(cleaned).not.toContain(ESC)
    expect(cleaned).not.toContain(BEL)
  })

  it('expands tabs without leaving raw tab characters', () => {
    expect(stripAnsiSequences('col1\tcol2')).toBe('col1    col2')
  })

  it('collapses carriage-return spinner redraws and applies backspaces per line', () => {
    const raw = '⠋ Working\r⠙ Working\rDone\r\nabc\u0008d\nnext'
    expect(renderFallbackLines(raw)).toEqual(['Done', 'abd', 'next'])
  })

  it('trims trailing spaces and blank lines while keeping interior layout', () => {
    const raw = `${ESC}[36m$ ls${ESC}[0m   \n\n  file-a   \n  file-b\n\n   \n`
    expect(formatFallbackScreen(raw)).toBe('$ ls\n\n  file-a\n  file-b')
  })

  it('returns an empty string for blank or escape-only screens', () => {
    expect(formatFallbackScreen('')).toBe('')
    expect(formatFallbackScreen(`${ESC}[2J${ESC}[?25l\n   \n`)).toBe('')
  })

  it('bounds long output to the visible tail without splitting surrogate pairs', () => {
    const raw = `${'x'.repeat(49)}😀 tail`
    expect(formatFallbackScreen(raw, 7)).toBe('😀 tail')
    const splitBoundary = formatFallbackScreen(raw, 6)
    expect(splitBoundary).toBe(' tail')
    expect(splitBoundary).not.toContain('�')
  })

  it('tracks live fallback screens only for terminal_fallback and waiting capabilities', () => {
    expect(usesLiveFallbackScreen('terminal_fallback')).toBe(true)
    expect(usesLiveFallbackScreen('waiting')).toBe(true)
    expect(usesLiveFallbackScreen('jsonl')).toBe(false)
    expect(usesLiveFallbackScreen('unsupported')).toBe(false)
  })

  it('shows the waiting screen only before structured items arrive and while the screen is non-empty', () => {
    expect(shouldShowWaitingFallback('waiting', 0, 'Welcome to CLI')).toBe(true)
    expect(shouldShowWaitingFallback('waiting', 1, 'Welcome to CLI')).toBe(false)
    expect(shouldShowWaitingFallback('waiting', 0, null)).toBe(false)
    expect(shouldShowWaitingFallback('waiting', 0, '')).toBe(false)
    expect(shouldShowWaitingFallback('waiting', 0, '   \n  ')).toBe(false)
    expect(shouldShowWaitingFallback('terminal_fallback', 0, 'screen')).toBe(false)
    expect(shouldShowWaitingFallback('jsonl', 0, 'screen')).toBe(false)
  })
})
