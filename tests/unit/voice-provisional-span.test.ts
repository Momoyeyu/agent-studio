import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CUSHION } from '../../src/renderer/src/components/chat/composer-chip-guard.ts'
import { snapSelectionOutOfChips } from '../../src/renderer/src/components/chat/composer-chip-guard-dom.ts'
import {
  type ComposerSegment,
  serializeComposerSegments,
} from '../../src/renderer/src/components/chat/composer-doc.ts'
import {
  insertSegmentsAtRange,
  readHostSegments,
  renderSegmentsToHost,
  syncChipCushions,
} from '../../src/renderer/src/components/chat/composer-dom.ts'
import {
  collectHighlightRanges,
  collectTextLines,
} from '../../src/renderer/src/components/chat/composer-highlights.ts'
import {
  captureComposerCaret,
  insertTextAtSavedCaret,
  isLiveHostRange,
} from '../../src/renderer/src/components/chat/composer-insert-text.ts'
import {
  buildRichComposerHandlers,
  type RichComposerHandlerDeps,
} from '../../src/renderer/src/components/chat/rich-composer-handlers.ts'
import { useVoicePartialHandle } from '../../src/renderer/src/components/chat/use-voice-partial-handle.ts'
import {
  createVoicePartialController,
  VOICE_PARTIAL_ATTR,
} from '../../src/renderer/src/components/chat/voice-provisional-span.ts'
import type { ReferenceTarget } from '../../src/renderer/src/reference-tokens.ts'
import { referenceDataAttributes } from '../../src/renderer/src/reference-tokens.ts'
import {
  createFakeComposer,
  type FakeElement,
  type FakeNode,
  FakeRange,
  fakeDomGlobals,
} from '../fixtures/fake-composer-dom.ts'

const hookSlots = vi.hoisted(() => {
  let slots: Array<{ value: unknown }> = []
  let cursor = 0
  return {
    reset: () => {
      slots = []
      cursor = 0
    },
    render: <T>(fn: () => T): T => {
      cursor = 0
      return fn()
    },
    useMemo: <T>(factory: () => T): T => {
      const index = cursor++
      if (index in slots) return slots[index]?.value as T
      const value = factory()
      slots[index] = { value }
      return value
    },
    useRef: <T>(initial: T): { current: T } => {
      const index = cursor++
      if (index in slots) return slots[index]?.value as { current: T }
      const ref = { current: initial }
      slots[index] = { value: ref }
      return ref
    },
    useState: <T>(initial: T): [T, (next: T) => void] => {
      const index = cursor++
      if (index in slots) return slots[index]?.value as [T, (next: T) => void]
      const entry: [T, (next: T) => void] = [
        initial,
        (next: T) => {
          entry[0] = next
        },
      ]
      slots[index] = { value: entry }
      return entry
    },
  }
})

vi.mock('react', () => ({
  useCallback: <T>(fn: T) => fn,
  useMemo: hookSlots.useMemo,
  useRef: hookSlots.useRef,
  useState: hookSlots.useState,
}))

const FILE_A: ReferenceTarget = { kind: 'file', path: 'src/a.ts' }
const FILE_B: ReferenceTarget = { kind: 'file', path: 'src/b.ts' }

