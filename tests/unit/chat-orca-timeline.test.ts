import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHAT_BRAND_PROFILES,
  type ChatBrandFamily,
  normalizeChatBrandFamily,
  resolveChatBrandFamily,
  resolveChatBrandProfile,
} from '../../src/renderer/src/components/chat/chat-brand.ts'
import {
  clearChatDisclosures,
  getChatDisclosures,
  MAX_CHAT_DISCLOSURES,
  nextDisclosureMap,
  readChatDisclosure,
  subscribeChatDisclosures,
  writeChatDisclosure,
} from '../../src/renderer/src/components/chat/chat-disclosure.ts'
import { CHAT_STATUS_SLOT_CLASS } from '../../src/renderer/src/components/chat/chat-layout.ts'
import {
  shouldShowTurnIndicator,
  summarizeChatProcess,
} from '../../src/renderer/src/components/chat/chat-node-messages.ts'
import {
  chatToolRunIcon,
  chatToolTarget,
  chatToolVerb,
  classifyChatTool,
  summarizeToolRun,
} from '../../src/renderer/src/components/chat/chat-tool-meta.ts'
import {
  buildChatTurns,
  computeWorkedMs,
  flattenTurnEntries,
  formatWorkedDuration,
  pruneCancelledQueueItems,
} from '../../src/renderer/src/components/chat/chat-turns.ts'
import type {
  ChatSessionSegment,
  ChatTimelineItem,
  ChatToolCallInfo,
} from '../../src/shared/chat-types.ts'

const T0 = Date.parse('2026-12-17T10:00:00.000Z')

const makeItem = (
  id: string,
  seq: number,
  patch: Partial<ChatTimelineItem> = {}
): ChatTimelineItem => ({
  id,
  segment_id: 'seg-1',
  seq,
  kind: 'tool_call',
  created_at: null,
  text: '',
  ...patch,
})

const tool = (
  name: string,
  status: ChatToolCallInfo['status'] = 'done',
  summary = `${name} target`,
  output_tail?: string
): ChatToolCallInfo => ({
  name,
  summary,
  status,
  ...(output_tail ? { output_tail } : {}),
})

const makeSegment = (
  id: string,
  seq: number,
  patch: Partial<ChatSessionSegment> = {}
): ChatSessionSegment => ({
  id,
  node_id: 'n-1',
  task_id: 'task-1',
  seq,
  kind: 'launch',
  preset_id: 'claude',
  base_preset_id: null,
  session_id: '11111111-2222-4333-8444-555555555555',
  cwd: '/tmp/project',
  from_preset_id: null,
  note: null,
  started_at: T0 + seq * 1_000,
  ended_at: null,
  ...patch,
})

