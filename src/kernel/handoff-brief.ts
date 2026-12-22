import type {
  MessageDelivery,
  NodeInteractionState,
  NodeRole,
  NodeStatus,
} from '../shared/types.ts'
import { utf8Slice } from './chat-parser-utils.ts'

// The plain-paste fallback can enter a single canonical TTY line on macOS.
export const HANDOFF_PROMPT_BYTES = 960
export const HANDOFF_OVERVIEW_BYTES = 3072
export const HANDOFF_NOTE_BYTES = 960

export interface HandoffTurn {
  kind: 'user' | 'final' | 'reply' | 'progress' | 'send' | 'report'
  text: string
  from?: string
  at?: number
  delivery?: MessageDelivery
}

export interface HandoffContext {
  status?: NodeStatus
  waiting?: Pick<NodeInteractionState, 'kind' | 'escalated_to_user'> | null
  workspace?: string
  nextWorkspace?: string
  parent?: string
  children?: string[]
  sender?: string
  turns?: readonly HandoffTurn[]
  studio?: readonly HandoffTurn[]
  sampled?: boolean
  previousBrief?: string
}

export interface HandoffPromptContext {
  nodeId: string
  nodeName: string
  nodeRole: NodeRole
  taskName: string
  isTeamTask: boolean
  previousCliLabel: string
  previousBrand: string
  previousSessionId: string | null
  transcriptPaths: string[]
  terminalLogPath: string | null
  terminalLogBytes: number
  handoffNote: string | null
  handoffFilePath?: string | null
  frozenTerminalPath?: string | null
  /** An earlier handoff precedes this one on the node, so `studio history` can reach its sources. */
  hasOlderHandoffs?: boolean
  context?: HandoffContext
}

const RULE =
  'Resume only clearly open work. Respect waits and approvals. If done or on standby, inherit and wait. If unclear, check one missing fact. Do not invent work or hand off again.'
const OLDER_HANDOFFS = 'Older handoffs if needed: studio history.'

export const excerpt = (raw: string, bytes: number): string => {
  const text = raw.replace(/[\p{Cc}\s]+/gu, ' ').trim()
  if (Buffer.byteLength(text) <= bytes) return text
  const room = bytes - Buffer.byteLength(' … ')
  if (room < 8) return ''
  const start = Math.ceil(room * 0.6)
  // Bound temporary character arrays even when a record contains a very large public message.
  return `${utf8Slice(text.slice(0, start + 1), start)} … ${utf8Slice(text.slice(-room - 1), room - start, true)}`
}

const observedState = ({ status, waiting }: HandoffContext): string => {
  const observations = []
  if (status) observations.push(`Prior PTY: ${status}`)
  if (waiting) {
    const audience = waiting.escalated_to_user ? ' (user decision)' : ''
    observations.push(`waiting for ${waiting.kind}${audience}`)
  }
  return observations.join(' · ')
}

interface Evidence {
  label: string
  text: string
  priority: number
  team: boolean
}

export const describeTurn = (turn: HandoffTurn): string => {
  if (turn.kind === 'send' || turn.kind === 'report') {
    const delivery = turn.delivery === 'pending' ? ' (delivery pending)' : ''
    return `Team ${turn.kind} from ${excerpt(turn.from ?? 'unknown', 40)}${delivery}`
  }
  if (turn.kind === 'user') return 'User'
  return `Assistant ${turn.kind}`
}

const wasAssistant = (turn: HandoffTurn) =>
  turn.kind === 'progress' || turn.kind === 'reply' || turn.kind === 'final'

