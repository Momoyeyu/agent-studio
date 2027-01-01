import { EditorState } from '@codemirror/state'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  decodeClipboardPayload,
  encodeClipboardPayload,
  hasSendableDraft,
  parseComposerWire,
  REFERENCE_CLIPBOARD_MIME,
  serializeComposerSegments,
  serializeDraftForSend,
  stripImageManifest,
} from '../../src/renderer/src/components/chat/composer-doc.ts'
import { buildComposerDecorations } from '../../src/renderer/src/components/chat/composer-md-decorations.ts'
import { segmentsToClipboardHtml } from '../../src/renderer/src/components/chat/composer-ref-clipboard.ts'
import { parseInline } from '../../src/renderer/src/markdown-inline.ts'
import type { MarkdownInline } from '../../src/renderer/src/markdown-types.ts'
import { resolveComposerChipDisplay } from '../../src/renderer/src/reference-display.ts'
import {
  formatReferenceToken,
  isSameReference,
  matchReferenceToken,
  parseReferenceTokens,
  REF_DATA_ATTR,
  type ReferenceTarget,
  readReferenceDataAttributes,
  referenceDataAttributes,
  referenceIdentity,
} from '../../src/renderer/src/reference-tokens.ts'
import { parseMarkdown } from '../../src/renderer/src/report-markdown.ts'
import {
  getNodeDirectorySnapshot,
  getNodeLabelRevision,
  rememberNodeDirectory,
  resetNodeDirectory,
} from '../../src/renderer/src/store-node-directory.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const NODE_REF: ReferenceTarget = { kind: 'node', nodeId: 'n-05679eff', fallbackName: 'Dev-Lead' }
const FILE_REF: ReferenceTarget = { kind: 'file', path: 'src/renderer/src/App.tsx' }
const FOLDER_REF: ReferenceTarget = { kind: 'folder', path: 'src/renderer/src/components' }
const IMAGE_REF: ReferenceTarget = { kind: 'image', attachmentId: '/tmp/a.png', index: 1 }

const PLAIN_MENTIONS =
  '@worker @src/main.ts @src/renderer/ @foo a@b.com \\@node @[unknown] @[node:]'

const collectReferences = (nodes: readonly MarkdownInline[]): ReferenceTarget[] => {
  const found: ReferenceTarget[] = []
  for (const node of nodes) {
    if (node.type === 'reference') found.push(node.target)
    else if ('children' in node && Array.isArray(node.children)) {
      found.push(...collectReferences(node.children))
    }
  }
  return found
}

const makeNode = (overrides: Partial<AgentNode> & Pick<AgentNode, 'id' | 'name'>): AgentNode =>
  ({
    task_id: 'task-1',
    status: 'idle',
    last_active_at: 1_700_000_000_000,
    ...overrides,
  }) as AgentNode

describe('structured reference wire grammar', () => {
  it('round-trips node, file, folder and image sentinels through format and parse', () => {
    const targets: ReferenceTarget[] = [
      { kind: 'node', nodeId: 'n-1', fallbackName: 'Router "A" \\ lead' },
      { kind: 'file', path: 'src/my "quoted"/文件 name.ts' },
      { kind: 'folder', path: 'src/my "quoted"/目录 name' },
      { kind: 'image', attachmentId: '/tmp/shot 1.png', index: 2 },
    ]
    for (const target of targets) {
      const wire = formatReferenceToken(target)
      const matched = matchReferenceToken(wire, 0)
      expect(matched?.raw).toBe(wire)
      expect(isSameReference(matched!.target, target)).toBe(true)
      const expected = target.kind === 'image' ? { ...target, index: 1 } : target
      expect(matched?.target).toEqual(expected)
    }
  })

  it('still recognizes legacy positional [图片 N] and @[图片 N] history tokens', () => {
    expect(parseReferenceTokens('[图片 2] and @[图片 3]').map((t) => t.target)).toEqual([
      { kind: 'image', attachmentId: null, index: 2 },
      { kind: 'image', attachmentId: null, index: 3 },
    ])
  })

  it('skips non-references and embedded brackets without losing adjacent tokens', () => {
    const file = { kind: 'file', path: 'src/[图片 2]/component.ts' } as const
    const tokens = [formatReferenceToken(file), formatReferenceToken(NODE_REF), '[图片 3]']
    const wire = `[图片 1](url) ![图片 2] [@bad ${tokens.join('')}`
    expect(parseReferenceTokens(wire).map((token) => wire.slice(token.start, token.end))).toEqual(
      tokens
    )
  })

  it('matches sentinels embedded in CJK prose without surrounding spaces', () => {
    const wire = `请看${formatReferenceToken(NODE_REF)}和${formatReferenceToken(FILE_REF)}。`
    expect(parseReferenceTokens(wire).map((t) => t.target)).toEqual([NODE_REF, FILE_REF])
  })

  it('never auto-converts hand-typed @names, @paths, emails or escaped @ into tokens', () => {
    expect(parseReferenceTokens(PLAIN_MENTIONS)).toEqual([])
    expect(matchReferenceToken('@worker', 0)).toBeNull()
    expect(matchReferenceToken('@src/main.ts', 0)).toBeNull()
    expect(matchReferenceToken('@src/renderer/', 0)).toBeNull()
    expect(matchReferenceToken('@[folder:""]', 0)).toBeNull()
    expect(matchReferenceToken('@[node:bad id "x"]', 0)).toBeNull()
  })
})