describe('chat brand mapping', () => {
  it('normalizes built-in ids, aliases, paths, and Windows launchers', () => {
    expect(normalizeChatBrandFamily('claude')).toBe('claude')
    expect(normalizeChatBrandFamily('claude-code')).toBe('claude')
    expect(normalizeChatBrandFamily('/usr/local/bin/codex')).toBe('codex')
    expect(normalizeChatBrandFamily('C:\\Tools\\gemini-cli.CMD --yolo')).toBe('gemini')
    expect(normalizeChatBrandFamily('env FOO=1 kimi-cli')).toBe('kimi')
    expect(normalizeChatBrandFamily('antigravity')).toBe('agy')
    expect(normalizeChatBrandFamily('opencode-ai')).toBe('opencode')
    expect(normalizeChatBrandFamily('qwen-code')).toBe('qwen')
    expect(normalizeChatBrandFamily('custom-wrapper --flag')).toBe('generic')
    expect(normalizeChatBrandFamily(null)).toBe('generic')
  })

  it('resolves family by priority and falls back from custom wrappers to base preset or latest segment', () => {
    expect(
      resolveChatBrandFamily({ cliFamily: 'codex', basePresetId: 'claude', presetId: 'kimi' })
    ).toBe('codex')
    expect(
      resolveChatBrandFamily({ startupCommand: 'custom-wrapper run', basePresetId: 'claude' })
    ).toBe('claude')
    expect(
      resolveChatBrandFamily({
        presetId: 'custom-alias',
        segments: [
          makeSegment('s1', 1, { preset_id: 'claude' }),
          makeSegment('s2', 2, { preset_id: 'my-kimi', base_preset_id: 'kimi' }),
        ],
      })
    ).toBe('kimi')
    expect(resolveChatBrandFamily({})).toBe('generic')
  })

  it('gives Codex and OpenCode prompt-strip framing and other CLIs card framing', () => {
    expect(resolveChatBrandProfile({ cliFamily: 'codex' }).userStyle).toBe('prompt-strip')
    expect(resolveChatBrandProfile({ cliFamily: 'opencode' }).userStyle).toBe('prompt-strip')
    for (const family of ['claude', 'gemini', 'kimi', 'agy', 'qwen', 'generic'] as const) {
      expect(CHAT_BRAND_PROFILES[family].userStyle).toBe('card')
    }
  })

  it('defines dark and light brand tokens for every branded CLI without !important', () => {
    const css = readFileSync(new URL('../../src/renderer/src/index.css', import.meta.url), 'utf8')
    const branded = (Object.keys(CHAT_BRAND_PROFILES) as ChatBrandFamily[]).filter(
      (family) => family !== 'generic'
    )
    for (const family of branded) {
      const dark = new RegExp(`\\[data-chat-brand="${family}"\\]\\s*\\{([^}]*)\\}`)
      const light = new RegExp(
        `\\[data-theme="light"\\] \\[data-chat-brand="${family}"\\]\\s*\\{([^}]*)\\}`
      )
      expect(css.match(dark)?.[1]).toContain('--chat-brand:')
      expect(css.match(dark)?.[1]).toContain('--chat-brand-soft:')
      expect(css.match(light)?.[1]).toContain('--chat-brand:')
      expect(css.match(light)?.[1]).toContain('--chat-brand-soft:')
    }
    expect(css).not.toContain('!important')
  })
})

