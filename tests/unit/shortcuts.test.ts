import { describe, expect, it } from 'vitest'
import { encodeTerminalKey } from '../../src/kernel/input-writer.ts'
import {
  applyKittyKeyboardPop,
  applyKittyKeyboardPush,
  applyKittyKeyboardSet,
  buildKittyBufferRestoreSeq,
  createHandledShortcutTracker,
  createKittyKeyboardState,
  markShortcutKeyHandled,
  resetHandledShortcutTracker,
  resetKittyKeyboardState,
  resolveTerminalShortcut,
  restoreKittyKeyboardState,
  shouldActivateTerminalLink,
  shouldSuppressFollowUpKeyEvent,
  shouldSuppressTerminalMouseReport,
  shouldSuppressUnpairedKittyKeyup,
  swapKittyKeyboardBuffer,
  TERMINAL_LINK_URL_RE,
  type TerminalKeyEventLike,
  trackTerminalKeydown,
} from '../../src/renderer/src/components/terminal-shortcuts.ts'
import {
  createEmptySelectionMemory,
  parseSelectionMemory,
  pruneSelectionMemory,
  rememberNodeForTask,
  rememberTaskForProject,
  resolveProjectSelection,
  resolveProjectTaskId,
  resolveTaskNodeId,
  resolveTaskSelection,
  serializeSelectionMemory,
} from '../../src/renderer/src/selection-memory.ts'
import { classifyExternalUrl, isExecutableFilePath } from '../../src/shared/ipc.ts'
import {
  isBackspaceSeq,
  isDraftClearControlSeq,
  isForwardDeleteSeq,
  isKittyKeyReleaseSeq,
  isModifiedNewlineSeq,
  isSubmitEnterSeq,
  isTerminalProtocolReply,
  isWordDeleteSeq,
  stripTerminalInputControls,
  TERMINAL_CSI_SEQ_RE,
  TERMINAL_MODE_RESET,
  TERMINAL_SESSION_RESET,
} from '../../src/shared/terminal.ts'
import type { AgentNode, Project, Task } from '../../src/shared/types.ts'

