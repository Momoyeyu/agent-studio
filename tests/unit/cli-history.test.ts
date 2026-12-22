import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../src/cli/args.ts'
import { COMMANDS } from '../../src/cli/commands/index.ts'
import type {
  SessionHandoffLink,
  SessionHistoryEntry,
  SessionHistoryPage,
  SessionSources,
} from '../../src/shared/session-history.ts'

const rpcMock = vi.hoisted(() => vi.fn())
vi.mock('../../src/cli/client.ts', () => ({ rpc: rpcMock }))

const runCli = async (argv: string[]) => {
  const args = parseArgs(argv)
  const handler = COMMANDS[args.command]
  if (!handler) throw new Error(`Unknown command "${args.command}"`)
  const json = args.flags.json === true
  await handler({
    ...args,
    out: (data, human) => {
      if (json) console.log(JSON.stringify(data, null, 2))
      else human()
    },
  })
}

const loggedLines = () => vi.mocked(console.log).mock.calls.map((call) => String(call[0]))

const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour, minute)

const makeEntry = (overrides: Partial<SessionHistoryEntry> = {}): SessionHistoryEntry => ({
  segment_id: 'seg-1',
  seq: 1,
  kind: 'launch',
  preset_id: 'claude',
  base_preset_id: null,
  session_id: null,
  cwd: '/workspace',
  from_preset_id: null,
  note: null,
  started_at: at(22, 9),
  ended_at: at(22, 10),
  handoff: null,
  returned_from: null,
  ...overrides,
})

const makeLink = (overrides: Partial<SessionHandoffLink> = {}): SessionHandoffLink => ({
  previous_segment_id: 'seg-1',
  previous_seq: 1,
  previous_session_id: 'sess-prev',
  outcome: 'switched',
  return_status: null,
  returned_segment_id: null,
  has_brief: true,
  source: { preset_id: 'codex', model: 'gpt-5', mode: 'default', cwd: '/w', custom_command: false },
  ...overrides,
})

const makePage = (overrides: Partial<SessionHistoryPage> = {}): SessionHistoryPage => ({
  node_id: 'n-self',
  entries: [],
  next_before_seq: null,
  ...overrides,
})