describe('chat tool metadata', () => {
  it('classifies tool names emitted by Claude, Codex, Gemini, Kimi, Agy, and OpenCode', () => {
    expect(classifyChatTool('Bash')).toBe('command')
    expect(classifyChatTool('shell')).toBe('command')
    expect(classifyChatTool('run_shell_command')).toBe('command')
    expect(classifyChatTool('run_command')).toBe('command')
    expect(classifyChatTool('Read')).toBe('read')
    expect(classifyChatTool('view_file')).toBe('read')
    expect(classifyChatTool('read_file')).toBe('read')
    expect(classifyChatTool('Grep')).toBe('search')
    expect(classifyChatTool('find_by_name')).toBe('search')
    expect(classifyChatTool('list_directory')).toBe('list')
    expect(classifyChatTool('MultiEdit')).toBe('edit')
    expect(classifyChatTool('apply_patch')).toBe('edit')
    expect(classifyChatTool('replace_file_content')).toBe('edit')
    expect(classifyChatTool('WebSearch')).toBe('web')
    expect(classifyChatTool('google_web_search')).toBe('web')
    expect(classifyChatTool('read_url_content')).toBe('web')
    expect(classifyChatTool('Task')).toBe('agent')
    expect(classifyChatTool('subagent')).toBe('agent')
    expect(classifyChatTool('TodoWrite')).toBe('todo')
    expect(classifyChatTool('update_plan')).toBe('todo')
    expect(classifyChatTool('mcp__github__create_issue')).toBe('mcp')
    expect(classifyChatTool('__proto__')).toBe('other')
    expect(classifyChatTool('')).toBe('other')
  })

  it('strips the echoed tool name from kernel summaries', () => {
    expect(chatToolTarget(tool('Read', 'done', 'Read src/app.ts'))).toBe('src/app.ts')
    expect(chatToolTarget(tool('shell', 'done', 'shell pnpm test'))).toBe('pnpm test')
    expect(chatToolTarget(tool('Read', 'done', 'Read'))).toBe('')
    expect(chatToolTarget(tool('Custom', 'done', 'opaque summary'))).toBe('opaque summary')
    expect(chatToolVerb('Write')).toBe('编辑')
  })

  it('uses a shared category glyph only when every call agrees', () => {
    expect(chatToolRunIcon([tool('Read'), tool('read_file')])).toBe('eye')
    expect(chatToolRunIcon([tool('Read'), tool('Bash')])).toBe('wrench')
    expect(chatToolRunIcon([])).toBe('wrench')
  })

  it('summarizes lone settled commands as the command and live calls in present tense', () => {
    const settled = summarizeToolRun([
      makeItem('t1', 1, { tool: tool('Bash', 'done', 'Bash pnpm test') }),
    ])
    expect(settled).toMatchObject({
      sentence: 'pnpm test',
      icon: 'terminal',
      running: false,
      failed: false,
    })

    const live = summarizeToolRun(
      [makeItem('t1', 1, { tool: tool('Bash', 'running', 'Bash pnpm test') })],
      { live: true }
    )
    expect(live).toMatchObject({ sentence: '正在运行 pnpm test', running: true })

    const orphaned = [makeItem('t1', 1, { tool: tool('Bash', 'running', 'Bash pnpm test') })]
    expect(summarizeToolRun(orphaned)).toMatchObject({ sentence: 'pnpm test', running: false })
    expect(summarizeToolRun(orphaned, { live: false })).toMatchObject({
      sentence: 'pnpm test',
      running: false,
    })

    const read = summarizeToolRun([
      makeItem('t1', 1, { tool: tool('Read', 'done', 'Read src/a.ts') }),
    ])
    expect(read.sentence).toBe('读取 src/a.ts')
  })

  it('joins multi-tool runs in first-use order and keeps clause shape when a call arrives', () => {
    const items = [
      makeItem('t1', 1, { tool: tool('Read', 'done', 'Read a.ts') }),
      makeItem('t2', 2, { tool: tool('Read', 'done', 'Read b.ts') }),
      makeItem('t3', 3, { tool: tool('Bash', 'done', 'Bash ls') }),
      makeItem('t4', 4, { tool: tool('Read', 'done', 'Read c.ts') }),
    ]
    expect(summarizeToolRun(items).sentence).toBe('读取 3 个文件 · 运行 1 条命令')
    expect(summarizeToolRun(items.slice(0, 2), { live: true }).sentence).toBe('正在读取 2 个文件')
    expect(summarizeToolRun(items, { live: true }).sentence).toBe(
      '正在读取 3 个文件 · 运行 1 条命令'
    )
  })

  it('surfaces failure reasons unless a trailing error row already shows them', () => {
    const items = [
      makeItem('t1', 1, { tool: tool('Grep', 'done', 'Grep foo') }),
      makeItem('t2', 2, {
        tool: tool('Bash', 'error', 'Bash pnpm test', 'Error: Command failed with exit code 1'),
      }),
    ]
    expect(summarizeToolRun(items)).toMatchObject({
      failed: true,
      errorTitle: 'Command failed with exit code 1',
    })
    expect(summarizeToolRun(items, { hasTrailingError: true }).errorTitle).toBeUndefined()
  })

  it('labels non-tool steps for thinking, outgoing, and mixed clusters', () => {
    expect(summarizeToolRun([makeItem('th1', 1, { kind: 'thinking', text: 'hmm' })]).sentence).toBe(
      '思考过程'
    )
    expect(
      summarizeToolRun([
        makeItem('o1', 1, {
          kind: 'tool_call',
          outgoing: {
            message_id: null,
            to: 'Lead',
            to_id: null,
            kind: 'report',
            body: 'done',
            delivery: 'delivered',
          },
        }),
      ]).sentence
    ).toBe('汇报至 Lead')
    expect(
      summarizeToolRun([
        makeItem('th1', 1, { kind: 'thinking', text: 'a' }),
        makeItem('th2', 2, { kind: 'thinking', text: 'b' }),
      ]).sentence
    ).toBe('2 个步骤')
  })
})