describe('folder reference sentinels', () => {
  it('formats the canonical @[folder:"<path>"] wire form and parses it back verbatim', () => {
    const raw = '@[folder:"src/renderer/src/components"]'
    expect(formatReferenceToken(FOLDER_REF)).toBe(raw)
    expect(parseReferenceTokens(`看看${raw}里的组件`)).toEqual([
      { target: FOLDER_REF, raw, start: 2, end: 2 + raw.length },
    ])
  })

  it('keeps folder and file chips on the same path distinct', () => {
    const sameFile: ReferenceTarget = { kind: 'file', path: 'src/shared' }
    const sameFolder: ReferenceTarget = { kind: 'folder', path: 'src/shared' }
    expect(referenceIdentity(sameFolder)).toBe('folder:src/shared')
    expect(referenceIdentity(sameFile)).toBe('file:src/shared')
    expect(isSameReference(sameFolder, sameFile)).toBe(false)
    expect(matchReferenceToken('@[folder:"src/shared"', 0)).toBeNull()
    expect(parseReferenceTokens('@[file:"src/shared"] @[folder:"src/shared"]')).toHaveLength(2)
  })

  it('renders folder sentinels as chips with their basename and never marks them missing', () => {
    expect(collectReferences(parseInline(formatReferenceToken(FOLDER_REF)))).toEqual([FOLDER_REF])
    expect(resolveComposerChipDisplay(FOLDER_REF, getNodeDirectorySnapshot(), [])).toEqual({
      label: 'components',
      missing: false,
    })
  })

  it('sends folder sentinels verbatim and round-trips them through the clipboard', () => {
    const wire = `review ${formatReferenceToken(FOLDER_REF)} and ${formatReferenceToken(FILE_REF)}`
    expect(serializeDraftForSend(wire, [], [])).toBe(wire)

    const segments = parseComposerWire(wire)
    expect(decodeClipboardPayload(encodeClipboardPayload(segments))).toEqual(segments)

    const html = segmentsToClipboardHtml(segments, () => ({ label: 'components', missing: false }))
    expect(html).toContain(`${REF_DATA_ATTR}="folder"`)
    expect(html).toContain('data-as-ref-id="src/renderer/src/components"')
  })
})

describe('plain-text negative contract across composer, sent bubble and report', () => {
  it('keeps plain @mentions as a single untouched text segment in the composer document', () => {
    expect(parseComposerWire(PLAIN_MENTIONS)).toEqual([{ type: 'text', text: PLAIN_MENTIONS }])
    const state = EditorState.create({ doc: PLAIN_MENTIONS })
    const built = buildComposerDecorations({
      state,
      viewMode: 'rendered',
      chipDecorations: () => [],
    })
    const tags: string[] = []
    built.decorationSet.between(0, PLAIN_MENTIONS.length, (_from, _to, deco) => {
      const tag = (deco.spec as { attributes?: Record<string, string> }).attributes?.['data-md']
      if (tag) tags.push(tag)
    })
    expect(tags).toEqual([])
    expect(built.decorationSet.size).toBe(0)
  })

  it('produces zero reference nodes in rendered Markdown (shared by sent bubbles and reports)', () => {
    expect(collectReferences(parseInline(PLAIN_MENTIONS))).toEqual([])
    const blocks = parseMarkdown(`${PLAIN_MENTIONS}\n\n- @worker\n- @src/main.ts`)
    expect(JSON.stringify(blocks)).not.toContain('"reference"')
  })

  it('renders structured sentinels as reference nodes while skipping code spans and fences', () => {
    const wire = `ask ${formatReferenceToken(NODE_REF)} about ${formatReferenceToken(FILE_REF)}`
    expect(collectReferences(parseInline(wire))).toEqual([NODE_REF, FILE_REF])
    expect(collectReferences(parseInline(`\`${formatReferenceToken(NODE_REF)}\``))).toEqual([])
    const fenced = `\`\`\`\n${formatReferenceToken(NODE_REF)}\n\`\`\``
    expect(JSON.stringify(parseMarkdown(fenced))).not.toContain('"reference"')
  })
})

