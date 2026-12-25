import { describe, expect, it } from 'vitest'
import {
  buildMentionSections,
  flattenMentionSections,
  MAX_FILE_RESULTS,
  MAX_FOLDER_RESULTS,
  MAX_NODE_RESULTS,
  type MentionSources,
  mentionTargetOf,
} from '../../src/renderer/src/components/chat/mention-items.ts'
import {
  findMentionTrigger,
  matchFilePath,
  matchMentionText,
  rankMentionCandidates,
  splitHighlightRuns,
} from '../../src/renderer/src/components/chat/mention-search.ts'
import type { NodeDirectoryEntry } from '../../src/renderer/src/store-node-directory.ts'
import {
  formatCompactNodeStatusLabel,
  resolveNodeDotStatus,
} from '../../src/renderer/src/workspace-badges.ts'

const node = (
  id: string,
  name: string,
  overrides: Partial<NodeDirectoryEntry> = {}
): NodeDirectoryEntry => ({
  id,
  taskId: 'task-1',
  name,
  status: 'idle',
  sessionIssue: null,
  exitCode: null,
  lastActiveAt: 1_700_000_000_000,
  ...overrides,
})

const sources = (overrides: Partial<MentionSources> = {}): MentionSources => ({
  nodes: [node('n-1', 'Router A'), node('n-2', 'Dev-Lead'), node('n-3', 'QA-Lead')],
  currentNodeId: 'n-2',
  dirs: ['src', 'src/renderer/src', 'src/kernel', 'docs'],
  files: ['src/renderer/src/App.tsx', 'src/kernel/index.ts', 'docs/Router A notes.md'],
  attachments: [
    { filePath: '/tmp/shot.png', name: 'shot.png' },
    { filePath: '/tmp/router-diagram.png', name: 'router-diagram.png' },
  ],
  ...overrides,
})

describe('findMentionTrigger', () => {
  it('opens at start of text, after whitespace, punctuation or Han characters', () => {
    expect(findMentionTrigger('@dev', 4)).toEqual({ start: 0, end: 4, query: 'dev' })
    expect(findMentionTrigger('ask @dev', 8)).toEqual({ start: 4, end: 8, query: 'dev' })
    expect(findMentionTrigger('(@dev', 5)).toEqual({ start: 1, end: 5, query: 'dev' })
    expect(findMentionTrigger('请看@dev', 6)).toEqual({ start: 2, end: 6, query: 'dev' })
    expect(findMentionTrigger('hi,@dev', 7)).toEqual({ start: 3, end: 7, query: 'dev' })
  })

  it('keeps the popup open across spaces and only reads text left of the caret', () => {
    expect(findMentionTrigger('@Router A tail', 9)).toEqual({
      start: 0,
      end: 9,
      query: 'Router A',
    })
  })

  it('does not open inside emails, paths, escaped @, across newlines, or past the length cap', () => {
    expect(findMentionTrigger('user@host', 9)).toBeNull()
    expect(findMentionTrigger('src/@main', 9)).toBeNull()
    expect(findMentionTrigger('\\@dev', 5)).toBeNull()
    expect(findMentionTrigger('a@dev', 5)).toBeNull()
    expect(findMentionTrigger('@dev\nmore', 9)).toBeNull()
    expect(findMentionTrigger('plain text', 10)).toBeNull()
    expect(findMentionTrigger(`@${'x'.repeat(65)}`, 66)).toBeNull()
  })
})

describe('matchMentionText', () => {
  it('matches case-insensitively with in-order character skipping (RouA / roua → Router A)', () => {
    const upper = matchMentionText('RouA', 'Router A')
    const lower = matchMentionText('roua', 'Router A')
    expect(upper).not.toBeNull()
    expect(upper).toEqual(lower)
    expect(upper?.indices.map((i) => 'Router A'[i]).join('')).toBe('RouA')
  })

  it('ignores spaces in the query and ranks exact > prefix > substring > scattered', () => {
    const exact = matchMentionText('router a', 'Router A')?.score ?? -1
    const prefix = matchMentionText('rou', 'Router A')?.score ?? -1
    const substring = matchMentionText('lead', 'QA-Lead')?.score ?? -1
    const scattered = matchMentionText('ql', 'QA-Lead')?.score ?? -1
    expect(exact).toBeGreaterThan(prefix)
    expect(prefix).toBeGreaterThan(substring)
    expect(substring).toBeGreaterThan(scattered)
  })

  it('returns null when characters are missing or out of order', () => {
    expect(matchMentionText('ar', 'Router A')).toBeNull()
    expect(matchMentionText('xyz', 'Router A')).toBeNull()
  })
})

describe('rankMentionCandidates and matchFilePath', () => {
  it('applies bonuses, breaks ties by shorter text then lexicographically, and respects limit', () => {
    const ranked = rankMentionCandidates(
      'dev',
      [
        { item: 'a', kind: 'node', text: 'Dev-Lead' },
        { item: 'b', kind: 'node', text: 'Dev' },
        { item: 'c', kind: 'node', text: 'Dev' },
        { item: 'd', kind: 'node', text: 'QA Dev', bonus: 5000 },
      ],
      3
    )
    expect(ranked.map((r) => r.item)).toEqual(['d', 'b', 'c'])
  })

  it('projects basename match indices onto the full file path', () => {
    const path = 'src/renderer/src/App.tsx'
    const match = matchFilePath('app', path)
    expect(match).not.toBeNull()
    expect(match?.indices.map((i) => path[i]).join('')).toBe('App')
    expect(matchFilePath('zzz', path)).toBeNull()
  })
})

