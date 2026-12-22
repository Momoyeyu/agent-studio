import { describe, expect, it } from 'vitest'
import {
  type MarkdownBlock,
  type MarkdownInline,
  parseInline,
  parseMarkdown,
} from '../../src/renderer/src/report-markdown.ts'
import {
  clampReportsPanelWidth,
  countUnreadReports,
  formatReportMarkdown,
  formatReportTimestamp,
  mergeReportsLastReadAt,
  parseReportsPanelOpen,
  parseReportsPanelWidth,
  REPORTS_PANEL_DEFAULT_WIDTH,
  REPORTS_PANEL_MAX_WIDTH,
  REPORTS_PANEL_MIN_WIDTH,
  resolveReportNodeName,
  resolveReportNodeRole,
  sortReportsChronologically,
  type UserReport,
} from '../../src/renderer/src/reports-types.ts'
import type { NodeRole } from '../../src/shared/types.ts'

const collectLinks = (nodes: MarkdownInline[]): string[] => {
  const urls: string[] = []
  for (const node of nodes) {
    if (node.type === 'link') {
      urls.push(node.url)
      urls.push(...collectLinks(node.children))
    } else if ('children' in node) {
      urls.push(...collectLinks(node.children))
    }
  }
  return urls
}

const collectBlockLinks = (blocks: MarkdownBlock[]): string[] => {
  const urls: string[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'heading':
      case 'paragraph':
        urls.push(...collectLinks(block.children))
        break
      case 'blockquote':
        urls.push(...collectBlockLinks(block.children))
        break
      case 'list':
        for (const item of block.items) urls.push(...collectBlockLinks(item))
        break
      case 'table':
        for (const cell of block.header) urls.push(...collectLinks(cell))
        for (const row of block.rows) for (const cell of row) urls.push(...collectLinks(cell))
        break
      default:
        break
    }
  }
  return urls
}

const makeReport = (overrides: Partial<UserReport>): UserReport => ({
  id: 'r-1',
  task_id: 't-1',
  node_id: 'n-1',
  node_name: 'worker',
  node_role: 'worker',
  preset_id: 'claude',
  emoji: null,
  title: null,
  body: 'done',
  created_at: 1_700_000_000_000,
  ...overrides,
})