describe('reference DOM data attributes', () => {
  it('round-trips every target kind through data attributes', () => {
    for (const target of [NODE_REF, FILE_REF, FOLDER_REF, IMAGE_REF]) {
      const attrs = referenceDataAttributes(target)
      expect(attrs[REF_DATA_ATTR]).toBe(target.kind)
      expect(readReferenceDataAttributes((name) => attrs[name] ?? null)).toEqual(target)
    }
  })

  it('rejects incomplete or unknown attribute sets', () => {
    expect(readReferenceDataAttributes(() => null)).toBeNull()
    expect(
      readReferenceDataAttributes((name) => (name === REF_DATA_ATTR ? 'bogus' : null))
    ).toBeNull()
    expect(
      readReferenceDataAttributes((name) => (name === REF_DATA_ATTR ? 'node' : null))
    ).toBeNull()
  })

  it('keys identity on stable ids rather than display names', () => {
    const renamed: ReferenceTarget = { ...NODE_REF, fallbackName: 'Renamed Lead' }
    expect(referenceIdentity(NODE_REF)).toBe(referenceIdentity(renamed))
    expect(isSameReference(NODE_REF, renamed)).toBe(true)
  })
})

describe('composer chip display resolution', () => {
  beforeEach(() => resetNodeDirectory())

  it('uses the live node name after a rename and marks deleted nodes invalid once hydrated', () => {
    rememberNodeDirectory([makeNode({ id: 'n-05679eff', name: 'Dev-Lead' })])
    expect(resolveComposerChipDisplay(NODE_REF, getNodeDirectorySnapshot(), [])).toEqual({
      label: 'Dev-Lead',
      missing: false,
    })

    rememberNodeDirectory([makeNode({ id: 'n-05679eff', name: 'Dev Lead v2' })])
    expect(resolveComposerChipDisplay(NODE_REF, getNodeDirectorySnapshot(), [])).toEqual({
      label: 'Dev Lead v2',
      missing: false,
    })

    rememberNodeDirectory([makeNode({ id: 'n-other', name: 'Other' })])
    expect(resolveComposerChipDisplay(NODE_REF, getNodeDirectorySnapshot(), [])).toEqual({
      label: 'Dev-Lead',
      missing: true,
    })
  })

  it('does not flash invalid before the first directory snapshot hydrates', () => {
    expect(resolveComposerChipDisplay(NODE_REF, getNodeDirectorySnapshot(), [])).toEqual({
      label: 'Dev-Lead',
      missing: false,
    })
  })

  it('binds image chips to attachment identity so removal invalidates only its own chip', () => {
    const second: ReferenceTarget = { kind: 'image', attachmentId: '/tmp/b.png', index: 2 }
    const both = ['/tmp/a.png', '/tmp/b.png']
    expect(resolveComposerChipDisplay(second, getNodeDirectorySnapshot(), both)).toEqual({
      label: '图片 2',
      missing: false,
    })

    const afterRemoval = ['/tmp/b.png']
    expect(resolveComposerChipDisplay(IMAGE_REF, getNodeDirectorySnapshot(), afterRemoval)).toEqual(
      {
        label: '图片 1',
        missing: true,
      }
    )
    expect(resolveComposerChipDisplay(second, getNodeDirectorySnapshot(), afterRemoval)).toEqual({
      label: '图片 1',
      missing: false,
    })
  })

  it('keeps legacy positional image chips and file chips valid', () => {
    const legacy: ReferenceTarget = { kind: 'image', attachmentId: null, index: 4 }
    expect(resolveComposerChipDisplay(legacy, getNodeDirectorySnapshot(), [])).toEqual({
      label: '图片 4',
      missing: false,
    })
    expect(resolveComposerChipDisplay(FILE_REF, getNodeDirectorySnapshot(), [])).toEqual({
      label: 'App.tsx',
      missing: false,
    })
  })
})

