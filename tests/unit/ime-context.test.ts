import { describe, expect, it } from 'vitest'
import {
  advanceImeContext,
  getTextareaContextValue,
} from '../../src/renderer/src/components/ime-context.ts'

describe('advanceImeContext: legacy & pasted input tracking', () => {
  it('tracks digits, punctuation, Chinese text, and multi-step backspace accurately', () => {
    let ctx = ''
    ctx = advanceImeContext(ctx, '1') ?? ctx
    expect(ctx).toBe('1')
    expect(getTextareaContextValue(ctx)).toBe(' 1')

    ctx = advanceImeContext(ctx, '2') ?? ctx
    expect(ctx).toBe('12')
    expect(getTextareaContextValue(ctx)).toBe(' 12')

    ctx = advanceImeContext(ctx, '\x7f') ?? ctx
    expect(ctx).toBe('1')
    expect(getTextareaContextValue(ctx)).toBe(' 1')

    ctx = advanceImeContext(ctx, '.') ?? ctx
    expect(ctx).toBe('1.')
    expect(getTextareaContextValue(ctx)).toBe(' 1.')

    ctx = advanceImeContext(ctx, '.4.1') ?? ctx
    expect(ctx).toBe('1..4.1')
    ctx = advanceImeContext('', '0.4.1') ?? ctx
    expect(getTextareaContextValue(ctx)).toBe(' 0.4.1')

    ctx = advanceImeContext(ctx, '\x7f\x7f\x7f\x7f\x7f') ?? ctx
    expect(ctx).toBe('')
    expect(getTextareaContextValue(ctx)).toBe('')

    ctx = advanceImeContext(ctx, '你好') ?? ctx
    expect(getTextareaContextValue(ctx)).toBe(' 你好')
    ctx = advanceImeContext(ctx, '1') ?? ctx
    expect(getTextareaContextValue(ctx)).toBe(' 你好1')
  })

  it('resets context on whitespace, enter, control keys, and cursor navigation', () => {
    for (const seq of [
      ' ',
      '\r',
      '\n',
      '\u001b\r',
      '\u001b[13;2u',
      '\u0003',
      '\u001b',
      '\u001b[D',
      '\u001b[A',
    ]) {
      expect(advanceImeContext('1', seq), JSON.stringify(seq)).toBe('')
    }
  })

  it('ignores terminal protocol replies and handles bracketed paste and emoji safely', () => {
    for (const reply of ['\u001b[12;4R', '\u001b[?1;2c', '\u001b[I', '\u001b[<0;10;5M', '']) {
      expect(advanceImeContext('1', reply), JSON.stringify(reply)).toBeNull()
    }

    const pasted = advanceImeContext('', '\u001b[200~line1\nitem 42\u001b[201~')
    expect(pasted).toBe('42')
    expect(getTextareaContextValue(pasted ?? '')).toBe(' 42')

    const pastedTrailingSpace = advanceImeContext('1', '\u001b[200~42 \u001b[201~')
    expect(pastedTrailingSpace).toBe('')

    const withEmoji = advanceImeContext('1', '😀') ?? ''
    expect(getTextareaContextValue(withEmoji)).toBe(' 1😀')
    const afterBackspace = advanceImeContext(withEmoji, '\x7f') ?? ''
    expect(afterBackspace).toBe('1')
    expect(getTextareaContextValue(afterBackspace)).toBe(' 1')
  })

  it('caps context at 32 Unicode code points without splitting surrogate pairs', () => {
    const longAscii = advanceImeContext('', 'a'.repeat(40)) ?? ''
    expect(longAscii).toBe('a'.repeat(32))

    const emojis = '😀'.repeat(40)
    const capped = advanceImeContext('1', emojis) ?? ''
    expect([...capped]).toHaveLength(32)
    expect(capped).toBe('😀'.repeat(32))
    expect(capped.charCodeAt(0)).toBe(0xd83d)

    const afterWhitespace = advanceImeContext('old', `${'x'.repeat(40)} next`) ?? ''
    expect(afterWhitespace).toBe('next')
  })
})

