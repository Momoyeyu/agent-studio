import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  type GuardNode,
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
import {
  createVoicePartialController,
  VOICE_PARTIAL_ATTR,
} from '../../src/renderer/src/components/chat/voice-provisional-span.ts'
import { createFakeComposer, FakeElement, fakeDomGlobals } from '../fixtures/fake-composer-dom.ts'

const FILLER_ATTR = 'data-as-empty-filler'

const fillersIn = (host: FakeElement) =>
  host.childNodes.filter(
    (node): node is FakeElement => node instanceof FakeElement && node.hasAttribute(FILLER_ATTR)
  )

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