const createHarness = () => {
  const { doc, host, asHost } = createFakeComposer()
  const visibleChanges: boolean[] = []
  let heightSyncs = 0
  const createChip = (target: ReferenceTarget): HTMLSpanElement => {
    const chip = doc.createElement('span')
    chip.contentEditable = 'false'
    for (const [name, value] of Object.entries(referenceDataAttributes(target))) {
      chip.setAttribute(name, value)
    }
    chip.appendChild(doc.createTextNode(`@${target.kind === 'file' ? target.path : 'ref'}`))
    return chip as unknown as HTMLSpanElement
  }
  const insertSegments = (target: HTMLElement, segments: ComposerSegment[]) => {
    insertSegmentsAtRange(target, segments, { createChip })
  }
  const controller = createVoicePartialController({
    insertSegments,
    isLiveCaret: isLiveHostRange,
    syncHeight: () => {
      heightSyncs += 1
    },
    onVisibilityChange: (visible) => visibleChanges.push(visible),
  })
  const setDraft = (segments: ComposerSegment[]) =>
    renderSegmentsToHost(asHost, segments, { createChip })
  const caretAt = (node: FakeNode, offset: number): Range => {
    doc.selection.removeAllRanges()
    doc.selection.addRange(new FakeRange(node, offset))
    return captureComposerCaret(asHost) as Range
  }
  const partialSpans = (): FakeElement[] =>
    host.descendants().filter((el) => el.hasAttribute(VOICE_PARTIAL_ATTR))
  const wire = (): string => serializeComposerSegments(readHostSegments(asHost))
  const liveCaret = () => ({
    node: doc.selection.anchorNode,
    offset: doc.selection.anchorOffset,
  })
  return {
    doc,
    host,
    asHost,
    controller,
    insertSegments,
    setDraft,
    caretAt,
    partialSpans,
    wire,
    liveCaret,
    visibleChanges,
    heightSyncs: () => heightSyncs,
  }
}

beforeAll(() => {
  const globals = fakeDomGlobals()
  vi.stubGlobal('Node', globals.Node)
  vi.stubGlobal('NodeFilter', globals.NodeFilter)
  vi.stubGlobal('HTMLElement', globals.HTMLElement)
})

afterAll(() => vi.unstubAllGlobals())

