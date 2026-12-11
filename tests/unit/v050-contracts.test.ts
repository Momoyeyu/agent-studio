import { describe, expect, it } from 'vitest'
import { SHORTCUT_REFERENCE_GROUPS } from '../../src/shared/keyboard-shortcuts.ts'
import { isCtrlXSubmitSeq, isKernelAnsweredTerminalReply } from '../../src/shared/terminal.ts'

describe('v0.5.0 shared contracts: kernel-answered terminal replies', () => {
  it('matches Kitty flags, XTVERSION, DA, and CPR replies (including batched replies)', () => {
    expect(isKernelAnsweredTerminalReply('\x1b[?0u')).toBe(true)
    expect(isKernelAnsweredTerminalReply('\x1b[?5u')).toBe(true)
    expect(isKernelAnsweredTerminalReply('\x1b[?7u')).toBe(true)
    expect(isKernelAnsweredTerminalReply('\x1bP>|xterm.js(6.0.0)\x1b\\')).toBe(true)
    expect(isKernelAnsweredTerminalReply('\x1b[?1;2c')).toBe(true)
    expect(isKernelAnsweredTerminalReply('\x1b[?62;22c')).toBe(true)
    expect(isKernelAnsweredTerminalReply('\x1b[1;1R')).toBe(true) // CPR at home position
    expect(isKernelAnsweredTerminalReply('\x1b[12;40R')).toBe(true)
    expect(isKernelAnsweredTerminalReply('\x1b[?1;1;1R')).toBe(true) // DECXCPR
    expect(isKernelAnsweredTerminalReply('\x1bP>|xterm.js(6.0.0)\x1b\\\x1b[?0u\x1b[?1;2c')).toBe(
      true
    )
  })

  it('does not match user keystrokes, legacy modified F3, or renderer-owned OSC color replies', () => {
    expect(isKernelAnsweredTerminalReply('')).toBe(false)
    expect(isKernelAnsweredTerminalReply('\x1b[120;5u')).toBe(false) // Ctrl+X (Kitty)
    expect(isKernelAnsweredTerminalReply('\x1b[115;5u')).toBe(false) // Ctrl+S (Kitty)
    expect(isKernelAnsweredTerminalReply('\x1b[13;5u')).toBe(false) // Ctrl+Enter (Kitty)
    expect(isKernelAnsweredTerminalReply('\x1b[98:66;6u')).toBe(false) // Ctrl+Shift+B
    expect(isKernelAnsweredTerminalReply('\x1b[27;9;107~')).toBe(false) // Cmd+K (modifyOtherKeys)
    expect(isKernelAnsweredTerminalReply('\x1b[1;5R')).toBe(false) // Ctrl+F3 (legacy)
    expect(isKernelAnsweredTerminalReply('\x1b[1;2R')).toBe(false) // Shift+F3 (legacy)
    expect(isKernelAnsweredTerminalReply('\x1b[1;16R')).toBe(false) // modified F3 (legacy)
    expect(isKernelAnsweredTerminalReply('\x1b[?1;2$y')).toBe(false) // DECRPM (renderer-owned)
    expect(isKernelAnsweredTerminalReply('\x1b]11;rgb:1a1a/1a1a/1a1a\x1b\\')).toBe(false) // OSC bg
    expect(isKernelAnsweredTerminalReply('\x1b[I')).toBe(false) // Focus in
    expect(isKernelAnsweredTerminalReply('\x18\x13')).toBe(false) // C0 Ctrl+X Ctrl+S
  })

  it('is stateless across repeated calls', () => {
    for (let i = 0; i < 3; i += 1) {
      expect(isKernelAnsweredTerminalReply('\x1b[1;5R')).toBe(false)
      expect(isKernelAnsweredTerminalReply('\x1b[24;80R')).toBe(true)
    }
  })

  it('recognizes coalesced Ctrl+X Ctrl+S / Ctrl+X Enter chunks', () => {
    expect(isCtrlXSubmitSeq('\x18\x13')).toBe(true)
    expect(isCtrlXSubmitSeq('\x18\r')).toBe(true)
    expect(isCtrlXSubmitSeq('\x1b[120;5u\x1b[115;5u')).toBe(true)
    expect(isCtrlXSubmitSeq('\x1b[120;5u\x1b[13u')).toBe(true)
    expect(isCtrlXSubmitSeq('\x18')).toBe(false)
    expect(isCtrlXSubmitSeq('\x13')).toBe(false)
    expect(isCtrlXSubmitSeq('\x18a')).toBe(false)
    expect(isCtrlXSubmitSeq('\x1b[120;5u\x1b[115;5:3u')).toBe(false)
    expect(isCtrlXSubmitSeq('\x1b[120;5u\x1b[97u')).toBe(false)
  })
})

describe('v0.5.0 shared contracts: shortcut reference registry', () => {
  it('provides non-empty platform-aware groups with unique IDs', () => {
    expect(SHORTCUT_REFERENCE_GROUPS.length).toBeGreaterThanOrEqual(2)
    const groupIds = new Set<string>()
    const itemIds = new Set<string>()
    for (const group of SHORTCUT_REFERENCE_GROUPS) {
      expect(groupIds.has(group.id)).toBe(false)
      groupIds.add(group.id)
      expect(group.title.length).toBeGreaterThan(0)
      expect(group.items.length).toBeGreaterThan(0)
      for (const item of group.items) {
        expect(itemIds.has(item.id)).toBe(false)
        itemIds.add(item.id)
        expect(item.description.length).toBeGreaterThan(0)
        expect(item.keys.darwin.length).toBeGreaterThan(0)
        expect(item.keys.win32.length).toBeGreaterThan(0)
      }
    }
  })
})
