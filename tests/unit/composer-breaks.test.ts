import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { serializeComposerSegments } from '../../src/renderer/src/components/chat/composer-doc.ts'
import {
  readContainerSegments,
  readHostSegments,
} from '../../src/renderer/src/components/chat/composer-dom.ts'
import { referenceDataAttributes } from '../../src/renderer/src/reference-tokens.ts'
import { createFakeComposer, fakeDomGlobals } from '../fixtures/fake-composer-dom.ts'

describe('composer lines at native block boundaries', () => {
  beforeAll(() => {
    for (const [name, value] of Object.entries(fakeDomGlobals())) vi.stubGlobal(name, value)
  })
  afterAll(() => vi.unstubAllGlobals())

  it('serializes a WebKit mention followed by a filler and a paragraph as one line break', () => {
    const { doc, host, asHost } = createFakeComposer()
    const chip = doc.createElement('span')
    const target = { kind: 'node', nodeId: 'a', fallbackName: '工程组' } as const
    for (const [k, v] of Object.entries(referenceDataAttributes(target))) chip.setAttribute(k, v)
    host.appendChild(chip)
    host.appendChild(doc.createTextNode(' 检查'))
    host.appendChild(doc.createElement('br'))
    const wire = () => serializeComposerSegments(readHostSegments(asHost))
    const prefix = '@[node:a "工程组"] 检查'
    expect(wire()).toBe(prefix)
    const block = doc.createElement('div')
    block.appendChild(doc.createTextNode('细节'))
    host.appendChild(block)
    expect(wire()).toBe(`${prefix}\n细节`)
  })

  it('preserves empty paragraphs and intentional line breaks without a trailing browser filler', () => {
    const { doc, host, asHost } = createFakeComposer()
    for (const text of ['第一行', '', '第三行']) {
      const row = doc.createElement('div')
      row.appendChild(text ? doc.createTextNode(text) : doc.createElement('br'))
      host.appendChild(row)
    }
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('第一行\n\n第三行')
    host.appendChild(doc.createElement('br'))
    host.appendChild(doc.createElement('br'))
    expect(serializeComposerSegments(readHostSegments(asHost))).toBe('第一行\n\n第三行\n')
    expect(serializeComposerSegments(readContainerSegments(asHost))).toBe('第一行\n\n第三行\n\n')
  })
})