describe('voice provisional span DOM', () => {
  it('renders an atomic, non-draft span in an empty composer', () => {
    const h = createHarness()
    h.controller.update(h.asHost, '你好世界', null)

    const spans = h.partialSpans()
    expect(spans).toHaveLength(1)
    expect(spans[0]?.textContent).toBe('你好世界')
    expect(spans[0]?.contentEditable).toBe('false')
    expect(spans[0]?.className).toBe('text-muted')
    expect(spans[0]?.previousSibling?.textContent).toBe(CUSHION)
    expect(spans[0]?.nextSibling?.textContent).toBe(CUSHION)
    expect(h.wire()).toBe('')
    expect(readHostSegments(h.asHost)).toEqual([])
    expect(h.controller.hasVisiblePartial(h.asHost)).toBe(true)
    expect(h.visibleChanges).toEqual([true])
    expect(h.heightSyncs()).toBe(1)
  })

  it('rejoins the original text after cancelling a mid-word preview', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '已有输入' }])
    const original = h.host.firstChild!
    const caret = h.caretAt(original, 2)
    h.controller.update(h.asHost, '录音', caret)
    h.controller.clear()
    expect(h.host.childNodes).toHaveLength(1)
    expect(h.host.firstChild).toBe(original)
    expect(h.wire()).toBe('已有输入')
  })

  it('anchors at the captured caret and replaces in place without duplicating', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '前面后面' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const caret = h.caretAt(textNode, 2)

    h.controller.update(h.asHost, '语', caret)
    const first = h.partialSpans()[0]
    expect(h.host.childNodes.map((node) => node.textContent)).toEqual(['前面', '语', '后面'])

    h.controller.update(h.asHost, '语音输入', caret)
    expect(h.partialSpans()).toEqual([first])
    expect(h.host.childNodes.map((node) => node.textContent)).toEqual(['前面', '语音输入', '后面'])
    expect(h.wire()).toBe('前面后面')

    const syncsBefore = h.heightSyncs()
    h.controller.update(h.asHost, '语音输入', caret)
    expect(h.heightSyncs()).toBe(syncsBefore)
    expect(h.visibleChanges).toEqual([true])
  })

  it('preserves text and @ chips on both sides and stays cushion-clean next to a chip', () => {
    const h = createHarness()
    h.setDraft([
      { type: 'text', text: '请 ' },
      { type: 'ref', target: FILE_A },
      { type: 'text', text: ' 处理 ' },
      { type: 'ref', target: FILE_B },
      { type: 'text', text: ' 完' },
    ])
    const before = h.wire()
    const midText = h.host.childNodes.find((node) => node.textContent === ' 处理 ')
    if (!midText) throw new Error('missing middle text')
    const caret = h.caretAt(midText, 0)

    h.controller.update(h.asHost, '临时一', caret)
    h.controller.update(h.asHost, '临时二', caret)
    syncChipCushions(h.asHost)

    const span = h.partialSpans()[0]
    expect(h.partialSpans()).toHaveLength(1)
    expect(span?.previousSibling?.textContent).toBe(CUSHION)
    expect(h.wire()).toBe(before)
  })

  it('keeps provisional Markdown out of highlight collection', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '**加粗** ' }])
    h.controller.update(h.asHost, '**不是草稿**', null)

    const lines = collectTextLines(h.asHost)
    expect(lines.map((line) => line.text)).toEqual(['**加粗** '])
    const spanText = h.partialSpans()[0]?.firstChild
    for (const ranges of collectHighlightRanges(h.asHost).values()) {
      for (const range of ranges) expect(range.startContainer).not.toBe(spanText)
    }
  })

  it('finalizes by replacing the span with plain text and leaving the caret right after it', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '前面后面' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    h.controller.update(h.asHost, '临时', h.caretAt(textNode, 2))

    expect(h.controller.commit(h.asHost, '最终文本')).toBe(true)
    expect(h.partialSpans()).toHaveLength(0)
    expect(h.wire()).toBe('前面最终文本后面')
    const caret = h.liveCaret()
    expect(caret.node?.textContent).toBe('最终文本')
    expect(caret.offset).toBe(4)
    expect(h.controller.hasVisiblePartial(h.asHost)).toBe(false)
    expect(h.visibleChanges).toEqual([true, false])
  })

  it('removes the span on empty final or clear and restores the exact prior draft wire', () => {
    const h = createHarness()
    h.setDraft([
      { type: 'text', text: '看 ' },
      { type: 'ref', target: FILE_A },
      { type: 'text', text: ' 这里' },
    ])
    const before = h.wire()

    h.controller.update(h.asHost, '临时', null)
    expect(h.controller.commit(h.asHost, '')).toBe(false)
    expect(h.partialSpans()).toHaveLength(0)
    expect(h.wire()).toBe(before)

    h.controller.update(h.asHost, '又说了一句', null)
    expect(h.controller.hasVisiblePartial(h.asHost)).toBe(true)
    h.controller.clear()
    expect(h.partialSpans()).toHaveLength(0)
    expect(h.wire()).toBe(before)
    expect(h.controller.hasVisiblePartial(h.asHost)).toBe(false)
  })

  it('does not move or corrupt the span, nor yank the caret, when the user types elsewhere', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '你好世界' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const savedCaret = h.caretAt(textNode, 2)
    h.controller.update(h.asHost, '语音', savedCaret)
    const span = h.partialSpans()[0]

    const tail = span?.nextSibling
    if (!tail) throw new Error('missing trailing text')
    h.caretAt(tail, 2)
    h.insertSegments(h.asHost, [{ type: 'text', text: '！' }])
    const typingCaret = h.liveCaret()
    expect(h.wire()).toBe('你好世界！')

    h.controller.update(h.asHost, '语音输入', savedCaret)
    expect(h.partialSpans()).toEqual([span])
    expect(span?.textContent).toBe('语音输入')
    expect(span?.previousSibling?.textContent).toBe('你好')
    expect(span?.nextSibling?.textContent).toBe('世界')
    expect(h.liveCaret()).toEqual(typingCaret)
  })

  it('cleans up safely when the host detaches (node switch) and re-anchors on a new host', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '旧节点' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const oldCaret = h.caretAt(textNode, 3)
    h.controller.update(h.asHost, '旧语音', oldCaret)

    h.host.remove()
    expect(h.controller.hasVisiblePartial(h.asHost)).toBe(false)
    expect(h.controller.commit(h.asHost, '最终')).toBe(false)
    expect(() => h.controller.clear()).not.toThrow()

    const next = createFakeComposer()
    h.controller.update(next.asHost, '新语音', oldCaret)
    expect(h.controller.hasVisiblePartial(next.asHost)).toBe(true)
    expect(next.host.childNodes.map((node) => node.textContent)).toEqual([
      CUSHION,
      '新语音',
      CUSHION,
    ])
  })

  it('snaps a caret resting inside the provisional span back out like a chip', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '草稿' }])
    h.controller.update(h.asHost, '临时', null)
    const spanText = h.partialSpans()[0]?.firstChild
    if (!spanText) throw new Error('missing span text')

    h.caretAt(spanText, 1)
    expect(snapSelectionOutOfChips(h.asHost)).toBe(true)
    const caret = h.liveCaret()
    expect(h.partialSpans()[0]?.contains(caret.node)).toBe(false)
  })

  it('falls back to the saved caret when transcribing already cleared the span', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '前后' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const savedCaret = h.caretAt(textNode, 1)
    h.controller.update(h.asHost, '临时', savedCaret)
    h.controller.clear()

    expect(h.controller.commit(h.asHost, '最终')).toBe(false)
    expect(insertTextAtSavedCaret(h.asHost, '最终', savedCaret, h.insertSegments)).toBe(
      'saved-caret'
    )
    expect(h.wire()).toBe('前最终后')
  })
})