describe('splitHighlightRuns', () => {
  it('splits matched and unmatched runs while preserving the full text', () => {
    const runs = splitHighlightRuns('Router A', [0, 1, 2, 7])
    expect(runs).toEqual([
      { text: 'Rou', matched: true },
      { text: 'ter ', matched: false },
      { text: 'A', matched: true },
    ])
    expect(splitHighlightRuns('Router A', [])).toEqual([{ text: 'Router A', matched: false }])
  })
})

describe('buildMentionSections', () => {
  it('lists nodes and images immediately on an empty query but omits files', () => {
    const sections = buildMentionSections('', sources())
    expect(sections.map((s) => s.kind)).toEqual(['node', 'image'])
    expect(sections[0]?.items).toHaveLength(3)
    const current = sections[0]?.items.find((item) => item.kind === 'node' && item.isCurrent)
    expect(current?.target).toEqual({ kind: 'node', nodeId: 'n-2', fallbackName: 'Dev-Lead' })
    expect(sections[1]?.title).toBe('图片')
    expect(sections[1]?.items).toEqual([
      {
        kind: 'image',
        target: { kind: 'image', attachmentId: '/tmp/shot.png', index: 1 },
        label: '图片 1',
        name: 'shot.png',
        filePath: '/tmp/shot.png',
        indices: [],
      },
      {
        kind: 'image',
        target: { kind: 'image', attachmentId: '/tmp/router-diagram.png', index: 2 },
        label: '图片 2',
        name: 'router-diagram.png',
        filePath: '/tmp/router-diagram.png',
        indices: [],
      },
    ])
  })

  it('searches nodes, files and images together once a query is typed', () => {
    const sections = buildMentionSections('rou', sources())
    expect(sections.map((s) => s.kind)).toEqual(['node', 'file', 'image'])
    const flat = flattenMentionSections(sections)
    expect(flat.some((item) => item.kind === 'node' && item.name === 'Router A')).toBe(true)
    expect(
      flat.some((item) => item.kind === 'file' && item.path === 'docs/Router A notes.md')
    ).toBe(true)
    expect(
      flat.some((item) => item.kind === 'image' && item.filePath === '/tmp/router-diagram.png')
    ).toBe(true)
    expect(mentionTargetOf(flat[0]!)).toEqual(flat[0]!.target)
  })

  it('carries fault and dormant presence so @ rows match the sidebar dot', () => {
    const sections = buildMentionSections('', {
      ...sources(),
      nodes: [
        node('n-dormant', 'Sleeper', { status: 'stopped' }),
        node('n-fault', 'Broken', { status: 'stopped', sessionIssue: 'spawn_fault' }),
        node('n-crash', 'Crashed', { status: 'exited', exitCode: 1 }),
      ],
    })
    const byName = Object.fromEntries(
      flattenMentionSections(sections).map((item) => [
        item.kind === 'node' ? item.name : '',
        item.kind === 'node'
          ? [resolveNodeDotStatus(item.presence), formatCompactNodeStatusLabel(item.presence)]
          : null,
      ])
    )
    expect(byName.Sleeper).toEqual(['stopped', '已停止'])
    expect(byName.Broken).toEqual(['exited', '异常'])
    expect(byName.Crashed).toEqual(['exited', '异常'])
  })

  it('lists folders ahead of files on a query and omits them on an empty query', () => {
    expect(buildMentionSections('', sources()).map((s) => s.kind)).toEqual(['node', 'image'])
    const sections = buildMentionSections('renderer', sources())
    expect(sections.map((s) => s.kind)).toEqual(['folder', 'file'])
    expect(sections[0]?.title).toBe('文件夹')
    expect(sections[0]?.items).toEqual([
      {
        kind: 'folder',
        target: { kind: 'folder', path: 'src/renderer/src' },
        path: 'src/renderer/src',
        indices: [4, 5, 6, 7, 8, 9, 10, 11],
      },
    ])
  })

  it('drops empty sections and caps node, folder and file result counts', () => {
    const manyNodes = Array.from({ length: 20 }, (_, i) => node(`n-${i}`, `Worker ${i}`))
    const manyDirs = Array.from({ length: 20 }, (_, i) => `src/worker-${i}`)
    const manyFiles = Array.from({ length: 40 }, (_, i) => `src/worker-${i}.ts`)
    const sections = buildMentionSections(
      'worker',
      sources({ nodes: manyNodes, dirs: manyDirs, files: manyFiles })
    )
    const byKind = Object.fromEntries(sections.map((s) => [s.kind, s.items.length]))
    expect(byKind.node).toBe(MAX_NODE_RESULTS)
    expect(byKind.folder).toBe(MAX_FOLDER_RESULTS)
    expect(byKind.file).toBe(MAX_FILE_RESULTS)
    expect(byKind.image).toBeUndefined()
  })
})