describe('shared/terminal: Kitty CSI u & input sequence classifiers', () => {
  it('matches ECMA-48 CSI sequences including Kitty colon sub-parameters', () => {
    const input = 'a\u001b[98:66;6u b\u001b[49:33;2u c\u001b[13;1:3u d\u001b[?2004h e\u001b[!p'
    expect(input.match(TERMINAL_CSI_SEQ_RE)).toEqual([
      '\u001b[98:66;6u',
      '\u001b[49:33;2u',
      '\u001b[13;1:3u',
      '\u001b[?2004h',
      '\u001b[!p',
    ])
    TERMINAL_CSI_SEQ_RE.lastIndex = 0
    expect('\u001b[115;5u'.replace(TERMINAL_CSI_SEQ_RE, '')).toBe('')
  })

  it('detects Kitty key release events (flags=2 / flags=7) without matching press or repeat', () => {
    for (const seq of [
      '\u001b[115;5:3u',
      '\u001b[98:66;6:3u',
      '\u001b[13;1:3u',
      '\u001b[27;1:3u',
      '\u001b[3;1:3~',
      '\u001b[97;1:3u\u001b[98;1:3u',
    ]) {
      expect(isKittyKeyReleaseSeq(seq), JSON.stringify(seq)).toBe(true)
    }
    for (const seq of [
      '\u001b[115;5u',
      '\u001b[115;5:1u',
      '\u001b[115;5:2u',
      '\u001b[13u',
      '\u001b[13;5u',
      '\u001b[97;1:1u\u001b[98;1:3u',
      '\u0003',
      '\r',
      'abc',
      '',
    ]) {
      expect(isKittyKeyReleaseSeq(seq), JSON.stringify(seq)).toBe(false)
    }
  })

  it('recognizes terminal protocol replies including Kitty flag query CSI ? u', () => {
    for (const reply of [
      '\u001b[?5u',
      '\u001b[?0u',
      '\u001b[?31u',
      '\u001b[I',
      '\u001b[O',
      '\u001b[12;40R',
      '\u001b[?1;2c',
      '\u001b[>0;276;0c',
      '\u001b[?2004;1$y',
      '\u001b]11;rgb:1111/2222/3333\u0007',
      '\u001b[<0;12;5M',
      '\u001b[?5u\u001b[I',
    ]) {
      expect(isTerminalProtocolReply(reply), JSON.stringify(reply)).toBe(true)
    }
    for (const human of ['\u001b[115;5u', '\u001b[13u', '\u001b[13;5u', '\r', 'hello']) {
      expect(isTerminalProtocolReply(human), JSON.stringify(human)).toBe(false)
    }
  })

  it('classifies plain Enter vs modified newlines across legacy, Kitty, and modifyOtherKeys', () => {
    for (const enter of [
      '\r',
      '\r\r',
      '\u001b[13u',
      '\u001b[13;1u',
      '\u001b[13;1:1u',
      '\u001b[13;1:2u',
      '\u001b[13;65u',
      '\u001b[13;129u',
    ]) {
      expect(isSubmitEnterSeq(enter), JSON.stringify(enter)).toBe(true)
      expect(isModifiedNewlineSeq(enter), JSON.stringify(enter)).toBe(false)
    }
    for (const notSubmit of [
      '\n',
      '\u001b\r',
      '\u001b\n',
      '\u001b[13;2u',
      '\u001b[13;3u',
      '\u001b[13;5u',
      '\u001b[13;9u',
      '\u001b[13;1:3u',
      '\u001b[10u',
    ]) {
      expect(isSubmitEnterSeq(notSubmit), JSON.stringify(notSubmit)).toBe(false)
    }
    for (const newline of [
      '\n',
      '\u001b\r',
      '\u001b\n',
      '\u001b[13;2u',
      '\u001b[13;3u',
      '\u001b[13;5u',
      '\u001b[13;2:2u',
      '\u001b[10;2u',
      '\u001b[106;5u',
      '\u001b[74;2u',
      '\u001b[27;2;13~',
    ]) {
      expect(isModifiedNewlineSeq(newline), JSON.stringify(newline)).toBe(true)
    }
    expect(isModifiedNewlineSeq('\u001b[13;1:3u')).toBe(false)
    expect(isModifiedNewlineSeq('\u001b[13;65u')).toBe(false)
  })

  it('ignores CapsLock/NumLock modifiers while still detecting Shift+CapsLock as modified newline', () => {
    // Kitty modifier = 1 + bitmask (CapsLock=64, NumLock=128, Shift=1).
    expect(isSubmitEnterSeq('\u001b[13;193u')).toBe(true)
    expect(isModifiedNewlineSeq('\u001b[13;193u')).toBe(false)
    expect(isDraftClearControlSeq('\u001b[99;69u')).toBe(true) // Ctrl+C with CapsLock
    expect(isSubmitEnterSeq('\u001b[13;66u')).toBe(false) // Shift+Enter with CapsLock
    expect(isModifiedNewlineSeq('\u001b[13;66u')).toBe(true)
    expect(isKittyKeyReleaseSeq('\u001b[13;193:3u')).toBe(true)
  })

  it('rejects malformed, overflowing, or out-of-range Kitty CSI-u sequences safely', () => {
    for (const bad of [
      '\u001b[u',
      '\u001b[0u',
      '\u001b[99999999999999999999u',
      '\u001b[13;99999999999999999999u',
      '\u001b[13;1;1;1u',
      '\u001b[;1u',
      '\u001b[13xu',
    ]) {
      expect(isKittyKeyReleaseSeq(bad), JSON.stringify(bad)).toBe(false)
      expect(isSubmitEnterSeq(bad), JSON.stringify(bad)).toBe(false)
      expect(isModifiedNewlineSeq(bad), JSON.stringify(bad)).toBe(false)
      expect(isDraftClearControlSeq(bad), JSON.stringify(bad)).toBe(false)
      expect(isForwardDeleteSeq(bad), JSON.stringify(bad)).toBe(false)
    }
  })

  it('resets leaked TUI modes without erasing scrollback, and clears screen only on session reset', () => {
    for (const seq of [
      '\u001b[?1049l', // leave alternate screen
      '\u001b[?2004l', // bracketed paste off
      '\u001b[?1000l', // mouse tracking off
      '\u001b[<u', // pop Kitty keyboard flags
      '\u001b[=0;1u', // set Kitty keyboard flags to 0
      '\u001b[>4m', // disable modifyOtherKeys
      '\u001b[?25h', // show cursor
      '\u001b[0m', // reset SGR
    ]) {
      expect(TERMINAL_MODE_RESET).toContain(seq)
    }
    expect(TERMINAL_MODE_RESET).not.toContain('\u001b[2J')
    expect(TERMINAL_SESSION_RESET.startsWith(TERMINAL_MODE_RESET)).toBe(true)
    expect(TERMINAL_SESSION_RESET.endsWith('\u001b[2J\u001b[3J\u001b[H')).toBe(true)
  })

  it('classifies draft-clear controls in legacy & Kitty forms without matching Ctrl+Shift+C', () => {
    for (const seq of [
      '\u0003',
      '\u0015',
      '\u0004',
      '\u0013',
      '\u001b',
      '\u001b[99;5u',
      '\u001b[117;5u',
      '\u001b[100;5u',
      '\u001b[115;5u',
      '\u001b[115;5:2u',
      '\u001b[27u',
      '\u001b[27;1u',
    ]) {
      expect(isDraftClearControlSeq(seq), JSON.stringify(seq)).toBe(true)
    }
    for (const seq of [
      '\u001b[99;7u',
      '\u001b[67:99;6u',
      '\u001b[115;7u',
      '\u001b[115;3u',
      '\u001b[120;5u',
      '\u001b[27;2u',
      '\u001b[27;1:3u',
      '\u001b[99;5:3u',
      '\u001b[A',
    ]) {
      expect(isDraftClearControlSeq(seq), JSON.stringify(seq)).toBe(false)
    }
  })

  it('classifies backspace and forward-delete across legacy and Kitty encodings', () => {
    for (const seq of [
      '\u007f',
      '\b',
      '\u007f\u007f',
      '\u001b[127u',
      '\u001b[8u',
      '\u001b[127;1u',
      '\u001b[127;3u',
      '\u001b[127;1:2u',
    ]) {
      expect(isBackspaceSeq(seq), JSON.stringify(seq)).toBe(true)
    }
    for (const seq of ['\u001b[127;1:3u', '\u001b[3~', '\u001b[57349u', '\r']) {
      expect(isBackspaceSeq(seq), JSON.stringify(seq)).toBe(false)
    }
    for (const seq of [
      '\u001b[3~',
      '\u001b[3;5~',
      '\u001b[3;1:2~',
      '\u001b[57349u',
      '\u001b[57349;1u',
      '\u001b[57349;5u',
    ]) {
      expect(isForwardDeleteSeq(seq), JSON.stringify(seq)).toBe(true)
    }
    for (const seq of ['\u007f', '\u001b[127u', '\u001b[3;1:3~', '\u001b[57349;1:3u']) {
      expect(isForwardDeleteSeq(seq), JSON.stringify(seq)).toBe(false)
    }
  })

  it('classifies legacy and Kitty word deletes separately from single-character deletes', () => {
    for (const seq of [
      '\u001b\u007f',
      '\u001b\b',
      '\u001b\u007f\u001b\u007f',
      '\u001b[127;3u',
      '\u001b[8;5u',
      '\u001b[3;3~',
      '\u001b[57349;3u',
    ]) {
      expect(isWordDeleteSeq(seq), JSON.stringify(seq)).toBe(true)
    }
    for (const seq of [
      '',
      '\u007f',
      '\b',
      '\u001b[127u',
      '\u001b[127;1u',
      '\u001b[127;3:3u',
      '\u001b[3~',
      '\u001b[A',
      'a',
    ]) {
      expect(isWordDeleteSeq(seq), JSON.stringify(seq)).toBe(false)
    }
  })

  it('strips OSC, APC, CSI colon sequences, C1 CSI, SS3, ESC pairs and control code points', () => {
    const noisy = [
      '\u001b]8;;https://example.com\u0007',
      '打开',
      '\u001b]8;;\u001b\\',
      '\u001b_Gf=100,t=d;AAAA\u001b\\',
      '\u001b[98:66;6u',
      '\u009b31m',
      '\u001bOA',
      '\u001bb',
      '中文🚀ok',
      '\u0003\u0013\u007f\u0085',
    ].join('')
    expect(stripTerminalInputControls(noisy)).toBe('打开中文🚀ok')
  })
})

const keyEvent = (overrides: Partial<TerminalKeyEventLike>): TerminalKeyEventLike => ({
  key: '',
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  type: 'keydown',
  ...overrides,
})

const macCtx = (kittyFlags = 0, hasSelection = false) => ({
  platform: 'darwin',
  hasSelection,
  kittyFlags,
})
const winCtx = (kittyFlags = 0, hasSelection = false) => ({
  platform: 'win32',
  hasSelection,
  kittyFlags,
})