type KeyDownEvent = Parameters<ReturnType<typeof buildRichComposerHandlers>['onKeyDown']>[0]

const keyEvent = (
  key: string,
  mods: Partial<Record<'metaKey' | 'ctrlKey' | 'shiftKey', boolean>>
) => {
  const preventDefault = vi.fn()
  const init = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods }
  return {
    event: { key, ...init, nativeEvent: { key }, preventDefault } as unknown as KeyDownEvent,
    preventDefault,
  }
}

describe('Enter handling while a voice partial is visible', () => {
  const makeHandlers = (hasVoicePartial: () => boolean) => {
    const onSend = vi.fn()
    const onSendNow = vi.fn()
    const onVoiceBlocked = vi.fn()
    const deps = {
      canSend: true,
      canSendNow: true,
      hasVoicePartial,
      onVoiceBlocked,
      composingRef: { current: false },
      composingEnterSeenRef: { current: false },
      confirmEnterPendingRef: { current: false },
      lastCompositionEndAtRef: { current: null },
      resetComposition: vi.fn(),
      pickerOpen: false,
      items: [],
      onSend,
      onSendNow,
    } as unknown as RichComposerHandlerDeps
    return { handlers: buildRichComposerHandlers(deps), onSend, onSendNow, onVoiceBlocked }
  }

  it('blocks Send and Send-now while visible, keeps Shift+Enter, and sends again after clear', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '已有草稿' }])
    const { handlers, onSend, onSendNow, onVoiceBlocked } = makeHandlers(() =>
      h.controller.hasVisiblePartial(h.asHost)
    )

    h.controller.update(h.asHost, '还没定稿', null)
    const plain = keyEvent('Enter', {})
    handlers.onKeyDown(plain.event)
    expect(plain.preventDefault).toHaveBeenCalledTimes(1)
    expect(onSend).not.toHaveBeenCalled()
    expect(onVoiceBlocked).toHaveBeenCalledTimes(1)

    for (const mods of [{ metaKey: true }, { ctrlKey: true }]) {
      const sendNow = keyEvent('Enter', mods)
      handlers.onKeyDown(sendNow.event)
      expect(sendNow.preventDefault).toHaveBeenCalledTimes(1)
    }
    expect(onSendNow).not.toHaveBeenCalled()
    expect(onVoiceBlocked).toHaveBeenCalledTimes(3)

    const newline = keyEvent('Enter', { shiftKey: true })
    handlers.onKeyDown(newline.event)
    expect(newline.preventDefault).not.toHaveBeenCalled()
    expect(onVoiceBlocked).toHaveBeenCalledTimes(3)

    h.controller.clear()
    handlers.onKeyDown(keyEvent('Enter', {}).event)
    expect(onSend).toHaveBeenCalledTimes(1)
    handlers.onKeyDown(keyEvent('Enter', { metaKey: true }).event)
    expect(onSendNow).toHaveBeenCalledTimes(1)
  })
})