describe('parseMarkdown blocks', () => {
  it('parses ATX headings, paragraphs, and horizontal rules', () => {
    const blocks = parseMarkdown('# 结论 ##\n\n第一段\n第二行\n\n---\n\n### 小节')
    expect(blocks).toEqual([
      { type: 'heading', level: 1, children: [{ type: 'text', text: '结论' }] },
      { type: 'paragraph', children: [{ type: 'text', text: '第一段\n第二行' }] },
      { type: 'hr' },
      { type: 'heading', level: 3, children: [{ type: 'text', text: '小节' }] },
    ])
  })

  it('parses fenced code blocks verbatim without interpreting Markdown or HTML inside', () => {
    const md = '```bash\nstudio report --user "**hi**" <script>alert(1)</script>\n```'
    expect(parseMarkdown(md)).toEqual([
      {
        type: 'code',
        language: 'bash',
        code: 'studio report --user "**hi**" <script>alert(1)</script>',
      },
    ])

    expect(parseMarkdown('~~~\nplain\n~~~')).toEqual([
      { type: 'code', language: '', code: 'plain' },
    ])
    expect(parseMarkdown('~~~\nplain\n')).toEqual([{ type: 'code', language: '', code: 'plain\n' }])
  })

  it('parses ordered, unordered, loose, and nested lists', () => {
    const md = '- 第一项\n  - 子项 A\n  - 子项 B\n\n- 第二项\n\n3. 第三步\n4. 第四步'
    const blocks = parseMarkdown(md)
    expect(blocks).toHaveLength(2)

    const [first, second] = blocks
    if (!first || first.type !== 'list') throw new Error('expected unordered list')
    expect(first.ordered).toBe(false)
    expect(first.items).toHaveLength(2)
    expect(first.items[0]?.[0]).toEqual({
      type: 'paragraph',
      children: [{ type: 'text', text: '第一项' }],
    })
    expect(first.items[0]?.[1]).toMatchObject({ type: 'list', ordered: false })

    if (!second || second.type !== 'list') throw new Error('expected ordered list')
    expect(second).toMatchObject({ type: 'list', ordered: true, start: 3 })
    expect(second.items).toHaveLength(2)
  })

  it('parses GFM tables with alignments, escaped pipes, and pipes inside code spans', () => {
    const md = [
      '| 指标 | 值 | 说明 |',
      '| :--- | ---: | :---: |',
      '| `a \\| b` | **42** | [文档](https://example.com) |',
      '| 短行 |',
      '| `x | y` | c \\| d | e |',
    ].join('\n')
    const blocks = parseMarkdown(md)
    expect(blocks).toHaveLength(1)
    const [table] = blocks
    if (!table || table.type !== 'table') throw new Error('expected table')
    expect(table.align).toEqual(['left', 'right', 'center'])
    expect(table.header[0]).toEqual([{ type: 'text', text: '指标' }])
    expect(table.rows).toHaveLength(3)
    expect(table.rows[0]?.[0]).toEqual([{ type: 'code', text: 'a | b' }])
    expect(table.rows[0]?.[1]).toEqual([
      { type: 'strong', children: [{ type: 'text', text: '42' }] },
    ])
    expect(table.rows[0]?.[2]).toEqual([
      { type: 'link', url: 'https://example.com/', children: [{ type: 'text', text: '文档' }] },
    ])
    expect(table.rows[1]).toHaveLength(3)
    expect(table.rows[2]?.[0]).toEqual([{ type: 'code', text: 'x | y' }])
    expect(table.rows[2]?.[1]).toEqual([{ type: 'text', text: 'c | d' }])
  })

  it('does not treat ordinary pipe text without a delimiter row as a table', () => {
    expect(parseMarkdown('a | b\njust text')[0]?.type).toBe('paragraph')
  })

  it('parses blockquotes recursively', () => {
    const blocks = parseMarkdown('> **重要**\n> 需要拍板')
    expect(blocks).toEqual([
      {
        type: 'blockquote',
        children: [
          {
            type: 'paragraph',
            children: [
              { type: 'strong', children: [{ type: 'text', text: '重要' }] },
              { type: 'text', text: '\n需要拍板' },
            ],
          },
        ],
      },
    ])
  })
})

describe('parseInline formatting', () => {
  it('parses bold, italic, bold-italic, strikethrough, inline code, and escapes', () => {
    expect(
      parseInline('**粗体** *斜体* ***粗斜体*** ~~删除~~ `code` ``a ` b`` \\*literal\\*')
    ).toEqual([
      { type: 'strong', children: [{ type: 'text', text: '粗体' }] },
      { type: 'text', text: ' ' },
      { type: 'emphasis', children: [{ type: 'text', text: '斜体' }] },
      { type: 'text', text: ' ' },
      {
        type: 'strong',
        children: [{ type: 'emphasis', children: [{ type: 'text', text: '粗斜体' }] }],
      },
      { type: 'text', text: ' ' },
      { type: 'strikethrough', children: [{ type: 'text', text: '删除' }] },
      { type: 'text', text: ' ' },
      { type: 'code', text: 'code' },
      { type: 'text', text: ' ' },
      { type: 'code', text: 'a ` b' },
      { type: 'text', text: ' *literal*' },
    ])
  })

  it('keeps snake_case identifiers intact while supporting _italic_ and __bold__', () => {
    expect(parseInline('task_id 与 AGENT_STUDIO_NODE_ID、foo_bar_baz')).toEqual([
      { type: 'text', text: 'task_id 与 AGENT_STUDIO_NODE_ID、foo_bar_baz' },
    ])
    expect(parseInline('_斜体_ 和 __粗体__')).toEqual([
      { type: 'emphasis', children: [{ type: 'text', text: '斜体' }] },
      { type: 'text', text: ' 和 ' },
      { type: 'strong', children: [{ type: 'text', text: '粗体' }] },
    ])
  })

  it('parses safe links, balanced parentheses, and autolinks', () => {
    const nodes = parseInline(
      '[发布说明](https://example.com/a_(b)) 与 [邮件](mailto:dev@example.com) 与 <https://example.com/docs>'
    )
    expect(collectLinks(nodes)).toEqual([
      'https://example.com/a_(b)',
      'mailto:dev@example.com',
      'https://example.com/docs',
    ])
  })
})