describe('terminal-shortcuts: Kitty state machine', () => {
  it('maintains independent main/alt stacks with 16-entry eviction and set modes', () => {
    const state = createKittyKeyboardState()
    applyKittyKeyboardPush(state, 5, false)
    expect(state.flags).toBe(5)
    expect(state.mainStack).toEqual([0])

    swapKittyKeyboardBuffer(state, true)
    expect(state.flags).toBe(0)
    expect(state.mainFlags).toBe(5)

    applyKittyKeyboardPush(state, 7, true)
    applyKittyKeyboardPush(state, 15, true)
    expect(state.flags).toBe(15)
    expect(state.altStack).toEqual([0, 7])

    applyKittyKeyboardPop(state, 1, true)
    expect(state.flags).toBe(7)
    applyKittyKeyboardSet(state, 8, 2)
    expect(state.flags).toBe(15)
    applyKittyKeyboardSet(state, 8, 3)
    expect(state.flags).toBe(7)
    applyKittyKeyboardSet(state, 1, 1)
    expect(state.flags).toBe(1)
    applyKittyKeyboardPop(state, 5, true)
    expect(state.flags).toBe(0)
    expect(state.altStack).toEqual([])

    swapKittyKeyboardBuffer(state, false)
    expect(state.flags).toBe(5)
    applyKittyKeyboardPop(state, 1, false)
    expect(state.flags).toBe(0)

    for (let i = 1; i <= 20; i += 1) applyKittyKeyboardPush(state, i, false)
    expect(state.mainStack).toHaveLength(16)
    expect(state.mainStack[0]).toBe(4)
    expect(state.flags).toBe(20)

    resetKittyKeyboardState(state)
    expect(state).toEqual(createKittyKeyboardState())

    expect(buildKittyBufferRestoreSeq(5, [])).toBe('\u001b[=5;1u')
    expect(buildKittyBufferRestoreSeq(0, [])).toBe('\u001b[=0;1u')
    expect(buildKittyBufferRestoreSeq(13, [0, 9])).toBe('\u001b[=0;1u\u001b[>9u\u001b[>13u')
    const replay = createKittyKeyboardState()
    for (const [flags, stack] of [
      [5, []],
      [0, []],
      [13, [0, 9]],
      [3, [0, 1]],
    ] as const) {
      resetKittyKeyboardState(replay)
      const seq = buildKittyBufferRestoreSeq(flags, stack)
      for (const token of seq.match(TERMINAL_CSI_SEQ_RE) ?? []) {
        if (token.startsWith('\u001b[>')) {
          applyKittyKeyboardPush(replay, Number(token.slice(3, -1)), false)
        } else {
          applyKittyKeyboardSet(replay, Number(token.slice(3, -3)), 1)
        }
      }
      expect(replay.flags).toBe(flags)
      expect(replay.mainStack).toEqual(stack)
    }

    restoreKittyKeyboardState(state, {
      main_flags: 7,
      main_stack: [0, 5],
      alt_flags: 13,
      alt_stack: [0, 9],
      alt_active: true,
    })
    expect(state).toEqual({
      flags: 13,
      mainFlags: 7,
      altFlags: 13,
      mainStack: [0, 5],
      altStack: [0, 9],
    })

    // Re-asserting ?1049h while already in alt buffer must not swap main/alt flags.
    swapKittyKeyboardBuffer(state, true, true)
    expect(state.flags).toBe(13)
    expect(state.mainFlags).toBe(7)
    swapKittyKeyboardBuffer(state, false, true)
    expect(state.flags).toBe(7)
    expect(state.altFlags).toBe(13)

    restoreKittyKeyboardState(state, {
      main_flags: Number.NaN,
      main_stack: [1, ...Array.from({ length: 20 }, (_, i) => i + 2)],
      alt_flags: 99,
      alt_stack: [],
      alt_active: false,
    })
    expect(state.flags).toBe(0)
    expect(state.mainStack).toHaveLength(16)
    expect(state.altFlags).toBe(99 & 0x1f)
  })

  it('popping the last entry restores a non-zero base flags value', () => {
    const state = createKittyKeyboardState()
    applyKittyKeyboardSet(state, 5, 1)
    applyKittyKeyboardPush(state, 9, false)
    applyKittyKeyboardPush(state, 15, false)
    expect(state.mainStack).toEqual([5, 9])

    applyKittyKeyboardPop(state, 1, false)
    expect(state.flags).toBe(9)
    applyKittyKeyboardPop(state, 1, false)
    expect(state.flags).toBe(5)
    // Only popping PAST an empty stack resets flags to 0.
    applyKittyKeyboardPop(state, 1, false)
    expect(state.flags).toBe(0)
  })
})