describe('useVoicePartialHandle editability gate', () => {
  it('clears a live partial when the composer turns read-only, then commits at the saved caret', () => {
    hookSlots.reset()
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '前后' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const caret = h.caretAt(textNode, 1)
    const hostRef = { current: h.asHost as unknown as HTMLDivElement }
    const render = (editable: boolean) =>
      hookSlots.render(() =>
        useVoicePartialHandle(hostRef, editable, h.insertSegments, vi.fn(), vi.fn())
      )

    render(true).setVoicePartial('临时', caret)
    expect(h.partialSpans()).toHaveLength(1)
    expect(render(true).isPartialVisible()).toBe(true)

    // An approval prompt flips the composer read-only mid-recording: new partial text is ignored,
    // but clearing must still remove the span so it cannot stick on screen.
    const readOnly = render(false)
    readOnly.setVoicePartial('不应出现', caret)
    expect(h.partialSpans()[0]?.textContent).toBe('临时')
    readOnly.setVoicePartial('', null)
    expect(h.partialSpans()).toHaveLength(0)
    expect(h.wire()).toBe('前后')

    // With no live span left, finalize falls back to the saved caret.
    render(true).commitVoicePartial('最终', caret)
    expect(h.wire()).toBe('前最终后')
  })
})

describe('useVoicePartialHandle across the transcribing window', () => {
  const mountHandle = (h: ReturnType<typeof createHarness>) => {
    hookSlots.reset()
    const hostRef = { current: h.asHost as unknown as HTMLDivElement }
    return () =>
      hookSlots.render(() =>
        useVoicePartialHandle(hostRef, true, h.insertSegments, vi.fn(), vi.fn())
      )
  }

  it('finalizes at the live span position even when the recording-start caret went stale', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '甲乙丙丁' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const startCaret = h.caretAt(textNode, 2)
    const render = mountHandle(h)

    render().setVoicePartial('语音', startCaret)
    const span = h.partialSpans()[0]
    const tail = span?.nextSibling
    if (!tail) throw new Error('missing trailing text')

    // User keeps typing elsewhere while dictation continues; the span must stay put.
    h.caretAt(tail, 2)
    h.insertSegments(h.asHost, [{ type: 'text', text: '新增' }])
    // Detach the recording-start caret's container (e.g. draft rebuild): a saved-caret fallback
    // would now append at end-of-draft instead of where the provisional text was shown.
    textNode.remove()
    expect(isLiveHostRange(h.asHost, startCaret)).toBe(false)

    render().commitVoicePartial('最终定稿', startCaret)
    expect(h.partialSpans()).toHaveLength(0)
    expect(h.wire()).toBe('最终定稿丙丁新增')
    const caret = h.liveCaret()
    expect(caret.node?.textContent).toBe('最终定稿')
    expect(caret.offset).toBe(4)
  })

  it('keeps Enter and Send-now blocked while the span is held, and resumes after finalize', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '草稿' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const startCaret = h.caretAt(textNode, 2)
    const render = mountHandle(h)
    const onSend = vi.fn()
    const onSendNow = vi.fn()
    const handlers = buildRichComposerHandlers({
      canSend: true,
      canSendNow: true,
      hasVoicePartial: () => render().isPartialVisible(),
      composingRef: { current: false },
      composingEnterSeenRef: { current: false },
      confirmEnterPendingRef: { current: false },
      lastCompositionEndAtRef: { current: null },
      resetComposition: vi.fn(),
      pickerOpen: false,
      items: [],
      onSend,
      onSendNow,
    } as unknown as RichComposerHandlerDeps)

    render().setVoicePartial('还没定稿', startCaret)
    // Transcribing holds the span (snapshot.partialText is already ''): sending must stay blocked.
    handlers.onKeyDown(keyEvent('Enter', {}).event)
    handlers.onKeyDown(keyEvent('Enter', { metaKey: true }).event)
    expect(onSend).not.toHaveBeenCalled()
    expect(onSendNow).not.toHaveBeenCalled()

    const newline = keyEvent('Enter', { shiftKey: true })
    handlers.onKeyDown(newline.event)
    expect(newline.preventDefault).not.toHaveBeenCalled()

    render().commitVoicePartial('定稿', startCaret)
    expect(render().isPartialVisible()).toBe(false)
    handlers.onKeyDown(keyEvent('Enter', {}).event)
    expect(onSend).toHaveBeenCalledTimes(1)
    handlers.onKeyDown(keyEvent('Enter', { ctrlKey: true }).event)
    expect(onSendNow).toHaveBeenCalledTimes(1)
  })
})

