import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  type GuardNode,
  isCushionText,
  resolveChipGuard,
} from '../../src/renderer/src/components/chat/composer-chip-guard.ts'
import { serializeComposerSegments } from '../../src/renderer/src/components/chat/composer-doc.ts'
import {
  getHostSelectionRange,
  insertSegmentsAtRange,
  placeCaretAtEnd,
  readContainerSegments,
  readHostSegments,
  renderSegmentsToHost,
  syncEmptyHostFiller,
} from '../../src/renderer/src/components/chat/composer-dom.ts'
import { isLiveHostRange } from '../../src/renderer/src/components/chat/composer-insert-text.ts'
import { useVoicePartialHandle } from '../../src/renderer/src/components/chat/use-voice-partial-handle.ts'
import {
  createVoicePartialController,
  VOICE_PARTIAL_ATTR,
} from '../../src/renderer/src/components/chat/voice-provisional-span.ts'
import {
  createFakeComposer,
  FakeElement,
  FakeText,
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
  useMemo: hookSlots.useMemo,
  useRef: hookSlots.useRef,
  useState: hookSlots.useState,
}))

const FILLER_ATTR = 'data-as-empty-filler'

const fillersIn = (host: FakeElement) =>
  host.childNodes.filter(
    (node): node is FakeElement => node instanceof FakeElement && node.hasAttribute(FILLER_ATTR)
  )

const strayCushionsIn = (host: FakeElement) =>
  host.childNodes.filter((node) => node instanceof FakeText && isCushionText(node.data))

interface MutableGuardNode {
  kind: GuardNode['kind']
  parent: MutableGuardNode | null
  children: MutableGuardNode[]
  length: number
}

const emptyGuardTree = (): GuardNode => {
  const host: MutableGuardNode = { kind: 'block', parent: null, children: [], length: 0 }
  host.children.push({ kind: 'block', parent: host, children: [], length: 0 })
  return host
}

describe('empty composer caret filler (#14)', () => {
  beforeAll(() => {
    for (const [name, value] of Object.entries(fakeDomGlobals())) vi.stubGlobal(name, value)
  })
  afterAll(() => vi.unstubAllGlobals())

  it('renders an empty draft with one filler <br> that serializes to zero segments', () => {
    const { host, asHost } = createFakeComposer()
    renderSegmentsToHost(asHost, [], {
      createChip: () => host.ownerDocument.createElement('span') as unknown as HTMLSpanElement,
    })

    expect(host.childNodes).toHaveLength(1)
    expect(fillersIn(host)).toHaveLength(1)
    expect(readHostSegments(asHost)).toEqual([])
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('')

    placeCaretAtEnd(asHost)
    const range = getHostSelectionRange(asHost)
    expect(range?.collapsed).toBe(true)
    expect(range?.startContainer).toBe(host)
  })

  it('keeps exactly one filler idempotently and restores it after the host is emptied', () => {
    const { host, asHost } = createFakeComposer()
    syncEmptyHostFiller(asHost)
    const first = host.firstChild
    syncEmptyHostFiller(asHost)
    expect(host.firstChild).toBe(first)
    expect(host.childNodes).toHaveLength(1)

    host.replaceChildren()
    expect(host.childNodes).toHaveLength(0)
    syncEmptyHostFiller(asHost)
    expect(fillersIn(host)).toHaveLength(1)
    expect(readHostSegments(asHost)).toEqual([])
  })

  it('prunes a leftover direct-child filler once content exists and leaves nested fillers alone', () => {
    const { doc, host, asHost } = createFakeComposer()
    syncEmptyHostFiller(asHost)
    host.appendChild(doc.createTextNode('你好'))
    syncEmptyHostFiller(asHost)
    expect(fillersIn(host)).toHaveLength(0)
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('你好')

    host.replaceChildren()
    const line = doc.createElement('div')
    const nested = doc.createElement('br')
    nested.setAttribute(FILLER_ATTR, '')
    line.appendChild(nested)
    const head = doc.createElement('div')
    head.appendChild(doc.createTextNode('第一行'))
    host.appendChild(head)
    host.appendChild(line)
    syncEmptyHostFiller(asHost)
    expect(line.childNodes).toEqual([nested])
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('第一行\n')
  })

  it('never emits a phantom newline from a filler yet preserves real blank lines', () => {
    const { doc, host, asHost } = createFakeComposer()
    const filler = doc.createElement('br')
    filler.setAttribute(FILLER_ATTR, '')
    host.appendChild(filler)
    host.appendChild(doc.createTextNode('你好'))
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('你好')

    host.replaceChildren(filler)
    expect(readContainerSegments(asHost, true)).toEqual([])

    host.replaceChildren(doc.createElement('br'), doc.createElement('br'))
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('\n')
  })

  it('leaves a WebKit-owned lone <br> and non-empty drafts untouched', () => {
    const { doc, host, asHost } = createFakeComposer()
    const webkitBr = doc.createElement('br')
    host.appendChild(webkitBr)
    syncEmptyHostFiller(asHost)
    expect(host.childNodes).toEqual([webkitBr])
    expect(fillersIn(host)).toHaveLength(0)
    expect(readHostSegments(asHost)).toEqual([])

    renderSegmentsToHost(asHost, [{ type: 'text', text: '第一行\n' }], {
      createChip: () => doc.createElement('span') as unknown as HTMLSpanElement,
    })
    expect(fillersIn(host)).toHaveLength(0)
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('第一行\n')
  })

  it.each([
    ['empty-host filler', true],
    ['WebKit leftover <br>', false],
  ])('anchors a voice partial on line 1 over a %s and commits without a leading newline', (_label, marked) => {
    const { doc, host, asHost } = createFakeComposer()
    const br = doc.createElement('br')
    if (marked) br.setAttribute(FILLER_ATTR, '')
    host.appendChild(br)

    const createChip = () => doc.createElement('span') as unknown as HTMLSpanElement
    const controller = createVoicePartialController({
      insertSegments: (target, segments) => insertSegmentsAtRange(target, segments, { createChip }),
      isLiveCaret: isLiveHostRange,
      syncHeight: () => {},
      onVisibilityChange: () => {},
    })

    controller.update(asHost, '你好世界', null)
    const span = host.descendants().find((el) => el.hasAttribute(VOICE_PARTIAL_ATTR))
    expect(host.childNodes.some((node) => node === br)).toBe(false)
    expect(host.childNodes[1]).toBe(span)
    expect(readHostSegments(asHost)).toEqual([])
    expect(controller.hasVisiblePartial(asHost)).toBe(true)

    expect(controller.commit(asHost, '你好世界')).toBe(true)
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('你好世界')
  })

  it.each([0, 1])('chip guard allows typing and deleting at empty-host offset %i', (offset) => {
    const root = emptyGuardTree()
    const selection = {
      anchor: { node: root, offset },
      focus: { node: root, offset },
      collapsed: true,
    }
    expect(resolveChipGuard('insertText', selection, root)).toEqual({ type: 'allow' })
    expect(resolveChipGuard('deleteContentBackward', selection, root)).toEqual({ type: 'allow' })
    expect(resolveChipGuard('deleteContentForward', selection, root)).toEqual({ type: 'allow' })
  })
})