describe('terminal-shortcuts: macOS & Windows shortcut matrix', () => {
  it('handles macOS Cmd+C/V/K/Arrows/Backspace in legacy and Kitty modes', () => {
    const cmdC = keyEvent({ key: 'c', code: 'KeyC', metaKey: true })
    expect(resolveTerminalShortcut(cmdC, macCtx(0, true))).toEqual({ type: 'copy' })
    expect(resolveTerminalShortcut(cmdC, macCtx(0, false))).toEqual({ type: 'ignore' })
    expect(resolveTerminalShortcut(cmdC, macCtx(5, false))).toEqual({ type: 'ignore' })
    expect(
      resolveTerminalShortcut(
        keyEvent({ key: 'Unidentified', code: 'KeyC', metaKey: true }),
        macCtx(5, true)
      )
    ).toEqual({ type: 'copy' })

    expect(resolveTerminalShortcut(keyEvent({ key: 'v', metaKey: true }), macCtx(5))).toEqual({
      type: 'paste',
    })
    expect(resolveTerminalShortcut(keyEvent({ key: 'k', metaKey: true }), macCtx(0))).toEqual({
      type: 'send',
      data: '\u001b[27;9;107~',
    })
    expect(resolveTerminalShortcut(keyEvent({ key: 'k', metaKey: true }), macCtx(5))).toEqual({
      type: 'send',
      data: '\u001b[107;9u',
    })
    for (const flags of [0, 5, 7]) {
      expect(
        resolveTerminalShortcut(keyEvent({ key: 'ArrowLeft', metaKey: true }), macCtx(flags))
      ).toEqual({ type: 'send', data: '\u0001' })
      expect(
        resolveTerminalShortcut(keyEvent({ key: 'ArrowRight', metaKey: true }), macCtx(flags))
      ).toEqual({ type: 'send', data: '\u0005' })
      expect(
        resolveTerminalShortcut(keyEvent({ key: 'Backspace', metaKey: true }), macCtx(flags))
      ).toEqual({ type: 'send', data: '\u0015' })
    }
  })

  it('routes macOS Option word navigation in legacy and defers to xterm Kitty encoder when active', () => {
    expect(
      resolveTerminalShortcut(keyEvent({ key: 'ArrowLeft', altKey: true }), macCtx(0))
    ).toEqual({
      type: 'send',
      data: '\u001bb',
    })
    expect(
      resolveTerminalShortcut(keyEvent({ key: 'ArrowRight', altKey: true }), macCtx(0))
    ).toEqual({ type: 'send', data: '\u001bf' })
    expect(
      resolveTerminalShortcut(keyEvent({ key: 'Backspace', altKey: true }), macCtx(0))
    ).toEqual({ type: 'send', data: '\u001b\u007f' })

    for (const key of ['ArrowLeft', 'ArrowRight', 'Backspace']) {
      expect(resolveTerminalShortcut(keyEvent({ key, altKey: true }), macCtx(5))).toEqual({
        type: 'passthrough',
      })
    }
  })

  it('passes through Shift+Enter in Kitty, sends ESC+CR in legacy, and never swallows CLI chords', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      const ctx = (kittyFlags: number) => ({ platform, hasSelection: false, kittyFlags })
      expect(resolveTerminalShortcut(keyEvent({ key: 'Enter', shiftKey: true }), ctx(0))).toEqual({
        type: 'send',
        data: '\u001b\r',
      })
      expect(resolveTerminalShortcut(keyEvent({ key: 'Enter', shiftKey: true }), ctx(5))).toEqual({
        type: 'passthrough',
      })
      for (const evt of [
        keyEvent({ key: 's', ctrlKey: true }),
        keyEvent({ key: 'x', ctrlKey: true }),
        keyEvent({ key: 'r', ctrlKey: true }),
        keyEvent({ key: 'o', ctrlKey: true }),
        keyEvent({ key: 'g', ctrlKey: true }),
        keyEvent({ key: 't', ctrlKey: true }),
        keyEvent({ key: 'Enter', ctrlKey: true }),
        keyEvent({ key: 'Enter', altKey: true }),
        keyEvent({ key: 'Tab', shiftKey: true }),
        keyEvent({ key: 'p', altKey: true }),
        keyEvent({ key: 'v', ctrlKey: true }),
      ]) {
        if (platform !== 'darwin' && evt.key === 'v' && evt.ctrlKey) continue
        expect(resolveTerminalShortcut(evt, ctx(0))).toEqual({ type: 'passthrough' })
        expect(resolveTerminalShortcut(evt, ctx(5))).toEqual({ type: 'passthrough' })
      }
    }
  })

  it('handles Windows Ctrl+C selection vs SIGINT, Ctrl+V text vs image fallback, and Shift chords', () => {
    const ctrlC = keyEvent({ key: 'c', ctrlKey: true })
    expect(resolveTerminalShortcut(ctrlC, winCtx(0, true))).toEqual({ type: 'copy' })
    expect(resolveTerminalShortcut(ctrlC, winCtx(5, true))).toEqual({ type: 'copy' })
    expect(resolveTerminalShortcut(ctrlC, winCtx(0, false))).toEqual({ type: 'passthrough' })
    expect(resolveTerminalShortcut(ctrlC, winCtx(5, false))).toEqual({ type: 'passthrough' })

    const ctrlV = keyEvent({ key: 'v', ctrlKey: true })
    expect(resolveTerminalShortcut(ctrlV, winCtx(0))).toEqual({
      type: 'paste-or-ctrl-v',
      fallbackData: '\u0016',
    })
    expect(resolveTerminalShortcut(ctrlV, winCtx(5))).toEqual({
      type: 'paste-or-ctrl-v',
      fallbackData: '\u001b[118;5u',
    })

    expect(
      resolveTerminalShortcut(
        keyEvent({ key: 'C', ctrlKey: true, shiftKey: true }),
        winCtx(5, false)
      )
    ).toEqual({ type: 'copy' })
    expect(
      resolveTerminalShortcut(keyEvent({ key: 'V', ctrlKey: true, shiftKey: true }), winCtx(5))
    ).toEqual({ type: 'paste' })
    expect(resolveTerminalShortcut(keyEvent({ key: 'Insert', ctrlKey: true }), winCtx(0))).toEqual({
      type: 'copy',
    })
    expect(resolveTerminalShortcut(keyEvent({ key: 'Insert', shiftKey: true }), winCtx(0))).toEqual(
      { type: 'paste' }
    )
  })

  it('passes through IME composition and non-keydown events', () => {
    for (const evt of [
      keyEvent({ key: 'v', metaKey: true, isComposing: true }),
      keyEvent({ key: 'v', metaKey: true, keyCode: 229 }),
      keyEvent({ key: 'Process', metaKey: true }),
      keyEvent({ key: 'Enter', shiftKey: true, type: 'keyup' }),
    ]) {
      expect(resolveTerminalShortcut(evt, macCtx(0))).toEqual({ type: 'passthrough' })
      expect(resolveTerminalShortcut(evt, winCtx(0))).toEqual({ type: 'passthrough' })
    }
  })

  it('suppresses follow-up keypress/keyup for handled shortcuts by physical key identity', () => {
    const tracker = createHandledShortcutTracker()
    markShortcutKeyHandled({ key: 'c', code: 'KeyC', keyCode: 67 }, tracker)
    expect(
      shouldSuppressFollowUpKeyEvent(
        { type: 'keypress', key: 'c', code: 'KeyC', keyCode: 67 },
        tracker
      )
    ).toBe(true)
    expect(
      shouldSuppressFollowUpKeyEvent(
        { type: 'keydown', key: 'x', code: 'KeyX', keyCode: 88 },
        tracker
      )
    ).toBe(false)
    expect(
      shouldSuppressFollowUpKeyEvent(
        { type: 'keyup', key: 'c', code: 'KeyC', keyCode: 67 },
        tracker
      )
    ).toBe(true)
    expect(
      shouldSuppressFollowUpKeyEvent(
        { type: 'keyup', key: 'c', code: 'KeyC', keyCode: 67 },
        tracker
      )
    ).toBe(false)

    markShortcutKeyHandled({ key: 'v', code: 'KeyV', keyCode: 86 }, tracker)
    resetHandledShortcutTracker(tracker)
    expect(
      shouldSuppressFollowUpKeyEvent(
        { type: 'keyup', key: 'v', code: 'KeyV', keyCode: 86 },
        tracker
      )
    ).toBe(false)
  })
})