describe('advanceImeContext: Kitty CSI-u decoding (flags=5/7/15/31)', () => {
  it('decodes Kitty CSI-u digits, associated text, shifted punctuation, and backspace', () => {
    let ctx = advanceImeContext('', '\u001b[49;;49u') ?? ''
    expect(ctx).toBe('1')
    expect(getTextareaContextValue(ctx)).toBe(' 1')

    // Key release (:3) must not clear or duplicate context.
    expect(advanceImeContext(ctx, '\u001b[49;1:3u')).toBeNull()
    expect(advanceImeContext(ctx, '\u001b[49;;49u\u001b[49;1:3u')).toBe('11')
    expect(advanceImeContext(ctx, '\u001b[58;1:3u')).toBeNull()
    expect(advanceImeContext(ctx, '\u001b[49:33;2:3u')).toBeNull()
    expect(advanceImeContext(ctx, '\u001b[?5u')).toBeNull()

    ctx = advanceImeContext('1', '\u001b[50;1u') ?? ''
    expect(ctx).toBe('12')
    ctx = advanceImeContext(ctx, '\u001b[49:33;2;33u') ?? ''
    expect(ctx).toBe('12!')
    expect(getTextareaContextValue(ctx)).toBe(' 12!')

    ctx = advanceImeContext('12', '\u001b[58:58;2u') ?? ''
    expect(getTextareaContextValue(ctx)).toBe(' 12:')

    // Shift+1 with CapsLock (mods = 1 + Shift(1) + CapsLock(64) = 66) still yields shifted '!'.
    ctx = advanceImeContext('', '\u001b[49:33;66u') ?? ''
    expect(ctx).toBe('!')

    // Plain and CapsLock-modified Kitty backspace pop a single code point; Shift+Backspace resets.
    ctx = advanceImeContext('12', '\u001b[127u') ?? ''
    expect(ctx).toBe('1')
    ctx = advanceImeContext(ctx, '\u001b[127;65u') ?? ''
    expect(ctx).toBe('')
    expect(advanceImeContext('12', '\u001b[127;2u')).toBe('')
  })

  it('clears or pops context appropriately for Kitty control, newline, repeat, and delete keys', () => {
    const base = advanceImeContext('', 'abc') ?? ''
    expect(advanceImeContext(base, '\u001b[127u')).toBe('ab')
    expect(advanceImeContext(base, '\u001b[127;1:1u')).toBe('ab')
    expect(advanceImeContext(base, '\u007f\u007f')).toBe('a')
    expect(advanceImeContext(base, '\u001b[127;1:2u\u001b[127;1:2u')).toBe('a')
    expect(advanceImeContext(base, '\u001b[127;3u')).toBe('')
    expect(advanceImeContext(base, '\u001b[115;5u')).toBe('')
    expect(advanceImeContext(base, '\u001b[13;5u')).toBe('')
    expect(advanceImeContext(base, '\u001b[13;2u')).toBe('')
    expect(advanceImeContext(base, '\u001b[13u')).toBe('')
    expect(advanceImeContext(base, '\u001b[57349u')).toBe('abc')
  })

  it('resets context on Kitty functional keys, out-of-range code points, and malformed CSI-u', () => {
    for (const seq of [
      '\u001b[57344u', // Kitty Escape functional key (>= 57344)
      '\u001b[57352u', // Kitty Up arrow functional key
      '\u001b[97;;1114112u', // Associated text > U+10FFFF
      '\u001b[97;;0u', // Associated text NUL
      '\u001b[97;;99999999999999999999u', // Associated text exceeds MAX_SAFE_INTEGER
      '\u001b[99999999999999999999u', // Key code exceeds MAX_SAFE_INTEGER
      '\u001b[13;1;1;1u', // More than 3 semicolon fields
    ]) {
      expect(advanceImeContext('123', seq), JSON.stringify(seq)).toBe('')
    }
  })
})