describe('chat turns projection', () => {
  const conversation = (): ChatTimelineItem[] => [
    makeItem('u1', 1, { kind: 'user', text: '修一下测试', created_at: T0 }),
    makeItem('th1', 2, { kind: 'thinking', text: '先看代码', created_at: T0 + 2_000 }),
    makeItem('t1', 3, { tool: tool('Read', 'done', 'Read a.ts'), created_at: T0 + 4_000 }),
    makeItem('t2', 4, { tool: tool('Bash', 'done', 'Bash pnpm test'), created_at: T0 + 20_000 }),
    makeItem('a1', 5, {
      kind: 'assistant',
      turn_role: 'process',
      text: '再改一处',
      created_at: T0 + 25_000,
    }),
    makeItem('t3', 6, { tool: tool('Edit', 'done', 'Edit a.ts'), created_at: T0 + 40_000 }),
    makeItem('a2', 7, {
      kind: 'assistant',
      turn_role: 'final',
      text: '已修复',
      created_at: T0 + 65_000,
    }),
  ]

  it('folds settled work into one summarized row while keeping the final answer visible', () => {
    const turns = buildChatTurns(conversation())
    expect(turns).toHaveLength(1)
    const turn = turns[0]
    expect(turn?.key).toBe('turn:u1')
    expect(turn?.prompt?.id).toBe('u1')
    expect(turn?.workedMs).toBe(65_000)
    expect(turn?.blocks.map((b) => b.kind)).toEqual(['work-fold', 'entry'])
    const fold = turn?.blocks[0]
    if (fold?.kind === 'work-fold') {
      expect(fold.summary.sentence).toBe('读取 1 个文件 · 运行 1 条命令 · 编辑 1 个文件')
    }
    const tail = turn?.blocks[1]
    expect(tail?.kind === 'entry' && tail.entry.kind === 'item' && tail.entry.item.id).toBe('a2')
  })

  it('keeps turn keys stable while items stream in and never folds the live turn', () => {
    const partial = conversation().slice(0, 4)
    const live = buildChatTurns(partial, { turnActive: true })
    const settled = buildChatTurns(conversation())
    expect(live[0]?.key).toBe(settled[0]?.key)
    expect(live[0]?.isLive).toBe(true)
    expect(live[0]?.workedMs).toBeNull()
    expect(live[0]?.blocks.every((b) => b.kind === 'entry')).toBe(true)
  })

  it('does not double-wrap a lone process group', () => {
    const turns = buildChatTurns([
      makeItem('u1', 1, { kind: 'user', text: 'ls' }),
      makeItem('t1', 2, { tool: tool('Bash', 'done', 'Bash ls') }),
      makeItem('a1', 3, { kind: 'assistant', text: '空目录' }),
    ])
    expect(turns[0]?.blocks.map((b) => b.kind)).toEqual(['entry', 'entry'])
  })

  it.each([
    ['settled tail', true, false, false],
    ['no commentary', false, false, false],
    ['live tail', true, true, false],
    ['followed by a final answer', true, false, true],
  ])('shows a single collapsed error reason for %s', (_, commentary, turnActive, final) => {
    const items = [makeItem('u1', 1, { kind: 'user', text: 'review' })]
    if (commentary) {
      items.push(makeItem('a1', 2, { kind: 'assistant', turn_role: 'process', text: 'checking' }))
    }
    items.push(
      makeItem('tool', 3, {
        tool: tool('Bash', 'error', 'checks', 'Error: fixture failed\nretained raw detail'),
      })
    )
    if (final)
      items.push(makeItem('a2', 4, { kind: 'assistant', turn_role: 'final', text: 'final' }))
    const [turn] = buildChatTurns(items, { turnActive })
    const summaries = turn!.blocks.flatMap((block) => {
      if (block.kind === 'work-fold') return block.summary
      if (block.entry.kind === 'process') {
        return summarizeToolRun(block.entry.items, {
          live: turnActive,
          hasTrailingError: block.entry.hasTrailingError,
        })
      }
      return []
    })
    const errors = turn!.blocks.flatMap((block) =>
      block.kind === 'entry' && block.entry.kind === 'item' && block.entry.item.error
        ? [block.entry.item.error]
        : []
    )
    expect(summaries.some(({ failed }) => failed)).toBe(true)
    const reasons = [
      ...summaries.map(({ errorTitle }) => errorTitle),
      ...errors.map(({ title }) => title),
    ]
    expect(reasons.filter((reason) => reason?.includes('fixture failed'))).toHaveLength(1)
    if (!turnActive && !final) expect(errors[0]?.detail).toContain('retained raw detail')
  })

  it('drops empty system tombstones without splitting turns', () => {
    const turns = buildChatTurns([
      makeItem('u1', 1, { kind: 'user', text: 'hi' }),
      makeItem('tomb', 2, { kind: 'system', text: '   ' }),
      makeItem('a1', 3, { kind: 'assistant', text: 'hello' }),
    ])
    expect(turns).toHaveLength(1)
    const ids = flattenTurnEntries(turns).flatMap((e) => (e.kind === 'item' ? [e.item.id] : []))
    expect(ids).not.toContain('tomb')
  })

  it('keeps error rows outside work folds', () => {
    const turns = buildChatTurns([
      makeItem('u1', 1, { kind: 'user', text: '看图' }),
      makeItem('t1', 2, { tool: tool('Read', 'done', 'Read a.png') }),
      makeItem('c1', 3, { kind: 'assistant', turn_role: 'process', text: '再看一张' }),
      makeItem('t2', 4, { tool: tool('Read', 'done', 'Read b.png') }),
      makeItem('err', 5, {
        kind: 'system',
        text: 'API 错误 400',
        error: { title: 'API 错误 400' },
      }),
      makeItem('t3', 6, { tool: tool('Read', 'done', 'Read c.png') }),
    ])
    const blocks = turns[0]?.blocks ?? []
    expect(blocks.map((b) => b.kind)).toEqual(['work-fold', 'entry', 'entry'])
    const middle = blocks[1]
    expect(middle?.kind === 'entry' && middle.entry.kind === 'item' && middle.entry.item.id).toBe(
      'err'
    )
  })

  it('splits preamble, user turns, node deliveries, and session segments', () => {
    const turns = buildChatTurns([
      makeItem('sys', 1, { kind: 'system', text: 'ready' }),
      makeItem('u1', 2, { kind: 'user', text: 'first' }),
      makeItem('a1', 3, { kind: 'assistant', text: 'ok' }),
      makeItem('d1', 4, {
        kind: 'system',
        deliveries: [{ from: 'Lead', from_id: 'n-lead', kind: 'send', body: '任务' }],
      }),
      makeItem('t1', 5, { tool: tool('Read', 'done', 'Read x') }),
      makeItem('u2', 6, { kind: 'user', text: 'after handoff', segment_id: 'seg-2' }),
    ])
    expect(turns.map((t) => [t.kind, t.key])).toEqual([
      ['preamble', 'preamble:sys'],
      ['turn', 'turn:u1'],
      ['turn', 'turn:d1'],
      ['turn', 'turn:u2'],
    ])
    expect(turns[3]?.segmentId).toBe('seg-2')
  })

  it('preserves Bug B silent turn indicator semantics over flattened turns', () => {
    const running = buildChatTurns(
      [
        makeItem('u1', 1, { kind: 'user', text: '跑测试' }),
        makeItem('t1', 2, { tool: tool('Bash', 'running', 'Bash pnpm test') }),
      ],
      { turnActive: true }
    )
    expect(shouldShowTurnIndicator(flattenTurnEntries(running), true)).toBe(false)
    const thinking = buildChatTurns([makeItem('u1', 1, { kind: 'user', text: '你好' })], {
      turnActive: true,
    })
    expect(shouldShowTurnIndicator(flattenTurnEntries(thinking), true)).toBe(true)
  })

  it('formats worked durations and rejects invalid spans', () => {
    expect(formatWorkedDuration(5_400)).toBe('5s')
    expect(formatWorkedDuration(65_000)).toBe('1m 05s')
    expect(formatWorkedDuration(3_720_000)).toBe('1h 02m')
    expect(computeWorkedMs(T0, T0 + 1_000)).toBe(1_000)
    expect(computeWorkedMs(T0, T0 - 1)).toBeNull()
    expect(computeWorkedMs(null, T0)).toBeNull()
    expect(computeWorkedMs(T0, T0 + 48 * 3_600_000)).toBeNull()
  })
})