describe('terminal-shortcuts: link URL regex & mouse tracking bypass', () => {
  const linksIn = (text: string): string[] => {
    TERMINAL_LINK_URL_RE.lastIndex = 0
    return text.match(TERMINAL_LINK_URL_RE) ?? []
  }

  it('matches http/https/file URLs while excluding CJK prose and fullwidth punctuation', () => {
    expect(
      linksIn('详见https://example.com/docs，下一步看http://localhost:3000/a?b=1#top。')
    ).toEqual(['https://example.com/docs', 'http://localhost:3000/a?b=1#top'])
    expect(linksIn('文件位于 file:///Users/dev/notes.md（含说明）和【https://a.com/x】！')).toEqual(
      ['file:///Users/dev/notes.md', 'https://a.com/x']
    )
    expect(linksIn('“https://a.com/quoted”とhttps://b.com/テスト')).toEqual([
      'https://a.com/quoted',
      'https://b.com/',
    ])
  })

  it('keeps balanced parentheses inside URLs and strips enclosing brackets and trailing punctuation', () => {
    expect(linksIn('(https://en.wikipedia.org/wiki/Rust_(programming_language))')).toEqual([
      'https://en.wikipedia.org/wiki/Rust_(programming_language)',
    ])
    expect(linksIn('[https://example.com/a(b)c].')).toEqual(['https://example.com/a(b)c'])
    expect(linksIn('Visit https://example.com/path, then https://example.com/next!')).toEqual([
      'https://example.com/path',
      'https://example.com/next',
    ])
    expect(linksIn('www.example.com javascript:alert(1) https://')).toEqual([])
  })

  it('suppresses SGR mouse reports on primary link clicks unless selection modifier is held', () => {
    const base = { hoveringLink: true, mouseTrackingActive: true }
    expect(
      shouldSuppressTerminalMouseReport(
        { button: 0, altKey: false, shiftKey: false },
        {
          platform: 'darwin',
          ...base,
        }
      )
    ).toBe(true)
    expect(
      shouldSuppressTerminalMouseReport(
        { button: 0, altKey: true, shiftKey: false },
        {
          platform: 'darwin',
          ...base,
        }
      )
    ).toBe(false)
    expect(
      shouldSuppressTerminalMouseReport(
        { button: 0, altKey: false, shiftKey: true },
        {
          platform: 'win32',
          ...base,
        }
      )
    ).toBe(false)
    expect(
      shouldSuppressTerminalMouseReport(
        { button: 2, altKey: false, shiftKey: false },
        {
          platform: 'win32',
          ...base,
        }
      )
    ).toBe(false)
    expect(
      shouldSuppressTerminalMouseReport(
        { button: 0, altKey: false, shiftKey: false },
        {
          platform: 'darwin',
          hoveringLink: false,
          mouseTrackingActive: true,
        }
      )
    ).toBe(false)
    expect(
      shouldSuppressTerminalMouseReport(
        { button: 0, altKey: false, shiftKey: false },
        {
          platform: 'darwin',
          hoveringLink: true,
          mouseTrackingActive: false,
        }
      )
    ).toBe(false)
  })
})

describe('shared/ipc: external URL allowlist & executable file guard', () => {
  it('allows http/https/mailto and local file URLs including Windows drive paths', () => {
    expect(classifyExternalUrl('https://example.com/a?b=1')).toEqual({
      kind: 'external',
      url: 'https://example.com/a?b=1',
    })
    expect(classifyExternalUrl('  http://localhost:5173/docs  ')).toEqual({
      kind: 'external',
      url: 'http://localhost:5173/docs',
    })
    expect(classifyExternalUrl('mailto:dev@example.com')).toEqual({
      kind: 'external',
      url: 'mailto:dev@example.com',
    })
    expect(classifyExternalUrl('file:///Users/dev/project/notes.md')).toEqual({
      kind: 'file',
      url: 'file:///Users/dev/project/notes.md',
    })
    expect(classifyExternalUrl('file:///C:/Users/dev/notes.md')?.kind).toBe('file')
    expect(classifyExternalUrl('file://localhost/tmp/notes.md')?.kind).toBe('file')
    expect(classifyExternalUrl('file://LOCALHOST/C:/Users/dev/notes.md')?.kind).toBe('file')
  })

  it('enforces the 8192-character URL length boundary', () => {
    const prefix = 'https://example.com/'
    const exact = `${prefix}${'a'.repeat(8192 - prefix.length)}`
    expect(exact).toHaveLength(8192)
    expect(classifyExternalUrl(exact)).toEqual({ kind: 'external', url: exact })
    expect(classifyExternalUrl(`${exact}a`)).toBeNull()
    expect(classifyExternalUrl(`  ${exact}a  `)).toBeNull()
  })

  it('blocks dangerous protocols, remote file hosts, traversal encodings, and malformed inputs', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'ms-msdt:/id PCWDiagnostic',
      'search-ms:query=evil',
      'file://evil.example.com/share/payload.exe',
      'file:///',
      'file:///tmp/%2e%2e%2fetc/passwd',
      'file:///C:/foo%5c..%5cWindows/System32/cmd.exe',
      'file:///tmp/bad%00.txt',
      'mailto:not-an-address',
      'https://',
      'https://example.com/\nInjected',
      'https://example.com/\u0000',
      `https://example.com/${'a'.repeat(8200)}`,
      '',
      '   ',
      42,
      null,
      undefined,
    ]) {
      expect(classifyExternalUrl(bad), String(bad)).toBeNull()
    }
  })

  it('flags Windows/macOS executables, scripts, bundles, and installers case-insensitively', () => {
    for (const p of [
      'C:\\Users\\dev\\Downloads\\setup.EXE',
      'C:\\tools\\run.cmd',
      'C:\\tools\\setup.exe\\',
      'build.bat',
      'scripts/deploy.ps1',
      'autorun.scr',
      'payload.hta',
      'shortcut.lnk',
      '/tmp/install.pkg',
      '/tmp/image.dmg',
      '/Applications/Example.app',
      '/Applications/Example.app/',
      '/Users/dev/run.command',
      '/home/dev/script.SH',
      'wscript.js',
      'C:\\tools\\build.PY',
      'C:\\tools\\gui.pyw',
      '/usr/local/bin/regex.pl',
      '/Users/dev/Rakefile.rb',
      '/Users/dev/Downloads/tool.jar',
    ]) {
      expect(isExecutableFilePath(p), p).toBe(true)
    }
    for (const p of [
      '/Users/dev/notes.md',
      'C:\\Users\\dev\\main.ts',
      'C:\\Users\\dev\\App.tsx',
      'README.txt',
      'archive.tar.gz',
      '/usr/local/bin/mytool',
      '/Users/dev/.bashrc',
      '.sh',
      '/tmp/folder.exe/notes.txt',
      '   ',
      '/',
      '',
      null,
    ]) {
      expect(isExecutableFilePath(p), String(p)).toBe(false)
    }
  })
})