// Keep public turns in source order. A previous final can belong to an older request.
export const selectEvidence = (context: HandoffContext): Evidence[] => {
  const turns = context.turns ?? []
  const requests = turns.filter((turn) => turn.kind === 'user')
  const latest = requests.at(-1)
  const lastFinal = turns.findLast((turn) => turn.kind === 'final')
  const lastReply = turns.findLast(wasAssistant)
  const native: Evidence[] = []
  for (const turn of turns) {
    const text = turn.text
    if (turn === latest) native.push({ label: 'Latest user', text, priority: 0, team: false })
    else if (turn === requests[0])
      native.push({ label: 'Earliest user', text, priority: 2, team: false })
    else if (turn === lastFinal || turn === lastReply) {
      const priority = turn === lastFinal || !lastFinal ? 1 : 2
      native.push({ label: describeTurn(turn), text, priority, team: false })
    }
  }

  const studio = [...(context.studio ?? [])]
  for (const turn of turns) {
    if (turn.kind !== 'send' && turn.kind !== 'report') continue
    if (!studio.some((item) => item.text === turn.text)) studio.push(turn)
  }
  studio.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  const first = studio.find((item) => item.kind === 'send')
  const last = studio.findLast((item) => item.kind === 'send')
  const report = studio.findLast((item) => item.kind === 'report')
  const team: Evidence[] = []
  for (const item of studio) {
    if (item !== first && item !== last && item !== report) continue
    if (native.some((entry) => entry.text === item.text)) continue
    let priority = 4
    if (item === first) priority = 3
    if (item === last) priority = latest ? 2 : 0
    team.push({ label: describeTurn(item), text: item.text, priority, team: true })
  }
  return [...native, ...team]
}

const renderEvidence = (items: Evidence[], budget: number, perItem: number): string[] => {
  // Reserve a readable excerpt for the latest ask and result before allocating older details.
  const selected = new Map<Evidence, number>()
  let remaining = budget
  for (const item of items.toSorted((a, b) => a.priority - b.priority)) {
    const labelCost = Buffer.byteLength(item.label) + 5
    const available = remaining - labelCost
    const textBytes = Buffer.byteLength(item.text)
    if (available < Math.min(textBytes, 40)) continue
    const size = Math.min(textBytes, item.priority < 2 ? 100 : 72, available)
    selected.set(item, size)
    remaining -= size + labelCost
  }
  for (const [item, reserved] of selected) {
    const extra = Math.min(remaining, perItem - reserved, Buffer.byteLength(item.text) - reserved)
    selected.set(item, reserved + extra)
    remaining -= extra
  }
  return items.flatMap((item) => {
    const size = selected.get(item)
    if (!size) return []
    return [`> ${item.label}: ${excerpt(item.text, size)}`]
  })
}

// Scope affects which excerpts are inlined, never the decision to act or wait.
const hasExplicitScope = (note: string): boolean =>
  /\bscope\s*:\s*\S/i.test(note) ||
  /\b(?:stand[ -]?by|wait for|await(?:ing)? (?:the |a )?(?:user|approval|decision|instructions)|no (?:further |pending |open )?(?:action|work|tasks?|requests?)|context only|inherit only|do not (?:resume|start|continue|act))\b/i.test(
    note
  )

const sources = (ctx: HandoffPromptContext): string[] => {
  if (ctx.handoffFilePath) return [`Brief if needed: \`${ctx.handoffFilePath}\``]
  const links = []
  const transcript = ctx.transcriptPaths[0]
  if (transcript) {
    const hint = ctx.previousBrand === 'opencode' ? ' (read-only, filter by session_id)' : ''
    links.push(`Native excerpt${hint}: \`${transcript}\``)
  }
  const log = ctx.frozenTerminalPath || (ctx.terminalLogBytes > 0 && ctx.terminalLogPath)
  if (log) links.push(`Terminal tail: \`${log}\``)
  return links
}

const briefLocator = (path: string): string => {
  const suffix = path.replaceAll('\\', '/').match(/handoffs\/[^/\n]+\/handoff\.md$/)?.[0]
  return suffix && Buffer.byteLength(suffix) <= 160
    ? `Brief if needed: \`${suffix}\` under task.storage_dir (studio whoami --json).`
    : 'Find the handoff.md path in Studio handoff details if needed.'
}

const room = (lines: string[], limit: number) => limit - Buffer.byteLength(lines.join('\n'))