describe('node directory store', () => {
  beforeEach(() => resetNodeDirectory())

  it('invalidates composer labels only on hydration, rename or membership changes', () => {
    const node = makeNode({ id: 'n-a', name: 'Alice' })
    rememberNodeDirectory([node])
    const initial = getNodeLabelRevision()
    rememberNodeDirectory([{ ...node, status: 'running', last_active_at: 12 }])
    expect(getNodeLabelRevision()).toBe(initial)
    rememberNodeDirectory([{ ...node, name: 'Bob' }])
    expect(getNodeLabelRevision()).toBe(initial + 1)
    rememberNodeDirectory([{ ...node, name: 'Bob', id: 'n-b' }])
    expect(getNodeLabelRevision()).toBe(initial + 2)
    rememberNodeDirectory([])
    expect(getNodeLabelRevision()).toBe(initial + 3)
  })

  it('preserves entry identity for unchanged nodes and replaces only changed ones', () => {
    const a = makeNode({ id: 'n-a', name: 'A' })
    const b = makeNode({ id: 'n-b', name: 'B' })
    rememberNodeDirectory([a, b])
    const first = getNodeDirectorySnapshot()
    expect(first.hydrated).toBe(true)

    rememberNodeDirectory([a, b])
    expect(getNodeDirectorySnapshot()).toBe(first)

    rememberNodeDirectory([{ ...a, name: 'A2' }, b])
    const next = getNodeDirectorySnapshot()
    expect(next.byId.get('n-b')).toBe(first.byId.get('n-b'))
    expect(next.byId.get('n-a')?.name).toBe('A2')
  })
})

describe('outgoing message serialization', () => {
  it('keeps node and file sentinels verbatim and collapses image chips by attachment identity', () => {
    const imgB: ReferenceTarget = { kind: 'image', attachmentId: '/tmp/b.png', index: 2 }
    const imgA: ReferenceTarget = { kind: 'image', attachmentId: '/tmp/a.png', index: 1 }
    const wire = [
      `cc ${formatReferenceToken(NODE_REF)} see ${formatReferenceToken(FILE_REF)} `,
      `${formatReferenceToken(imgB)} then ${formatReferenceToken(imgA)}`,
    ].join('')
    expect(
      serializeDraftForSend(wire, ['/tmp/a.png', '/tmp/b.png'], ['/tmp/a.png', '/tmp/b.png'])
    ).toBe(
      `cc ${formatReferenceToken(NODE_REF)} see ${formatReferenceToken(FILE_REF)} [图片 2] then [图片 1]\n\n图片 1: /tmp/a.png\n图片 2: /tmp/b.png`
    )
  })

  it('drops unattached image chips and keeps plain @mentions untouched', () => {
    const wire = `ping @worker ${formatReferenceToken(IMAGE_REF)}`
    expect(serializeDraftForSend(wire, [], [])).toBe('ping @worker')
  })

  it('serializes image-only drafts to just the manifest', () => {
    expect(serializeDraftForSend('', ['/tmp/a.png'], ['/tmp/a.png'])).toBe('图片 1: /tmp/a.png')
  })

  it('treats an orphan-image-only draft as unsendable so Send never silently no-ops', () => {
    const orphanOnly = formatReferenceToken(IMAGE_REF)
    expect(hasSendableDraft(orphanOnly, 0)).toBe(false)
    expect(hasSendableDraft(`  ${orphanOnly}\n`, 0)).toBe(false)
    expect(hasSendableDraft(`hi ${orphanOnly}`, 0)).toBe(true)
    expect(hasSendableDraft(formatReferenceToken(NODE_REF), 0)).toBe(true)
    expect(hasSendableDraft('', 1)).toBe(true)
    expect(hasSendableDraft('   ', 0)).toBe(false)
  })

  it('checks Send eligibility against serialization without scanning an entire text draft', () => {
    const parts = [
      '',
      ' ',
      '\n\u00a0',
      '@[图片 1]',
      '[图片2]',
      '@[image:"a.png"]',
      '[图片 1](https://example.test)',
      '![图片 1]',
      '@[image:"bad',
      '@[file:"README.md"]',
      formatReferenceToken(NODE_REF),
      '确认',
      'ok',
    ]
    for (const prefix of parts) {
      for (const suffix of parts) {
        const wire = prefix + suffix
        expect(hasSendableDraft(wire, 0), wire).toBe(Boolean(serializeDraftForSend(wire, [], [])))
        expect(hasSendableDraft(wire, 1)).toBe(true)
      }
    }
  })
})