describe('empty composer caret filler after voice dictation ends (#14)', () => {
  beforeAll(() => {
    for (const [name, value] of Object.entries(fakeDomGlobals())) vi.stubGlobal(name, value)
  })
  afterAll(() => vi.unstubAllGlobals())

  const mountEmptyVoiceComposer = () => {
    hookSlots.reset()
    const { doc, host, asHost } = createFakeComposer()
    const createChip = () => doc.createElement('span') as unknown as HTMLSpanElement
    renderSegmentsToHost(asHost, [], { createChip })
    const hostRef = { current: asHost as unknown as HTMLDivElement }
    const insertSegments = (
      target: HTMLElement,
      segments: Parameters<typeof insertSegmentsAtRange>[1]
    ) => insertSegmentsAtRange(target, segments, { createChip })
    const render = () =>
      hookSlots.render(() => useVoicePartialHandle(hostRef, true, insertSegments, vi.fn(), vi.fn()))
    return { doc, host, asHost, render }
  }

  it('restores the filler <br> with no stray cushions when dictation is cancelled', () => {
    const { host, asHost, render } = mountEmptyVoiceComposer()
    const voice = render()

    voice.setVoicePartial('临时语音', null)
    expect(
      host.childNodes.some(
        (node) => node instanceof FakeElement && node.hasAttribute(VOICE_PARTIAL_ATTR)
      )
    ).toBe(true)
    expect(fillersIn(host)).toHaveLength(0)
    expect(render().hasVoicePartial).toBe(true)

    voice.clearVoicePartial()
    expect(fillersIn(host)).toHaveLength(1)
    expect(host.childNodes).toHaveLength(1)
    expect(strayCushionsIn(host)).toEqual([])
    expect(readHostSegments(asHost)).toEqual([])
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('')
    expect(render().hasVoicePartial).toBe(false)
  })

  it('restores the filler <br> when dictation finishes with an empty transcript', () => {
    const { host, asHost, render } = mountEmptyVoiceComposer()
    const voice = render()

    voice.setVoicePartial('临时', null)
    voice.commitVoicePartial('', null)
    expect(fillersIn(host)).toHaveLength(1)
    expect(strayCushionsIn(host)).toEqual([])
    expect(readHostSegments(asHost)).toEqual([])
    expect(render().hasVoicePartial).toBe(false)
  })

  it('keeps a preview cushion the user typed into when dictation is cancelled', () => {
    const { doc, host, asHost, render } = mountEmptyVoiceComposer()
    const voice = render()

    voice.setVoicePartial('临时', null)
    const trailing = host.childNodes.at(-1)
    if (!(trailing instanceof FakeText)) throw new Error('missing trailing cushion')
    trailing.appendData('手写')
    voice.clearVoicePartial()

    expect(host.childNodes).toHaveLength(1)
    expect(fillersIn(host)).toHaveLength(0)
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('手写')
    expect(doc.getSelection().rangeCount).toBe(0)
  })

  it('rejoins existing text on cancel without adding a filler', () => {
    const { host, asHost, render } = mountEmptyVoiceComposer()
    renderSegmentsToHost(asHost, [{ type: 'text', text: '已有输入' }], {
      createChip: () => host.ownerDocument.createElement('span') as unknown as HTMLSpanElement,
    })
    const voice = render()

    voice.setVoicePartial('临时', null)
    voice.clearVoicePartial()
    expect(fillersIn(host)).toHaveLength(0)
    expect(strayCushionsIn(host)).toEqual([])
    expect(host.childNodes.map((node) => node.textContent)).toEqual(['已有输入'])
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('已有输入')
  })
})
