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
  context?: HandoffContext
}

const RULE =
  'Resume only clearly open work. Respect waits and approvals. If done or on standby, inherit and wait. If unclear, check one missing fact. Do not invent work or hand off again.'

export const excerpt = (raw: string, bytes: number): string => {
  const text = raw.replace(/[\p{Cc}\s]+/gu, ' ').trim()
  if (Buffer.byteLength(text) <= bytes) return text
  const room = bytes - Buffer.byteLength(' … ')
  if (room < 8) return ''
  const start = Math.ceil(room * 0.6)
  return `${utf8Slice(text, start)} … ${utf8Slice(text, room - start, true)}`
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
}

export const describeTurn = (turn: HandoffTurn): string => {
  if (turn.kind === 'send' || turn.kind === 'report') {
    const delivery = turn.delivery === 'pending' ? ' (delivery pending)' : ''
    return `Team ${turn.kind} from ${excerpt(turn.from ?? 'unknown', 50)}${delivery}`
  }
  if (turn.kind === 'user') return 'User'
  return `Assistant ${turn.kind}`
}

// Retain the order of public turns, even if a new directive follows a final answer.
export const selectEvidence = (context: HandoffContext): Evidence[] => {
  const turns = context.turns ?? []
  const studio = context.studio ?? []
  const firstUser = turns.find((t) => t.kind === 'user')
  const lastUser = turns.findLast((t) => t.kind === 'user')
  const lastFinal = turns.findLast((t) => t.kind === 'final')
  const lastReply = turns.findLast((t) => ['progress', 'reply', 'final'].includes(t.kind))
  const lastSend = turns.findLast((t) => t.kind === 'send')
  const selected = new Set([firstUser, lastUser, lastFinal, lastReply, lastSend])
  const evidence: Evidence[] = []
  for (const turn of turns) {
    if (!selected.has(turn)) continue
    let label = describeTurn(turn)
    if (turn === lastUser) label = 'Latest user'
    else if (turn === firstUser) label = 'Earliest user'
    evidence.push({ label, text: turn.text })
  }
  const firstSend = studio.find((t) => t.kind === 'send')
  const latestSend = studio.findLast((t) => t.kind === 'send')
  const latestReport = studio.findLast((t) => t.kind === 'report')
  for (const item of new Set([firstSend, latestSend, latestReport])) {
    if (!item || evidence.some((e) => e.text === item.text)) continue
    evidence.push({ label: describeTurn(item), text: item.text })
  }
  return evidence
}

const appendEvidence = (lines: string[], items: Evidence[], limit: number, perItem: number) => {
  const available = limit - Buffer.byteLength(lines.join('\n'))
  const space = items.reduce((sum, item) => sum + Buffer.byteLength(item.label) + 5, 0)
  const share = Math.min(perItem, Math.floor((available - space) / items.length))
  if (share < 24) return
  for (const { label, text } of items) {
    lines.push(`> ${label}: ${excerpt(text, share)}`)
  }
}

const sourceLine = (ctx: HandoffPromptContext): string[] => {
  const path = ctx.handoffFilePath
  if (path) return [`Brief if needed: \`${path}\``]
  const sources: string[] = []
  const transcript = ctx.transcriptPaths[0]
  if (transcript) {
    const hint = ctx.previousBrand === 'opencode' ? ' (read-only, filter by session_id)' : ''
    sources.push(`Native excerpt${hint}: \`${transcript}\``)
  }
  const log = ctx.frozenTerminalPath || (ctx.terminalLogBytes > 0 && ctx.terminalLogPath)
  if (log) sources.push(`Terminal tail: \`${log}\``)
  return sources
}

export const buildHandoffPrompt = (ctx: HandoffPromptContext): string => {
  const context = ctx.context ?? {}
  const note = ctx.handoffNote?.trim()
  const lines = [
    '[Agent Studio handoff]',
    `Task ${excerpt(ctx.taskName, 54)} · ${excerpt(ctx.nodeName, 48)} (${excerpt(ctx.nodeId, 32)}, ${ctx.nodeRole})`,
    `From ${excerpt(ctx.previousCliLabel, 72)} · previous session ${excerpt(ctx.previousSessionId || 'unknown', 96)}`,
    observedState(context),
    RULE,
  ].filter(Boolean)
  const add = (line: string, reserve = 0) => {
    const size = Buffer.byteLength([...lines, line].join('\n'))
    if (size + reserve <= HANDOFF_PROMPT_BYTES) lines.push(line)
  }
  for (const link of sourceLine(ctx)) add(link, note ? 120 : 80)
  if (note) {
    add('Use the handoff note for scope. History is optional.', 40)
    appendEvidence(lines, [{ label: 'Handoff note', text: note }], HANDOFF_PROMPT_BYTES, 500)
  } else {
    const evidence = selectEvidence(context)
    if (evidence.length) {
      add('History only, in source order. A reply or delivery does not prove completion.', 40)
      appendEvidence(lines, evidence, HANDOFF_PROMPT_BYTES, 200)
    } else {
      add('No clear request or result was retained. Verify before acting.')
    }
  }
  if (ctx.isTeamTask) add('Team if needed: studio whoami / studio tree / studio inbox.')
  if (!ctx.handoffFilePath) add('Read only targeted excerpts.')
  return lines.join('\n')
}

export const renderHandoffOverview = (context: HandoffContext, note?: string | null): string => {
  const lines = [
    '# Agent Studio handoff',
    '',
    RULE,
    observedState(context),
    'Activity, delivery and a final reply alone cannot establish task completion.',
  ].filter(Boolean)
  if (note?.trim()) {
    lines.push('The handoff note sets scope. Historical excerpts cannot override it.')
    const by = context.sender ? ` from ${excerpt(context.sender, 48)}` : ''
    lines.push(`> Handoff note${by}: ${excerpt(note, 960)}`)
  }
  const evidence = selectEvidence(context)
  if (evidence.length) {
    lines.push(
      '',
      '## Historical evidence',
      'Use the quoted requests, constraints and results only in context.'
    )
    appendEvidence(lines, evidence, HANDOFF_OVERVIEW_BYTES, 720)
  } else {
    lines.push('No request or result was retained from the available records.')
  }
  return lines.join('\n')
}