describe('external span removal vs editor re-render', () => {
  const mountWithRemoval = () => {
    const h = createHarness()
    const onUserRemove = vi.fn()
    const controller = createVoicePartialController({
      insertSegments: h.insertSegments,
      isLiveCaret: isLiveHostRange,
      syncHeight: vi.fn(),
      onVisibilityChange: vi.fn(),
      onUserRemove,
    })
    return { h, controller, onUserRemove }
  }

  it('reports a user-deleted span exactly once', () => {
    const { h, controller, onUserRemove } = mountWithRemoval()
    controller.update(h.asHost, '临时', null)
    expect(controller.syncExternalRemoval(h.asHost)).toBe(false)

    // Backspace / Delete / cut / selection-replace removes the span out of the mounted host.
    h.partialSpans()[0]?.remove()
    expect(controller.syncExternalRemoval(h.asHost)).toBe(true)
    expect(onUserRemove).toHaveBeenCalledTimes(1)
    expect(controller.hasVisiblePartial(h.asHost)).toBe(false)

    // Idempotent: the reference is already released.
    expect(controller.syncExternalRemoval(h.asHost)).toBe(false)
    expect(onUserRemove).toHaveBeenCalledTimes(1)
  })

  it('does not report a host rebuild preceded by clear() (node switch / draft restore)', () => {
    const { h, controller, onUserRemove } = mountWithRemoval()
    h.setDraft([{ type: 'text', text: '旧草稿' }])
    controller.update(h.asHost, '临时', null)

    // `useComposerDocument` calls clear() right before `renderSegmentsToHost` replaces children.
    controller.clear()
    h.setDraft([{ type: 'text', text: '新草稿' }])
    expect(controller.syncExternalRemoval(h.asHost)).toBe(false)
    expect(onUserRemove).not.toHaveBeenCalled()
    expect(controller.commit(h.asHost, '最终')).toBe(false)
  })

  it('does not report removal when the whole host unmounts with the span still inside it', () => {
    const { h, controller, onUserRemove } = mountWithRemoval()
    controller.update(h.asHost, '临时', null)
    h.host.remove()
    expect(controller.syncExternalRemoval(h.asHost)).toBe(false)
    expect(onUserRemove).not.toHaveBeenCalled()
  })
})