describe('selection-memory: per-project Task & Node restoration', () => {
  const projects = [{ id: 'projA' }, { id: 'projB' }] satisfies Array<Pick<Project, 'id'>>
  const tasks = [
    { id: 'a-task1', project_id: 'projA', root_node_id: 'a-root1' },
    { id: 'a-task2', project_id: 'projA', root_node_id: 'a-root2' },
    { id: 'b-task1', project_id: 'projB', root_node_id: 'b-root1' },
  ] as Task[]
  const nodes = [
    { id: 'a-root1', task_id: 'a-task1', parent_id: null },
    { id: 'a-root2', task_id: 'a-task2', parent_id: null },
    { id: 'a-worker', task_id: 'a-task2', parent_id: 'a-root2' },
    { id: 'b-root1', task_id: 'b-task1', parent_id: null },
    { id: 'b-worker', task_id: 'b-task1', parent_id: 'b-root1' },
  ] as AgentNode[]

  it('restores Project A(task2, worker) after switching A → B → A', () => {
    let mem = createEmptySelectionMemory()
    mem = rememberTaskForProject(mem, 'projA', 'a-task2')
    mem = rememberNodeForTask(mem, 'a-task2', 'a-worker')
    mem = rememberTaskForProject(mem, 'projB', 'b-task1')
    mem = rememberNodeForTask(mem, 'b-task1', 'b-worker')

    expect(resolveProjectSelection('projA', tasks, nodes, mem)).toEqual({
      projectId: 'projA',
      taskId: 'a-task2',
      nodeId: 'a-worker',
    })
    expect(resolveProjectSelection('projB', tasks, nodes, mem)).toEqual({
      projectId: 'projB',
      taskId: 'b-task1',
      nodeId: 'b-worker',
    })
    expect(rememberTaskForProject(mem, 'projA', 'a-task2')).toBe(mem)
  })

  it('skips archived tasks even when pinned and remembers their Agent for restoration', () => {
    const mem = rememberNodeForTask(
      rememberTaskForProject(createEmptySelectionMemory(), 'projA', 'a-task2'),
      'a-task2',
      'a-worker'
    )
    const archived = tasks.map((task) =>
      task.id === 'a-task2' ? { ...task, archived_at: 15, pinned_at: 5 } : task
    )
    expect(resolveProjectSelection('projA', archived, nodes, mem)).toEqual({
      projectId: 'projA',
      taskId: 'a-task1',
      nodeId: 'a-root1',
    })
    expect(resolveTaskSelection('a-task2', archived, nodes, mem)).toEqual({
      projectId: 'projA',
      taskId: null,
      nodeId: null,
    })
    expect(resolveProjectSelection('projA', archived.slice(1), nodes, mem)).toEqual({
      projectId: 'projA',
      taskId: null,
      nodeId: null,
    })
    const pruned = pruneSelectionMemory(mem, projects, archived, nodes)
    expect(resolveTaskSelection('a-task2', tasks, nodes, pruned).nodeId).toBe('a-worker')
  })

  it('falls back to latest task when remembered task is deleted, and prunes stale entries', () => {
    let mem = rememberTaskForProject(createEmptySelectionMemory(), 'projA', 'a-task1')
    mem = rememberNodeForTask(mem, 'a-task1', 'a-root1')
    mem = rememberTaskForProject(mem, 'projA', 'a-task2')
    const remainingTasks = tasks.filter((t) => t.id !== 'a-task2')
    const remainingNodes = nodes.filter((n) => n.task_id !== 'a-task2')

    expect(
      resolveProjectTaskId(
        remainingTasks.filter((t) => t.project_id === 'projA'),
        'a-task2'
      )
    ).toBe('a-task1')
    expect(resolveProjectSelection('projA', remainingTasks, remainingNodes, mem).nodeId).toBe(
      'a-root1'
    )

    const pruned = pruneSelectionMemory(mem, projects, remainingTasks, remainingNodes)
    expect(pruned.lastNodeByTask['a-task2']).toBeUndefined()
  })

  it('falls back to root when remembered node is deleted and remembers newly created tasks', () => {
    let mem = rememberNodeForTask(createEmptySelectionMemory(), 'a-task2', 'a-worker')
    const withoutWorker = nodes.filter((n) => n.id !== 'a-worker')
    expect(resolveTaskNodeId(withoutWorker, 'a-worker', 'a-root2')).toBe('a-root2')
    expect(resolveTaskSelection('a-task2', tasks, withoutWorker, mem).nodeId).toBe('a-root2')

    mem = rememberTaskForProject(mem, 'projA', 'a-task3')
    mem = rememberNodeForTask(mem, 'a-task3', 'a-root3')
    expect(mem.lastTaskByProject.projA).toBe('a-task3')
    expect(mem.lastNodeByTask['a-task3']).toBe('a-root3')

    const cleared = rememberNodeForTask(mem, 'a-task3', null)
    expect(Object.hasOwn(cleared.lastNodeByTask, 'a-task3')).toBe(false)
  })

  it('survives corrupt JSON, prototype pollution keys, and caps stored entries', () => {
    expect(parseSelectionMemory('{not json')).toEqual(createEmptySelectionMemory())
    expect(parseSelectionMemory('[]')).toEqual(createEmptySelectionMemory())
    expect(parseSelectionMemory('null')).toEqual(createEmptySelectionMemory())

    const hostile = JSON.stringify({
      lastTaskByProject: JSON.parse(
        '{"__proto__":"evil","constructor":"evil","projA":"a-task2","": "x", "bad": 9}'
      ),
      lastNodeByTask: JSON.parse('{"prototype":"evil","a-task2":"a-worker"}'),
    })
    const parsed = parseSelectionMemory(hostile)
    expect(parsed.lastTaskByProject).toEqual({ projA: 'a-task2' })
    expect(parsed.lastNodeByTask).toEqual({ 'a-task2': 'a-worker' })
    expect(({} as Record<string, unknown>).projA).toBeUndefined()
    expect(resolveProjectSelection('__proto__', tasks, nodes, parsed)).toEqual({
      projectId: '__proto__',
      taskId: null,
      nodeId: null,
    })
    expect(rememberTaskForProject(parsed, '__proto__', 'x')).toBe(parsed)

    const many: Record<string, string> = {}
    for (let i = 0; i < 260; i += 1) many[`p${i}`] = `t${i}`
    const capped = parseSelectionMemory(
      serializeSelectionMemory({ lastTaskByProject: many, lastNodeByTask: {} })
    )
    expect(Object.keys(capped.lastTaskByProject)).toHaveLength(200)
    expect(capped.lastTaskByProject.p59).toBeUndefined()
    expect(capped.lastTaskByProject.p60).toBe('t60')
    expect(capped.lastTaskByProject.p259).toBe('t259')
  })
})