describe('Markdown XSS and unsafe URL hardening', () => {
  it('renders raw HTML tags strictly as plain text nodes', () => {
    const payload =
      '<script>alert(1)</script> <img src=x onerror=alert(1)> <iframe src="https://evil.example"></iframe>'
    const nodes = parseInline(payload)
    expect(nodes).toEqual([{ type: 'text', text: payload }])
  })

  it('never produces clickable links for javascript:, data:, vbscript:, or control-char obfuscated URLs', () => {
    const payloads = [
      '[click](javascript:alert(1))',
      '[click](JaVaScRiPt:alert(1))',
      '[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
      '[click](vbscript:msgbox(1))',
      '[click](java\nscript:alert(1))',
      '[click](  javascript:alert(1)  )',
      '![tracking](https://evil.example/pixel.png)',
    ]
    for (const payload of payloads) {
      const links = collectBlockLinks(parseMarkdown(payload))
      expect(links, payload).toEqual([])
    }
  })

  it('bounds recursion on pathological nesting without throwing', () => {
    const deepInline = `${'**'.repeat(80)}x${'**'.repeat(80)}`
    const deepQuote = `${'> '.repeat(80)}hello`
    expect(() => parseMarkdown(`${deepInline}\n\n${deepQuote}`)).not.toThrow()
  })
})