describe('orphaned running tools in non-live turns', () => {
  const userPrompt = (id: string, seq: number, text: string, createdAt: number) =>
    makeItem(id, seq, { kind: 'user', text, created_at: createdAt })

  it('treats an interrupted running tool as settled once the turn is no longer active', () => {
    const agyRun = makeItem('t1', 2, {
      created_at: T0 + 1_000,
      tool: tool('run_command', 'running', 'run_command echo agy'),
    })
    const items = [
      userPrompt('u1', 1, 'run agy', T0),
      agyRun,
      makeItem('a1', 3, { kind: 'assistant', text: 'agy', created_at: T0 + 2_000 }),
    ]
    const turns = buildChatTurns(items, { turnActive: false })
    expect(turns).toHaveLength(1)
    const turn = turns[0]
    expect(turn?.isLive).toBe(false)
    expect(shouldShowTurnIndicator(flattenTurnEntries(turns), false)).toBe(false)

    expect(summarizeToolRun([agyRun])).toMatchObject({ sentence: 'echo agy', running: false })
    expect(summarizeToolRun([agyRun], { live: false })).toMatchObject({
      sentence: 'echo agy',
      running: false,
    })
    expect(summarizeChatProcess([agyRun], { live: false }).running).toBe(false)

    const folded = buildChatTurns(
      [
        userPrompt('u1', 1, 'inspect then run', T0),
        makeItem('t0', 2, { created_at: T0 + 500, tool: tool('Read', 'done', 'Read a.ts') }),
        makeItem('c0', 3, {
          kind: 'assistant',
          turn_role: 'process',
          text: 'running it',
          created_at: T0 + 800,
        }),
        agyRun,
      ],
      { turnActive: false }
    )
    const fold = folded[0]?.blocks.find((block) => block.kind === 'work-fold')
    expect(fold?.kind).toBe('work-fold')
    if (fold?.kind === 'work-fold') {
      expect(fold.summary.running).toBe(false)
      expect(fold.summary.sentence).not.toContain('正在')
    }
  })

  it('marks an earlier turn with an orphaned running tool as non-live when a newer prompt starts a live turn', () => {
    const items = [
      userPrompt('u1', 1, 'first', T0),
      makeItem('t1', 2, {
        created_at: T0 + 1_000,
        tool: tool('run_command', 'running', 'run_command echo agy'),
      }),
      makeItem('a1', 3, { kind: 'assistant', text: 'partial', created_at: T0 + 2_000 }),
      userPrompt('u2', 4, 'second', T0 + 5_000),
      makeItem('t2', 5, { created_at: T0 + 6_000, tool: tool('Read', 'done', 'Read b.ts') }),
    ]
    const turns = buildChatTurns(items, { turnActive: true })
    expect(turns.map((turn) => turn.isLive)).toEqual([false, true])
    const firstProcess = turns[0]?.blocks.find(
      (block) => block.kind === 'entry' && block.entry.kind === 'process'
    )
    expect(firstProcess?.kind).toBe('entry')
    if (firstProcess?.kind === 'entry' && firstProcess.entry.kind === 'process') {
      expect(summarizeToolRun(firstProcess.entry.items, { live: turns[0]?.isLive })).toMatchObject({
        sentence: 'echo agy',
        running: false,
      })
    }
  })

  it('keeps the spinner and present tense for a running tool in the live tail turn', () => {
    const runningTool = makeItem('t1', 2, {
      created_at: T0 + 1_000,
      tool: tool('run_command', 'running', 'run_command echo agy'),
    })
    const items = [userPrompt('u1', 1, 'run agy', T0), runningTool]
    const turns = buildChatTurns(items, { turnActive: true })
    expect(turns[0]?.isLive).toBe(true)
    expect(summarizeToolRun([runningTool], { live: true })).toMatchObject({
      sentence: '正在运行 echo agy',
      running: true,
    })
    expect(summarizeChatProcess([runningTool]).running).toBe(true)
    expect(shouldShowTurnIndicator(flattenTurnEntries(turns), true)).toBe(false)
  })

  it('preserves failed state and errorTitle for errored tools in both live and settled turns', () => {
    const errored = makeItem('t1', 1, {
      tool: tool('Bash', 'error', 'Bash pnpm test', 'Error: Command failed with exit code 1'),
    })
    for (const options of [{}, { live: false }, { live: true }]) {
      expect(summarizeToolRun([errored], options)).toMatchObject({
        running: false,
        failed: true,
        errorTitle: 'Command failed with exit code 1',
      })
      expect(summarizeChatProcess([errored], options)).toMatchObject({
        running: false,
        failed: true,
        errorTitle: 'Command failed with exit code 1',
      })
    }
    const runningThenError = [
      makeItem('t1', 1, { tool: tool('Bash', 'running', 'Bash sleep 10') }),
      errored,
    ]
    expect(summarizeToolRun(runningThenError, { live: true })).toMatchObject({
      running: true,
      failed: true,
      errorTitle: 'Command failed with exit code 1',
    })
    expect(summarizeToolRun(runningThenError, { live: false })).toMatchObject({
      running: false,
      failed: true,
      errorTitle: 'Command failed with exit code 1',
    })
  })
})