describe('input-writer: encodeTerminalKey Kitty vs legacy', () => {
  it('encodes CSI cursor keys in normal mode and SS3 cursor keys in DECCKM application mode', () => {
    const expected: Array<[string, string, string]> = [
      ['up', '\u001b[A', '\u001bOA'],
      ['down', '\u001b[B', '\u001bOB'],
      ['right', '\u001b[C', '\u001bOC'],
      ['left', '\u001b[D', '\u001bOD'],
      ['home', '\u001b[H', '\u001bOH'],
      ['end', '\u001b[F', '\u001bOF'],
      ['ArrowDown', '\u001b[B', '\u001bOB'],
    ]
    for (const [key, csi, ss3] of expected) {
      expect(encodeTerminalKey(key, false)).toBe(csi)
      expect(encodeTerminalKey(key, true)).toBe(ss3)
    }
  })

  it('encodes Enter, Esc, Tab, Shift+Tab, Space, Backspace, Delete, paging and function keys', () => {
    const cases: Array<[string, string]> = [
      ['enter', '\r'],
      ['Return', '\r'],
      ['esc', '\u001b'],
      ['escape', '\u001b'],
      ['tab', '\t'],
      ['shift+tab', '\u001b[Z'],
      ['Shift + Tab', '\u001b[Z'],
      ['backtab', '\u001b[Z'],
      ['space', ' '],
      ['backspace', '\u007f'],
      ['delete', '\u001b[3~'],
      ['pageup', '\u001b[5~'],
      ['pagedown', '\u001b[6~'],
      ['f1', '\u001bOP'],
      ['f4', '\u001bOS'],
      ['f5', '\u001b[15~'],
      ['f12', '\u001b[24~'],
    ]
    for (const [key, encoded] of cases) {
      expect(encodeTerminalKey(key, false), key).toBe(encoded)
      expect(encodeTerminalKey(key, true), key).toBe(encoded)
    }
  })

  it('encodes Ctrl and Alt/Meta/Opt modifiers and passes through single printable characters', () => {
    expect(encodeTerminalKey('ctrl+c', false)).toBe('\u0003')
    expect(encodeTerminalKey('Control+D', false)).toBe('\u0004')
    expect(encodeTerminalKey('ctrl+z', true)).toBe('\u001a')
    expect(encodeTerminalKey('ctrl+[', false)).toBe('\u001b')
    expect(encodeTerminalKey('ctrl+space', false)).toBe('\u0000')
    expect(encodeTerminalKey('ctrl+@', false)).toBe('\u0000')
    expect(encodeTerminalKey('alt+b', false)).toBe('\u001bb')
    expect(encodeTerminalKey('meta+x', true)).toBe('\u001bx')
    expect(encodeTerminalKey('opt+1', false)).toBe('\u001b1')
    for (const ch of ['a', '1', 'y', '?', '中', '\r', '\n', '\t', '\u001b']) {
      expect(encodeTerminalKey(ch, false)).toBe(ch)
    }
  })

  it('rejects empty and unsupported key combinations', () => {
    for (const bad of ['', '   ', 'f13', 'ctrl+ab', 'super+x']) {
      expect(() => encodeTerminalKey(bad, false), bad).toThrow()
    }
  })

  it('encodes Ctrl+Shift+<letter> and Alt+Enter across legacy and Kitty alternate-key flags', () => {
    expect(encodeTerminalKey('ctrl+shift+a', false, 0)).toBe('\u0001')
    expect(encodeTerminalKey('alt+enter', false, 0)).toBe('\u001b\r')
    expect(encodeTerminalKey('ctrl+shift+b', false, 0)).toBe('\u0002')
    expect(encodeTerminalKey('ctrl+shift+b', false, 1)).toBe('\u001b[98;6u')
    expect(encodeTerminalKey('ctrl+shift+b', false, 5)).toBe('\u001b[98:66;6u')
  })

  it('encodes modified CLI chords as Kitty CSI u when kittyFlags > 0', () => {
    const cases: Array<[string, string]> = [
      ['ctrl+s', '\u001b[115;5u'],
      ['ctrl+x', '\u001b[120;5u'],
      ['ctrl+r', '\u001b[114;5u'],
      ['ctrl+enter', '\u001b[13;5u'],
      ['shift+enter', '\u001b[13;2u'],
      ['alt+enter', '\u001b[13;3u'],
      ['shift+tab', '\u001b[9;2u'],
      ['esc', '\u001b[27u'],
      ['option+p', '\u001b[112;3u'],
      ['alt+o', '\u001b[111;3u'],
      ['cmd+k', '\u001b[107;9u'],
      ['alt+backspace', '\u001b[127;3u'],
      ['ctrl+shift+b', '\u001b[98:66;6u'],
      ['delete', '\u001b[3~'],
      ['up', '\u001b[A'],
    ]
    for (const [key, expected] of cases) {
      expect(encodeTerminalKey(key, false, 5), key).toBe(expected)
    }
  })

  it('Kitty legacy functional keys match upstream xterm CSI letter/tilde encoding', () => {
    for (const flags of [5, 9, 15]) {
      expect(encodeTerminalKey('alt+left', false, flags)).toBe('\u001b[1;3D')
      expect(encodeTerminalKey('alt+right', false, flags)).toBe('\u001b[1;3C')
      expect(encodeTerminalKey('ctrl+home', false, flags)).toBe('\u001b[1;5H')
      expect(encodeTerminalKey('ctrl+delete', false, flags)).toBe('\u001b[3;5~')
      expect(encodeTerminalKey('shift+insert', false, flags)).toBe('\u001b[2;2~')
      expect(encodeTerminalKey('shift+pageup', false, flags)).toBe('\u001b[5;2~')
    }
  })

  it('keeps unmodified Enter/Tab/Backspace as C0 under flags=5 and promotes them under reportAll (bit 8)', () => {
    expect(encodeTerminalKey('enter', false, 5)).toBe('\r')
    expect(encodeTerminalKey('tab', false, 5)).toBe('\t')
    expect(encodeTerminalKey('backspace', false, 5)).toBe('\u007f')

    expect(encodeTerminalKey('enter', false, 15)).toBe('\u001b[13u')
    expect(encodeTerminalKey('tab', false, 15)).toBe('\u001b[9u')
    expect(encodeTerminalKey('backspace', false, 15)).toBe('\u001b[127u')
  })

  it('matches legacy output when kittyFlags = 0', () => {
    expect(encodeTerminalKey('ctrl+s', false, 0)).toBe('\u0013')
    expect(encodeTerminalKey('ctrl+x', false, 0)).toBe('\u0018')
    expect(encodeTerminalKey('shift+tab', false, 0)).toBe('\u001b[Z')
    expect(encodeTerminalKey('alt+b', false, 0)).toBe('\u001bb')
    expect(encodeTerminalKey('up', true, 0)).toBe('\u001bOA')
  })
})