beforeEach(() => {
  rpcMock.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('studio history', () => {
  it('prints one compact line per entry and a next-page hint that keeps --limit', async () => {
    rpcMock.mockResolvedValueOnce(
      makePage({
        entries: [
          makeEntry({
            segment_id: 'seg-6',
            seq: 6,
            kind: 'return',
            session_id: 'ret12345-0000',
            started_at: at(22, 12),
            ended_at: null,
            from_preset_id: 'claude',
            returned_from: { segment_id: 'seg-5', seq: 5 },
          }),
          makeEntry({
            segment_id: 'seg-5',
            seq: 5,
            kind: 'handoff',
            session_id: 'session_abcdef1234',
            note: 'Codex (gpt-5) → Claude Code (opus)',
            started_at: at(22, 11),
            ended_at: at(22, 12),
            handoff: makeLink({ previous_seq: 4, return_status: 'returned' }),
          }),
          makeEntry({
            segment_id: 'seg-4',
            seq: 4,
            kind: 'resume',
            preset_id: 'codex',
            session_id: 'c0ffee00-1111-2222',
            started_at: at(22, 10, 30),
            ended_at: at(22, 11),
          }),
          makeEntry({
            segment_id: 'seg-3',
            seq: 3,
            kind: 'handoff',
            preset_id: 'codex',
            note: 'Claude Code → Codex',
            started_at: at(21, 23, 50),
            ended_at: at(22, 10, 30),
          }),
          makeEntry({
            segment_id: 'seg-2',
            seq: 2,
            kind: 'handoff',
            started_at: at(21, 23),
            ended_at: at(21, 23, 50),
            handoff: makeLink({ outcome: 'switching', return_status: 'failed' }),
          }),
        ],
        next_before_seq: 2,
      })
    )

    await runCli(['history', '--limit', '5'])

    expect(rpcMock).toHaveBeenCalledWith('node.sessionHistory', { limit: 5 })
    expect(loggedLines()).toEqual([
      '#6 return claude session=ret12345 2026-12-22T12:00Z–open from=#5',
      '#5 handoff claude session=abcdef12 2026-12-22T11:00Z–12:00Z from=#4 outcome=switched return=returned · Codex (gpt-5) → Claude Code (opus)',
      '#4 resume codex session=c0ffee00 2026-12-22T10:30Z–11:00Z',
      '#3 handoff codex session=none 2026-12-21T23:50Z–2026-12-22T10:30Z legacy · Claude Code → Codex',
      '#2 handoff claude session=none 2026-12-21T23:00Z–23:50Z from=#1 outcome=unconfirmed return=failed',
      'Older: studio history --before 2 --limit 5 · Sources: studio history <seq>',
    ])
  })

  it('forwards --before, marks the end of history and reports empty pages', async () => {
    rpcMock.mockResolvedValueOnce(makePage({ entries: [makeEntry()] }))
    await runCli(['history', '--before', '2'])
    expect(rpcMock).toHaveBeenLastCalledWith('node.sessionHistory', { before_seq: 2 })
    expect(loggedLines()).toEqual([
      '#1 launch claude session=none 2026-12-22T09:00Z–10:00Z',
      'No older entries · Sources: studio history <seq>',
    ])

    vi.mocked(console.log).mockClear()
    rpcMock.mockResolvedValueOnce(makePage())
    await runCli(['history', '--before=1'])
    expect(loggedLines()).toEqual(['No session history before #1.'])

    vi.mocked(console.log).mockClear()
    rpcMock.mockResolvedValueOnce(makePage())
    await runCli(['history'])
    expect(loggedLines()).toEqual(['No session history.'])
  })

  it('keeps the JSON page shape and never passes desktop-only return eligibility through', async () => {
    const entries = [makeEntry({ kind: 'handoff', handoff: makeLink() })]
    rpcMock.mockResolvedValueOnce({
      ...makePage({ entries, next_before_seq: 1 }),
      return_eligibility: { segment_id: 'seg-1', available: true, reason: null, target: null },
    })

    await runCli(['history', '--json'])

    const printed = loggedLines().join('\n')
    expect(JSON.parse(printed)).toEqual({ node_id: 'n-self', entries, next_before_seq: 1 })
    expect(printed).not.toContain('eligibility')
  })

  it('flattens and clips labels on code point boundaries so every entry stays on one line', async () => {
    const flat = makeEntry({
      kind: 'handoff',
      note: 'Custom\twrapper\n(cmd --flag)\u0007 →  Claude',
    })
    const long = makeEntry({ kind: 'handoff', note: `Wrapper ${'🚀'.repeat(100)}` })
    rpcMock.mockResolvedValueOnce(makePage({ entries: [flat, long] }))

    await runCli(['history'])

    const [flatLine = '', longLine = ''] = loggedLines()
    expect(flatLine).toMatch(/ legacy · Custom wrapper \(cmd --flag\) → Claude$/)
    const label = longLine.split(' · ')[1] ?? ''
    expect(label).toBe(`Wrapper ${'🚀'.repeat(71)}…`)
    expect(Array.from(label)).toHaveLength(80)
  })

  it.each([
    [['history', '--before', 'abc']],
    [['history', '--before']],
    [['history', '--limit', '0']],
    [['history', '--limit', '-3']],
    [['history', '1.5']],
    [['history', '@peer']],
    [['history', '1', '2']],
    [['history', '3', '--limit', '2']],
    [['history', '3', '--before', '9']],
  ])('rejects %j before calling the kernel', async (argv) => {
    await expect(runCli(argv)).rejects.toThrow(/Usage: studio history/)
    expect(rpcMock).not.toHaveBeenCalled()
  })
})

describe('studio history <seq>', () => {
  const entry = makeEntry({
    segment_id: 'seg-12',
    seq: 12,
    kind: 'handoff',
    session_id: 'sess-12345678',
    started_at: at(22, 14, 35),
    ended_at: null,
    handoff: makeLink({ previous_seq: 11 }),
  })
  const sources: SessionSources = {
    segment_id: 'seg-12',
    handoff_file: '/storage/handoffs/20261222T143521Z-n-self-abc/handoff.md',
    note_file: null,
    terminal_file: '/storage/handoffs/20261222T143521Z-n-self-abc/predecessor-terminal.txt',
    transcripts: ['/native/current.jsonl'],
    previous: { segment_id: 'seg-11', transcripts: ['/native/b.jsonl', '/native/b-2.jsonl'] },
  }

  it('resolves one entry by keyset and prints its validated paths as data', async () => {
    rpcMock.mockResolvedValueOnce(makePage({ entries: [entry] })).mockResolvedValueOnce(sources)

    await runCli(['history', '12'])

    expect(rpcMock.mock.calls).toEqual([
      ['node.sessionHistory', { before_seq: 13, limit: 1 }],
      ['node.sessionSources', { segment_id: 'seg-12' }],
    ])
    expect(loggedLines()).toEqual([
      '#12 handoff claude session=sess-123 2026-12-22T14:35Z–open from=#11 outcome=switched',
      'handoff_file=/storage/handoffs/20261222T143521Z-n-self-abc/handoff.md',
      'terminal_file=/storage/handoffs/20261222T143521Z-n-self-abc/predecessor-terminal.txt',
      'transcript=/native/current.jsonl',
      'previous_transcript=/native/b.jsonl',
      'previous_transcript=/native/b-2.jsonl',
      'Read only targeted excerpts.',
    ])
  })

  it('accepts a quoted #seq and prints entry plus sources as JSON', async () => {
    rpcMock.mockResolvedValueOnce(makePage({ entries: [entry] })).mockResolvedValueOnce(sources)

    await runCli(['history', '#12', '--json'])

    expect(rpcMock.mock.calls[0]).toEqual(['node.sessionHistory', { before_seq: 13, limit: 1 }])
    expect(JSON.parse(loggedLines().join('\n'))).toEqual({ entry, sources })
  })

  it('refuses a neighbouring entry and says when no paths were validated', async () => {
    rpcMock.mockResolvedValueOnce(makePage({ entries: [makeEntry({ seq: 10 })] }))
    await expect(runCli(['history', '12'])).rejects.toThrow('No session history entry #12')
    rpcMock.mockResolvedValueOnce(makePage())
    await expect(runCli(['history', '12'])).rejects.toThrow('No session history entry #12')
    expect(rpcMock.mock.calls.map(([method]) => method)).not.toContain('node.sessionSources')

    rpcMock.mockResolvedValueOnce(makePage({ entries: [makeEntry()] })).mockResolvedValueOnce({
      segment_id: 'seg-1',
      handoff_file: null,
      note_file: null,
      terminal_file: null,
      transcripts: [],
      previous: null,
    } satisfies SessionSources)
    await runCli(['history', '1'])
    expect(loggedLines()).toEqual([
      '#1 launch claude session=none 2026-12-22T09:00Z–10:00Z',
      'No validated sources.',
    ])
  })

  it('stays a paths-only client: no file reads and no return action', () => {
    const source = readFileSync(
      resolve(import.meta.dirname, '../../src/cli/commands/history.ts'),
      'utf8'
    )
    expect(source).not.toMatch(/from 'node:(?:fs|fs\/promises)'/)
    expect(source).not.toMatch(/returnHandoff|return_eligibility/)
    expect(Object.keys(COMMANDS).filter((name) => /return/i.test(name))).toEqual([])
  })
})
