import { describe, expect, it } from 'vitest'
import {
  encodeTerminalKey,
  NodeInputWriter,
  type WriterTarget,
} from '../../src/kernel/input-writer.ts'
import {
  advanceImeContext,
  getTextareaContextValue,
} from '../../src/renderer/src/components/ime-context.ts'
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
  shouldSuppressFollowUpKeyEvent,
  shouldSuppressTerminalMouseReport,
  swapKittyKeyboardBuffer,
  TERMINAL_LINK_URL_RE,
  type TerminalKeyEventLike,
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
  stripTerminalInputControls,
  TERMINAL_CSI_SEQ_RE,
} from '../../src/shared/terminal.ts'
import type { AgentNode, Project, Task } from '../../src/shared/types.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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
      data: '\u000c',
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
      '/tmp/folder.exe/notes.txt',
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
    expect(mem.lastTaskByProject['projA']).toBe('a-task3')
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
    expect(({} as Record<string, unknown>)['projA']).toBeUndefined()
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
    expect(capped.lastTaskByProject['p59']).toBeUndefined()
    expect(capped.lastTaskByProject['p60']).toBe('t60')
    expect(capped.lastTaskByProject['p259']).toBe('t259')
  })
})

const createFakeWriterTarget = (options: { bracketed?: boolean; screen?: () => string } = {}) => {
  const written: string[] = []
  let output = ''
  let alive = true
  const target: WriterTarget = {
    isAlive: () => alive,
    write: (data) => {
      written.push(data)
    },
    getOutputLength: () => output.length,
    getOutputSince: (offset) => output.slice(offset),
    getTail: () => output.slice(-2048),
    getScreen: options.screen ?? (() => ''),
    isBracketedPasteEnabled: () => options.bracketed ?? true,
  }
  return {
    target,
    written,
    emitOutput(text: string) {
      output += text
    },
    kill() {
      alive = false
    },
  }
}

describe('input-writer: QA-1 paste→Enter mutex & verifySubmit human-draft guard', () => {
  it('buffers human typing across paste→Enter, flushes right after CR, and never splices into paste', async () => {
    let busy = false
    const fake = createFakeWriterTarget({
      screen: () => (busy ? '✶ Thinking…\n❯ \n  esc to interrupt' : '❯ '),
    })
    const writer = new NodeInputWriter(fake.target, null)
    const seenOrder: string[] = []

    const submitting = writer.submitPromptNow('implement parser', { verifySubmit: true })
    await sleep(30)
    expect(fake.written).toEqual(['\u001b[200~implement parser\u001b[201~'])

    writer.writeUserInput('x', () => seenOrder.push('human:x'))
    writer.writeUserInput('y', () => seenOrder.push('human:y'))
    await sleep(80)
    expect(fake.written).toEqual(['\u001b[200~implement parser\u001b[201~'])

    fake.emitOutput('implement parser')
    await waitForCondition(() => fake.written.includes('\r'), 1500)
    busy = true

    // The mutex releases in `finally` immediately after the submit CR, BEFORE the 600ms verifySubmit sleep.
    expect(fake.written).toEqual(['\u001b[200~implement parser\u001b[201~', '\r', 'x', 'y'])
    expect(seenOrder).toEqual(['human:x', 'human:y'])
    await submitting
  })

  it('suppresses verifySubmit retry Enter when the human types during the post-Enter window', async () => {
    const fake = createFakeWriterTarget({ screen: () => '❯ hello world' })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('hello world', { verifySubmit: true })
    await sleep(30)
    fake.emitOutput('hello world')
    await waitForCondition(() => fake.written.includes('\r'), 1500)

    writer.writeUserInput('!')
    await submitting
    expect(fake.written).toEqual(['\u001b[200~hello world\u001b[201~', '\r', '!'])
  })

  it('retries Enter once when the prompt stayed unsubmitted and no human input arrived', async () => {
    const fake = createFakeWriterTarget({ screen: () => '❯ hello world' })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('hello world', { verifySubmit: true })
    await sleep(30)
    fake.emitOutput('hello world')
    await submitting

    expect(fake.written).toEqual(['\u001b[200~hello world\u001b[201~', '\r', '\r'])
  })

  it('flushes buffered human input when a pre-Enter interactive blocker aborts the submit', async () => {
    let blocked = false
    const fake = createFakeWriterTarget({
      screen: () =>
        blocked
          ? 'Do you trust the files in this folder?\n❯ No, exit\n  Yes, I trust this folder'
          : '❯ ',
    })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('do work', { verifySubmit: true })
    await sleep(30)
    writer.writeUserInput('human-key')
    blocked = true

    const result = await submitting
    expect(result.blockedBy).toBeTruthy()
    expect(fake.written).toEqual(['\u001b[200~do work\u001b[201~', 'human-key'])
  })

  it('serializes non-bracketed submit and flushes human input only after CR', async () => {
    const fake = createFakeWriterTarget({ bracketed: false })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('line1\nline2')
    await sleep(20)
    writer.writeUserInput('z')
    expect(fake.written).toEqual(['line1  line2'])
    await submitting
    expect(fake.written).toEqual(['line1  line2', '\r', 'z'])
  })

  it('keeps interrupt() behind paste→Enter drain and flushes pending human input before Esc', async () => {
    const fake = createFakeWriterTarget()
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('long task')
    await sleep(30)
    writer.writeUserInput('q')
    const interrupting = writer.interrupt()
    await sleep(80)
    expect(fake.written).toEqual(['\u001b[200~long task\u001b[201~'])

    fake.emitOutput('long task')
    await Promise.all([submitting, interrupting])
    expect(fake.written).toEqual(['\u001b[200~long task\u001b[201~', '\r', 'q', '\u001b'])
  })
})