describe('report feed helpers', () => {
  it('sorts reports chronologically without mutating the input', () => {
    const input = [
      makeReport({ id: 'b', created_at: 300 }),
      makeReport({ id: 'a', created_at: 100 }),
      makeReport({ id: 'c', created_at: 200 }),
    ]
    const sorted = sortReportsChronologically(input)
    expect(sorted.map((r) => r.id)).toEqual(['a', 'c', 'b'])
    expect(input.map((r) => r.id)).toEqual(['b', 'a', 'c'])
  })

  it('preserves server insertion order for reports sharing the same millisecond', () => {
    const input = [
      makeReport({ id: 'f00dbabe-0000-4000-8000-000000000003', created_at: 1000 }),
      makeReport({ id: '9abcdef0-0000-4000-8000-000000000002', created_at: 1000 }),
      makeReport({ id: '12345678-0000-4000-8000-000000000001', created_at: 1000 }),
      makeReport({ id: '00000000-0000-4000-8000-000000000004', created_at: 999 }),
    ]
    const sorted = sortReportsChronologically(input)
    expect(sorted.map((r) => r.id)).toEqual([
      '00000000-0000-4000-8000-000000000004',
      'f00dbabe-0000-4000-8000-000000000003',
      '9abcdef0-0000-4000-8000-000000000002',
      '12345678-0000-4000-8000-000000000001',
    ])
  })

  it('uses the current sender name across renames and falls back to the original for deleted nodes', () => {
    const report = makeReport({ node_name: 'worker' })
    expect(resolveReportNodeName(report, 'chief')).toBe('chief')
    expect(resolveReportNodeName(report, '  ')).toBe('worker')
    expect(resolveReportNodeName(report)).toBe('worker')
    expect(resolveReportNodeName({ node_name: '' })).toBe('Agent')
    expect(report.node_name).toBe('worker')
  })

  it('prefers the report role snapshot so leader badges survive node changes or deletion', () => {
    const leaderReport = makeReport({ node_role: 'leader' })
    expect(resolveReportNodeRole(leaderReport, 'worker')).toBe('leader')
    expect(resolveReportNodeRole(leaderReport, undefined)).toBe('leader')

    const workerReport = makeReport({ node_role: 'worker' })
    expect(resolveReportNodeRole(workerReport, 'leader')).toBe('worker')

    const legacyReport: Partial<UserReport> = makeReport({})
    delete legacyReport.node_role
    expect(resolveReportNodeRole(legacyReport, 'leader')).toBe('leader')
    expect(resolveReportNodeRole(legacyReport, undefined)).toBeNull()

    const nullRoleReport = { ...makeReport({}), node_role: null as NodeRole | null }
    expect(resolveReportNodeRole(nullRoleReport, 'worker')).toBe('worker')
  })

  it('counts unread reports relative to lastReadAt', () => {
    const items = [
      makeReport({ id: '1', created_at: 100 }),
      makeReport({ id: '2', created_at: 200 }),
      makeReport({ id: '3', created_at: 300 }),
    ]
    expect(countUnreadReports(items, null)).toBe(3)
    expect(countUnreadReports(items, 200)).toBe(1)
    expect(countUnreadReports(items, 300)).toBe(0)
    expect(countUnreadReports([], null)).toBe(0)
  })

  it('merges remote lastReadAt with the local read floor without regressions', () => {
    expect(mergeReportsLastReadAt(null, 0)).toBeNull()
    expect(mergeReportsLastReadAt(500, 0)).toBe(500)
    expect(mergeReportsLastReadAt(500, 900)).toBe(900)
    expect(mergeReportsLastReadAt(null, 900)).toBe(900)
  })

  it('formats report markdown for copying with or without a title', () => {
    expect(formatReportMarkdown({ title: ' 里程碑 ', body: '完成' })).toBe('# 里程碑\n\n完成')
    expect(formatReportMarkdown({ title: '   ', body: '完成' })).toBe('完成')
    expect(formatReportMarkdown({ title: null, body: '完成' })).toBe('完成')
  })

  it('formats timestamps into concise relative/day labels plus an absolute tooltip', () => {
    const now = new Date(2026, 11, 10, 15, 30, 0).getTime()
    expect(formatReportTimestamp(now - 10_000, now).relative).toBe('刚刚')
    expect(formatReportTimestamp(now - 5 * 60_000, now).relative).toBe('5 分钟前')
    expect(formatReportTimestamp(new Date(2026, 11, 10, 9, 5, 0).getTime(), now).relative).toBe(
      '09:05'
    )
    expect(formatReportTimestamp(new Date(2026, 11, 9, 18, 20, 0).getTime(), now).relative).toBe(
      '昨天 18:20'
    )
    expect(formatReportTimestamp(new Date(2026, 2, 3, 8, 0, 0).getTime(), now).relative).toBe(
      '03-03 08:00'
    )
    expect(formatReportTimestamp(new Date(2025, 2, 3, 8, 0, 0).getTime(), now).relative).toBe(
      '2025-03-03 08:00'
    )
    expect(formatReportTimestamp(now, now).absolute).toBe('2026-12-10 15:30:00')
  })

  it('treats fresh reports with slight negative clock skew or midnight rollover as 刚刚', () => {
    const now = new Date(2026, 11, 10, 15, 30, 0).getTime()
    expect(formatReportTimestamp(now + 1, now).relative).toBe('刚刚')
    expect(formatReportTimestamp(now + 1_500, now).relative).toBe('刚刚')
    expect(formatReportTimestamp(now + 29_000, now).relative).toBe('刚刚')
    expect(formatReportTimestamp(now + 59_000, now).relative).toBe('刚刚')
    expect(formatReportTimestamp(now - 44_000, now).relative).toBe('刚刚')
    expect(formatReportTimestamp(now - 60_000, now).relative).toBe('1 分钟前')
    expect(formatReportTimestamp(now + 120_000, now).relative).not.toBe('刚刚')

    const afterMidnight = new Date(2026, 11, 11, 0, 0, 10).getTime()
    const beforeMidnight = new Date(2026, 11, 10, 23, 59, 50).getTime()
    expect(formatReportTimestamp(beforeMidnight, afterMidnight).relative).toBe('刚刚')
    expect(
      formatReportTimestamp(new Date(2026, 11, 10, 23, 55, 10).getTime(), afterMidnight).relative
    ).toBe('5 分钟前')
  })

  it('clamps and parses persisted panel width and open state', () => {
    expect(clampReportsPanelWidth(10)).toBe(REPORTS_PANEL_MIN_WIDTH)
    expect(clampReportsPanelWidth(9999)).toBe(REPORTS_PANEL_MAX_WIDTH)
    expect(clampReportsPanelWidth(Number.NaN)).toBe(REPORTS_PANEL_DEFAULT_WIDTH)
    expect(parseReportsPanelWidth('420')).toBe(420)
    expect(parseReportsPanelWidth('invalid')).toBe(REPORTS_PANEL_DEFAULT_WIDTH)
    expect(parseReportsPanelWidth(null)).toBe(REPORTS_PANEL_DEFAULT_WIDTH)
    expect(parseReportsPanelOpen(null)).toBe(true)
    expect(parseReportsPanelOpen('1')).toBe(true)
    expect(parseReportsPanelOpen('0')).toBe(false)
  })
})