describe('stripImageManifest (bubble display only)', () => {
  it('reduces a manifest-only body to empty text', () => {
    const sent = serializeDraftForSend('', ['/tmp/a.png'], ['/tmp/a.png'])
    expect(stripImageManifest(sent)).toBe('')
    expect(stripImageManifest('图片 1: /tmp/a.png\n图片 2: /tmp/b.png\n')).toBe('')
  })

  it('strips a blank-line-separated multi-image manifest while keeping inline markers', () => {
    const imgA: ReferenceTarget = { kind: 'image', attachmentId: '/tmp/a.png', index: 1 }
    const imgB: ReferenceTarget = { kind: 'image', attachmentId: '/tmp/b.png', index: 2 }
    const wire = `compare ${formatReferenceToken(imgA)} with ${formatReferenceToken(imgB)}`
    const sent = serializeDraftForSend(
      wire,
      ['/tmp/a.png', '/tmp/b.png'],
      ['/tmp/a.png', '/tmp/b.png']
    )
    expect(sent).toBe('compare [图片 1] with [图片 2]\n\n图片 1: /tmp/a.png\n图片 2: /tmp/b.png')
    expect(stripImageManifest(sent)).toBe('compare [图片 1] with [图片 2]')
  })

  it('strips manifest paths that contain spaces', () => {
    const dir = '/Users/x/.agent-studio/tasks/t 1/clipboard'
    const sent = serializeDraftForSend(
      'see',
      [`${dir}/my shot.png`],
      [`${dir}/my shot.png`, `${dir}/second image 2.png`]
    )
    expect(stripImageManifest(sent)).toBe('see')
  })

  it('never eats mid-message or single-newline 图片 N: lines', () => {
    expect(stripImageManifest('see 图片 1: foo for details')).toBe('see 图片 1: foo for details')
    expect(stripImageManifest('图片 1: foo\n\nbar')).toBe('图片 1: foo\n\nbar')
    expect(stripImageManifest('note\n图片 1: foo')).toBe('note\n图片 1: foo')
    expect(stripImageManifest('图片 1: foo\n\nbar\n\n图片 1: /tmp/a.png')).toBe(
      '图片 1: foo\n\nbar'
    )
    expect(stripImageManifest('plain text')).toBe('plain text')
  })
})

describe('clipboard payload and HTML', () => {
  it('uses a versioned private MIME payload that round-trips chips and text', () => {
    expect(REFERENCE_CLIPBOARD_MIME).toBe('application/x-agent-studio-refs')
    const segments = parseComposerWire(
      `hi ${formatReferenceToken(NODE_REF)}\n${formatReferenceToken(FILE_REF)}`
    )
    const encoded = encodeClipboardPayload(segments)
    expect(decodeClipboardPayload(encoded)).toEqual(segments)
    expect(serializeComposerSegments(decodeClipboardPayload(encoded)!)).toBe(
      serializeComposerSegments(segments)
    )
  })

  it('rejects malformed, wrong-version and oversized clipboard payloads', () => {
    expect(decodeClipboardPayload('not json')).toBeNull()
    expect(decodeClipboardPayload(JSON.stringify({ version: 2, segments: [] }))).toBeNull()
    expect(
      decodeClipboardPayload(
        JSON.stringify({ version: 1, segments: [{ type: 'ref', target: { kind: 'node' } }] })
      )
    ).toBeNull()
    const tooMany = Array.from({ length: 513 }, () => ({ type: 'text', text: 'x' }))
    expect(decodeClipboardPayload(JSON.stringify({ version: 1, segments: tooMany }))).toBeNull()
  })

  it('escapes external HTML in clipboard output while preserving chip attributes and blank lines', () => {
    const html = segmentsToClipboardHtml(
      [
        { type: 'text', text: '<script>alert("x")</script>\n\n' },
        { type: 'ref', target: NODE_REF },
      ],
      () => ({ label: 'Dev-Lead', missing: false })
    )
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('<div><br></div>')
    expect(html).toContain(`${REF_DATA_ATTR}="node"`)
    expect(html).toContain('data-as-ref-id="n-05679eff"')
  })
})
