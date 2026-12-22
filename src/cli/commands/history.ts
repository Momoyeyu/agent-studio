import { formatShortSessionId } from '../../shared/presets.ts'
import type {
  HandoffLinkOutcome,
  SessionHistoryEntry,
  SessionHistoryPage,
  SessionSources,
} from '../../shared/session-history.ts'
import type { CommandHandler } from '../args.ts'
import { rpc } from '../client.ts'

const HISTORY_USAGE = 'Usage: studio history [--before <seq>] [--limit <n>] | studio history <seq>'
const LABEL_CHARS = 80

// A link left at `switching` after the successor settled means the switch was never confirmed.
const OUTCOME_LABELS: Record<HandoffLinkOutcome, string> = {
  switching: 'unconfirmed',
  switched: 'switched',
  failed: 'failed',
}

/** The page agents see: return eligibility is desktop-only and never leaves this command. */
type HistoryPage = Pick<SessionHistoryPage, 'node_id' | 'entries' | 'next_before_seq'>

const parseSeq = (value: string | boolean | undefined, name: string): number | undefined => {
  if (value === undefined) return undefined
  const text = typeof value === 'string' ? value.trim().replace(/^#/, '') : ''
  const seq = /^\d+$/.test(text) ? Number(text) : Number.NaN
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new Error(`${name} must be a positive integer. ${HISTORY_USAGE}`)
  }
  return seq
}

const isoMinute = (ms: number): string => {
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? 'unknown' : `${date.toISOString().slice(0, 16)}Z`
}

const formatSpan = (startedAt: number, endedAt: number | null): string => {
  const start = isoMinute(startedAt)
  const end = endedAt === null ? 'open' : isoMinute(endedAt)
  const sameDay = end.length > 11 && end.slice(0, 11) === start.slice(0, 11)
  return `${start}–${sameDay ? end.slice(11) : end}`
}

// Segment notes are CLI labels; flatten and clip them so one entry always stays one line.
const clipLabel = (text: string): string => {
  const chars = Array.from(text.replace(/[\p{Cc}\s]+/gu, ' ').trim())
  if (chars.length <= LABEL_CHARS) return chars.join('')
  return `${chars.slice(0, LABEL_CHARS - 1).join('')}…`
}

const handoffFacts = ({ kind, handoff, returned_from }: SessionHistoryEntry): string[] => {
  if (handoff) {
    return [
      ...(handoff.previous_seq === null ? [] : [`from=#${handoff.previous_seq}`]),
      `outcome=${OUTCOME_LABELS[handoff.outcome]}`,
      ...(handoff.return_status ? [`return=${handoff.return_status}`] : []),
    ]
  }
  if (kind === 'handoff') return ['legacy']
  return returned_from && returned_from.seq !== null ? [`from=#${returned_from.seq}`] : []
}

const formatHistoryEntry = (entry: SessionHistoryEntry): string => {
  const session = entry.session_id ? formatShortSessionId(entry.session_id) : 'none'
  const line = [
    `#${entry.seq}`,
    entry.kind,
    entry.preset_id,
    `session=${session}`,
    formatSpan(entry.started_at, entry.ended_at),
    ...handoffFacts(entry),
  ].join(' ')
  const label = entry.note ? clipLabel(entry.note) : ''
  return label ? `${line} · ${label}` : line
}

const printHistoryPage = (page: HistoryPage, before?: number, limit?: number) => {
  if (page.entries.length === 0) {
    console.log(before ? `No session history before #${before}.` : 'No session history.')
    return
  }
  for (const entry of page.entries) console.log(formatHistoryEntry(entry))
  const older =
    page.next_before_seq === null
      ? 'No older entries'
      : `Older: studio history --before ${page.next_before_seq}${limit ? ` --limit ${limit}` : ''}`
  console.log(`${older} · Sources: studio history <seq>`)
}

const sourceLines = (sources: SessionSources): string[] => {
  const paths: Array<[string, string | null]> = [
    ['handoff_file', sources.handoff_file],
    ['note_file', sources.note_file],
    ['terminal_file', sources.terminal_file],
    ...sources.transcripts.map((path): [string, string] => ['transcript', path]),
    ...(sources.previous?.transcripts ?? []).map((path): [string, string] => [
      'previous_transcript',
      path,
    ]),
  ]
  return paths.flatMap(([key, path]) => (path ? [`${key}=${path}`] : []))
}

const printSources = (entry: SessionHistoryEntry, sources: SessionSources) => {
  console.log(formatHistoryEntry(entry))
  const lines = sourceLines(sources)
  for (const line of lines) console.log(line)
  console.log(lines.length ? 'Read only targeted excerpts.' : 'No validated sources.')
}

const history: CommandHandler = async ({ positional, flags, out }) => {
  if (positional.length > 1) throw new Error(HISTORY_USAGE)
  const seq = parseSeq(positional[0], '<seq>')
  const before = parseSeq(flags.before, '--before')
  const limit = parseSeq(flags.limit, '--limit')
  if (seq === undefined) {
    const page = await rpc<SessionHistoryPage>('node.sessionHistory', { before_seq: before, limit })
    const data: HistoryPage = {
      node_id: page.node_id,
      entries: page.entries,
      next_before_seq: page.next_before_seq,
    }
    out(data, () => printHistoryPage(data, before, limit))
    return
  }
  if (before !== undefined || limit !== undefined) throw new Error(HISTORY_USAGE)
  // Keyset lookup of exactly one entry: the newest segment below seq + 1.
  const page = await rpc<SessionHistoryPage>('node.sessionHistory', {
    before_seq: seq + 1,
    limit: 1,
  })
  const entry = page.entries[0]
  if (entry?.seq !== seq) throw new Error(`No session history entry #${seq}`)
  const sources = await rpc<SessionSources>('node.sessionSources', { segment_id: entry.segment_id })
  out({ entry, sources }, () => printSources(entry, sources))
}

export const historyCommands: Record<string, CommandHandler> = { history }