describe('cancelled queued message pruning', () => {
  const cancelRow = (id: string, seq: number, excerpt: string, segment_id = 'seg-1') =>
    makeItem(`seg:${id}`, seq, {
      kind: 'system',
      segment_id,
      text: excerpt ? `已取消排队消息：${excerpt}` : '已取消排队消息',
    })
  const queuedId = (seq: number) => `seg-1:queue:${seq}`

  it('drops the stale queued bubble and keeps the cancellation notice', () => {
    const items = [
      makeItem('seg-1:u0', 1, { kind: 'user', text: '先跑测试' }),
      makeItem('seg-1:a0', 2, { kind: 'assistant', text: '运行中' }),
      makeItem(queuedId(3), 3, { kind: 'user', text: '顺便   更新\nREADME' }),
      cancelRow('queue-op:9', 4, '顺便 更新 README'),
    ]
    const pruned = pruneCancelledQueueItems(items)
    expect(pruned.map((i) => i.id)).toEqual(['seg-1:u0', 'seg-1:a0', 'seg:queue-op:9'])
    const turnIds = buildChatTurns(items).map((t) => t.prompt?.id)
    expect(turnIds).not.toContain(queuedId(3))
  })

  it('matches truncated excerpts by prefix without matching short lookalikes', () => {
    const longText = `请检查 ${'模块-'.repeat(60)} 的边界条件`
    const excerpt = longText.replace(/\s+/g, ' ').slice(0, 120)
    const items = [
      makeItem(queuedId(1), 1, { kind: 'user', text: longText }),
      cancelRow('queue-op:1', 2, excerpt),
      makeItem('seg-1:u-short', 3, { kind: 'user', text: '好的' }),
      cancelRow('queue-op:2', 4, '好的，请再补充测试'),
    ]
    expect(pruneCancelledQueueItems(items).map((i) => i.id)).toEqual([
      'seg:queue-op:1',
      'seg-1:u-short',
      'seg:queue-op:2',
    ])
  })

  it('removes only the latest matching bubble and never touches later resends or other segments', () => {
    const items = [
      makeItem('seg-1:u-old', 1, { kind: 'user', text: '继续' }),
      makeItem('seg-1:a1', 2, { kind: 'assistant', text: '好的' }),
      makeItem(queuedId(3), 3, { kind: 'user', text: '继续' }),
      makeItem('seg-2:queue:9', 4, { kind: 'user', text: '继续', segment_id: 'seg-2' }),
      cancelRow('queue-op:3', 5, '继续'),
      makeItem('seg-1:u-resend', 6, { kind: 'user', text: '继续' }),
    ]
    expect(pruneCancelledQueueItems(items).map((i) => i.id)).toEqual([
      'seg-1:u-old',
      'seg-1:a1',
      'seg-2:queue:9',
      'seg:queue-op:3',
      'seg-1:u-resend',
    ])
  })

  it('returns the input array unchanged when nothing is cancelled', () => {
    const items = [makeItem('seg-1:u1', 1, { kind: 'user', text: 'hi' })]
    expect(pruneCancelledQueueItems(items)).toBe(items)
    const emptyExcerpt = [...items, cancelRow('queue-op:x', 2, '')]
    expect(pruneCancelledQueueItems(emptyExcerpt)).toBe(emptyExcerpt)
  })
})