describe('useVoicePartialHandle IME deferral', () => {
  const mountComposing = (h: ReturnType<typeof createHarness>, onUserRemove = vi.fn()) => {
    hookSlots.reset()
    const hostRef = { current: h.asHost as unknown as HTMLDivElement }
    const composingRef = { current: true }
    const closePicker = vi.fn()
    const render = () =>
      hookSlots.render(() =>
        useVoicePartialHandle(hostRef, true, h.insertSegments, closePicker, vi.fn(), {
          composingRef,
          nodeId: 'n-ime',
          onUserRemove,
        })
      )
    return { render, composingRef, closePicker, onUserRemove }
  }

  it('defers partial writes while composing and flushes only the latest on composition end', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '前后' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const caret = h.caretAt(textNode, 1)
    const { render, composingRef } = mountComposing(h)

    render().setVoicePartial('一', caret)
    render().setVoicePartial('一二', caret)
    expect(h.partialSpans()).toHaveLength(0)
    expect(h.wire()).toBe('前后')

    composingRef.current = false
    render().flushVoiceWrites()
    expect(h.partialSpans()).toHaveLength(1)
    expect(h.partialSpans()[0]?.textContent).toBe('一二')
    expect(h.wire()).toBe('前后')
  })

  it('keeps a deferred commit when resetVoice clears right after, and restores the caret', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '前后' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const caret = h.caretAt(textNode, 1)
    const focusSpy = vi.spyOn(h.asHost, 'focus')
    const { render, composingRef, closePicker } = mountComposing(h)

    render().setVoicePartial('临时', caret)
    render().commitVoicePartial('最终', caret)
    // `runVoiceStop`'s `finally: resetVoice` emits this clear immediately after insertTranscript.
    render().clearVoicePartial()
    expect(h.partialSpans()).toHaveLength(0)
    expect(h.wire()).toBe('前后')
    expect(focusSpy).not.toHaveBeenCalled()

    composingRef.current = false
    render().flushVoiceWrites()
    expect(h.partialSpans()).toHaveLength(0)
    expect(h.wire()).toBe('前最终后')
    expect(h.liveCaret().node?.textContent).toBe('最终')
    expect(h.liveCaret().offset).toBe(2)
    expect(closePicker).toHaveBeenCalledTimes(1)

    // Flushing again is a no-op.
    render().flushVoiceWrites()
    expect(closePicker).toHaveBeenCalledTimes(1)
  })

  it('drops a queued commit instead of resurrecting a span the user deleted mid-composition', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '前后' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const caret = h.caretAt(textNode, 1)
    const onUserRemove = vi.fn()
    const { render, composingRef } = mountComposing(h, onUserRemove)

    composingRef.current = false
    render().setVoicePartial('临时', caret)
    expect(h.partialSpans()).toHaveLength(1)

    composingRef.current = true
    render().commitVoicePartial('不该复活', caret)
    // User deletes the span while the IME composition is still open; `onCompositionEnd` runs
    // `syncFromDom` (which detects the removal) before `flushVoiceWrites`.
    h.partialSpans()[0]?.remove()
    expect(render().detectExternalRemoval(h.asHost)).toBe(true)
    expect(onUserRemove).toHaveBeenCalledTimes(1)

    composingRef.current = false
    render().flushVoiceWrites()
    expect(h.partialSpans()).toHaveLength(0)
    expect(h.wire()).toBe('前后')
  })

  it('never caret-inserts a late commit after user deletion, yet allows a fresh dictation', () => {
    const h = createHarness()
    h.setDraft([{ type: 'text', text: '前后' }])
    const textNode = h.host.firstChild
    if (!textNode) throw new Error('missing draft text')
    const caret = h.caretAt(textNode, 1)
    const onUserRemove = vi.fn()
    const { render, composingRef } = mountComposing(h, onUserRemove)

    composingRef.current = false
    render().setVoicePartial('临时', caret)
    expect(h.partialSpans()).toHaveLength(1)

    // Span removed without a prior `detectExternalRemoval`: the next commit must still honour it
    // instead of falling back to `insertTextAtSavedCaret` and resurrecting deleted text.
    h.partialSpans()[0]?.remove()
    render().commitVoicePartial('不该复活', caret)
    expect(onUserRemove).toHaveBeenCalledTimes(1)
    expect(h.partialSpans()).toHaveLength(0)
    expect(h.wire()).toBe('前后')

    // A brand-new dictation (after the controller returned to idle) anchors normally again.
    render().setVoicePartial('新一轮', caret)
    expect(h.partialSpans()[0]?.textContent).toBe('新一轮')
  })
})