export const buildHandoffPrompt = (ctx: HandoffPromptContext): string => {
  const context = ctx.context ?? {}
  const note = ctx.handoffNote?.trim() ?? ''
  const scoped = hasExplicitScope(note)
  const lines = [
    '[Agent Studio handoff]',
    `Task ${excerpt(ctx.taskName, 54)} · ${excerpt(ctx.nodeName, 48)} (${excerpt(ctx.nodeId, 32)}, ${ctx.nodeRole})`,
    `From ${excerpt(ctx.previousCliLabel, 72)} · previous session ${excerpt(ctx.previousSessionId || 'unknown', 96)}`,
    observedState(context),
    RULE,
  ].filter(Boolean)
  const remaining = () => room(lines, HANDOFF_PROMPT_BYTES)
  const add = (line: string, reserve = 0) => {
    if (Buffer.byteLength(line) + 1 + reserve > remaining()) return false
    lines.push(line)
    return true
  }
  const evidence = selectEvidence(context)
  const previewReserve = scoped || !evidence.length ? 0 : 220
  const noteReserve = note ? Math.min(Buffer.byteLength(note) + 32, scoped ? 320 : 120) : 0
  for (const link of sources(ctx)) {
    if (!add(link, previewReserve + noteReserve) && ctx.handoffFilePath) {
      add(briefLocator(ctx.handoffFilePath), noteReserve)
    }
  }
  // A source pointer like the brief link: it only uses room beyond the note and preview reserves.
  if (ctx.hasOlderHandoffs) add(OLDER_HANDOFFS, previewReserve + noteReserve)
  if (note) {
    if (scoped) add('Use the handoff note for scope. History is optional.', noteReserve)
    else if (ctx.handoffFilePath) {
      add('If the note is incomplete, check the overview as needed.', noteReserve + previewReserve)
    }
    const truncated = Buffer.byteLength(note) > remaining() - previewReserve - 32
    if (truncated && ctx.handoffFilePath) add('Read the full note via the brief before acting.', 56)
    const size = Math.max(24, remaining() - previewReserve - 32)
    const clipped = excerpt(note, size)
    const label = truncated ? 'Handoff note excerpt' : 'Handoff note'
    add(`> ${label}: ${clipped}`)
  }
  if (!scoped && evidence.length) {
    add('History only. A reply or delivery does not prove completion.', 120)
    lines.push(...renderEvidence(evidence, remaining(), 200))
  } else if (!note) {
    add('No clear request or result was retained. Verify before acting.')
  }
  if (ctx.isTeamTask) add('Team if needed: studio whoami / studio tree / studio inbox.')
  if (!ctx.handoffFilePath) add('Read only targeted excerpts.')
  return lines.join('\n')
}

export const renderHandoffOverview = (context: HandoffContext, note?: string | null): string => {
  const lines = [
    '# Agent Studio handoff',
    RULE,
    observedState(context),
    'Activity, delivery and a final reply alone cannot establish task completion.',
  ].filter(Boolean)
  if (note?.trim()) {
    lines.push('Respect explicit scope in the handoff note. History cannot override it.')
    const by = context.sender ? ` from ${excerpt(context.sender, 48)}` : ''
    lines.push(`> Handoff note${by}: ${excerpt(note, HANDOFF_NOTE_BYTES)}`)
    if (Buffer.byteLength(note.trim()) > HANDOFF_NOTE_BYTES) {
      lines.push(
        'The complete note is in `handoff-note.txt` next to this brief. Check it before acting.'
      )
    }
  }
  const evidence = selectEvidence(context)
  const native = evidence.filter((item) => !item.team)
  const team = evidence.filter((item) => item.team)
  if (native.length) {
    lines.push('', '## Native history in order')
    lines.push(
      ...renderEvidence(native, room(lines, HANDOFF_OVERVIEW_BYTES) - (team.length ? 540 : 0), 720)
    )
  }
  if (team.length) {
    lines.push('', '## Team history in order')
    lines.push(...renderEvidence(team, room(lines, HANDOFF_OVERVIEW_BYTES), 420))
  }
  if (!evidence.length) lines.push('No request or result was retained from the available records.')
  return lines.join('\n')
}