describe('active-turn status slot contract', () => {
  it('reserves a fixed tail slot whenever a turn is active so indicator toggles never shift height', () => {
    const source = readFileSync(
      new URL('../../src/renderer/src/components/chat/ChatTimeline.tsx', import.meta.url),
      'utf8'
    )
    expect(CHAT_STATUS_SLOT_CLASS).toContain('min-h-6')
    expect(source).toMatch(
      /\{turnActive && \(\s*<div className=\{CHAT_STATUS_SLOT_CLASS\} data-chat-status-slot="tail">\s*\{showTurnIndicator && <ChatThinkingIndicator \/>\}/
    )
  })
})

describe('chat disclosure store', () => {
  afterEach(() => {
    clearChatDisclosures()
  })

  it('returns the same map when unchanged and closes group siblings on open', () => {
    const a = new Map<string, boolean>([
      ['run:1', true],
      ['run:2', false],
      ['other:1', true],
    ])
    expect(nextDisclosureMap(a, 'run:1', true, 'run:')).toBe(a)
    const b = nextDisclosureMap(a, 'run:2', true, 'run:')
    expect(b.get('run:1')).toBe(false)
    expect(b.get('run:2')).toBe(true)
    expect(b.get('other:1')).toBe(true)
  })

  it('evicts the oldest entries beyond the cap while keeping the newest key', () => {
    let map: ReadonlyMap<string, boolean> = new Map()
    for (let i = 0; i < MAX_CHAT_DISCLOSURES + 5; i += 1) {
      map = nextDisclosureMap(map, `k${i}`, true)
    }
    expect(map.size).toBe(MAX_CHAT_DISCLOSURES)
    expect(map.has('k0')).toBe(false)
    expect(map.get(`k${MAX_CHAT_DISCLOSURES + 4}`)).toBe(true)
  })

  it('isolates fold state per node and notifies subscribers only on change', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeChatDisclosures(listener)
    writeChatDisclosure('n-a', 'process:t1', true)
    writeChatDisclosure('n-a', 'process:t1', true)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(readChatDisclosure('n-a', 'process:t1')).toBe(true)
    expect(readChatDisclosure('n-b', 'process:t1')).toBeUndefined()
    expect(getChatDisclosures('n-b').size).toBe(0)
    clearChatDisclosures('n-a')
    expect(readChatDisclosure('n-a', 'process:t1')).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })
})