describe('terminal link activation & unpaired Kitty keyup guards', () => {
  const key = (type: string, code: string) => ({
    type,
    key: code.replace(/^Key/, '').toLowerCase(),
    code,
    keyCode: 0,
  })

  it('activates terminal links only on primary-button clicks', () => {
    expect(shouldActivateTerminalLink({ button: 0 })).toBe(true)
    expect(shouldActivateTerminalLink({ button: 1 })).toBe(false)
    expect(shouldActivateTerminalLink({ button: 2 })).toBe(false)
  })

  it('suppresses Kitty flag-2 keyups without a paired keydown and clears pressed keys on blur', () => {
    const tracker = createHandledShortcutTracker()
    expect(shouldSuppressUnpairedKittyKeyup(key('keyup', 'KeyV'), tracker, 7)).toBe(true)
    expect(shouldSuppressUnpairedKittyKeyup(key('keyup', 'KeyV'), tracker, 5)).toBe(false)
    expect(shouldSuppressUnpairedKittyKeyup(key('keydown', 'KeyV'), tracker, 7)).toBe(false)

    trackTerminalKeydown(key('keydown', 'KeyA'), tracker)
    expect(shouldSuppressUnpairedKittyKeyup(key('keyup', 'KeyA'), tracker, 7)).toBe(false)
    expect(shouldSuppressUnpairedKittyKeyup(key('keyup', 'KeyA'), tracker, 7)).toBe(true)

    trackTerminalKeydown(key('keydown', 'KeyC'), tracker)
    markShortcutKeyHandled(key('keydown', 'KeyC'), tracker)
    expect(shouldSuppressFollowUpKeyEvent(key('keyup', 'KeyC'), tracker)).toBe(true)
    expect(shouldSuppressUnpairedKittyKeyup(key('keyup', 'KeyC'), tracker, 7)).toBe(true)

    trackTerminalKeydown(key('keydown', 'KeyB'), tracker)
    resetHandledShortcutTracker(tracker)
    expect(shouldSuppressUnpairedKittyKeyup(key('keyup', 'KeyB'), tracker, 7)).toBe(true)
  })

  it('does not pair IME 229 or composing modifier/lock keydowns that xterm never sends (G1)', () => {
    const tracker = createHandledShortcutTracker()
    trackTerminalKeydown(
      { type: 'keydown', key: 'Process', code: 'Space', keyCode: 229, isComposing: true },
      tracker
    )
    expect(tracker.pressedKeys.size).toBe(0)
    expect(shouldSuppressUnpairedKittyKeyup(key('keyup', 'Space'), tracker, 7)).toBe(true)

    for (const [keyName, code, keyCode] of [
      ['Shift', 'ShiftLeft', 16],
      ['Control', 'ControlLeft', 17],
      ['Alt', 'AltLeft', 18],
      ['CapsLock', 'CapsLock', 20],
    ] as const) {
      trackTerminalKeydown(
        { type: 'keydown', key: keyName, code, keyCode, isComposing: true },
        tracker
      )
      expect(tracker.pressedKeys.size, keyName).toBe(0)
      expect(
        shouldSuppressUnpairedKittyKeyup(
          { type: 'keyup', key: keyName, code, keyCode },
          tracker,
          31
        ),
        keyName
      ).toBe(true)
    }

    // Outside composition, Shift keydown is still tracked so flags=31 release stays paired.
    trackTerminalKeydown(
      { type: 'keydown', key: 'Shift', code: 'ShiftLeft', keyCode: 16, isComposing: false },
      tracker
    )
    expect(
      shouldSuppressUnpairedKittyKeyup(
        { type: 'keyup', key: 'Shift', code: 'ShiftLeft', keyCode: 16 },
        tracker,
        31
      )
    ).toBe(false)
  })

  it('clears a stale handled entry on the next keydown of the same key without breaking key repeat (G2)', () => {
    const tracker = createHandledShortcutTracker()
    trackTerminalKeydown(key('keydown', 'KeyC'), tracker)
    markShortcutKeyHandled(key('keydown', 'KeyC'), tracker)
    // Keyup lost without blur (e.g. menu bar tracking); the next plain press must not be swallowed.
    trackTerminalKeydown(key('keydown', 'KeyC'), tracker)
    expect(shouldSuppressFollowUpKeyEvent(key('keyup', 'KeyC'), tracker)).toBe(false)
    expect(shouldSuppressUnpairedKittyKeyup(key('keyup', 'KeyC'), tracker, 7)).toBe(false)

    // Auto-repeat of a Studio-handled shortcut re-marks and still suppresses the final keyup.
    trackTerminalKeydown(key('keydown', 'KeyV'), tracker)
    markShortcutKeyHandled(key('keydown', 'KeyV'), tracker)
    trackTerminalKeydown(key('keydown', 'KeyV'), tracker)
    markShortcutKeyHandled(key('keydown', 'KeyV'), tracker)
    expect(shouldSuppressFollowUpKeyEvent(key('keyup', 'KeyV'), tracker)).toBe(true)
    expect(tracker.handledKeys.size).toBe(0)
    expect(tracker.pressedKeys.size).toBe(0)
  })

  it('prunes pressed keys on keyup even while Kitty flag 2 is off so later menu keyups stay suppressed (G3)', () => {
    const tracker = createHandledShortcutTracker()
    trackTerminalKeydown(key('keydown', 'KeyV'), tracker)
    expect(shouldSuppressUnpairedKittyKeyup(key('keyup', 'KeyV'), tracker, 1)).toBe(false)
    expect(tracker.pressedKeys.size).toBe(0)
    expect(shouldSuppressUnpairedKittyKeyup(key('keyup', 'KeyV'), tracker, 7)).toBe(true)
  })
})