const waitForCondition = async (predicate: () => boolean, timeoutMs = 1500) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(20)
  }
  throw new Error('Timed out waiting for condition')
}

describe('input-writer: encodeTerminalKey Kitty vs legacy', () => {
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
      ['ctrl+shift+b', '\u001b[98;6u'],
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

describe('ime-context: Kitty flags=5 / flags=7 punctuation context', () => {
  it('decodes Kitty colon sub-parameter printable keys so Chinese IME punctuation stays accurate', () => {
    let ctx = advanceImeContext('', '\u001b[49;1u') ?? ''
    expect(ctx).toBe('1')
    ctx = advanceImeContext(ctx, '\u001b[46;1u') ?? ''
    expect(getTextareaContextValue(ctx)).toBe(' 1.')

    ctx = advanceImeContext('', '\u001b[49:33;2u') ?? ''
    expect(getTextareaContextValue(ctx)).toBe(' !')

    ctx = advanceImeContext('12', '\u001b[58:58;2u') ?? ''
    expect(ctx).toBe('12:')
    expect(getTextareaContextValue(ctx)).toBe(' 12:')
  })

  it('ignores flags=7 release events and protocol replies without polluting context', () => {
    const base = advanceImeContext('', '12') ?? ''
    expect(advanceImeContext(base, '\u001b[58;1:3u')).toBeNull()
    expect(advanceImeContext(base, '\u001b[49:33;2:3u')).toBeNull()
    expect(advanceImeContext(base, '\u001b[?5u')).toBeNull()
    expect(getTextareaContextValue(base)).toBe(' 12')
  })

  it('clears or pops context appropriately for Kitty control, newline, and backspace sequences', () => {
    const base = advanceImeContext('', 'abc') ?? ''
    expect(advanceImeContext(base, '\u001b[127u')).toBe('ab')
    expect(advanceImeContext(base, '\u001b[127;1:1u')).toBe('ab')
    expect(advanceImeContext(base, '\u007f\u007f')).toBe('a')
    expect(advanceImeContext(base, '\u001b[127;3u')).toBe('')
    expect(advanceImeContext(base, '\u001b[115;5u')).toBe('')
    expect(advanceImeContext(base, '\u001b[13;5u')).toBe('')
    expect(advanceImeContext(base, '\u001b[13;2u')).toBe('')
    expect(advanceImeContext(base, '\u001b[13u')).toBe('')
    expect(advanceImeContext(base, '\u001b[57349u')).toBe('abc')
  })

  it('holding Backspace under Kitty event-types pops context on :2 repeat events', () => {
    const base = advanceImeContext('', 'abc') ?? ''
    expect(advanceImeContext(base, '\u001b[127;1:2u')).toBe('ab')
    expect(advanceImeContext(base, '\u001b[127;1:2u\u001b[127;1:2u')).toBe('a')
  })
})
