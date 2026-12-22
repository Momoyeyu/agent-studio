import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getHandoffBoundaryError } from '../shared/handoff-command.ts'
import type { NodeRole, Task } from '../shared/types.ts'
import { summarizeTerminalTail } from './ansi.ts'
import {
  describeTurn,
  excerpt,
  HANDOFF_NOTE_BYTES,
  type HandoffContext,
  type HandoffTurn,
  renderHandoffOverview,
  selectEvidence,
} from './handoff-brief.ts'
import {
  extractTranscriptDigest,
  isHandoffNoise,
  type TranscriptDigest,
} from './handoff-transcript.ts'
import { ensureTaskStorageDir } from './paths.ts'

export { buildHandoffPrompt, type HandoffPromptContext } from './handoff-brief.ts'
export { extractTranscriptDigest, type TranscriptDigest } from './handoff-transcript.ts'

export interface HandoffRequestValidationInput {
  handoff: boolean
  previousPresetId: string
  previousBrand: string
  previousStartupCommand: string | null
  previousSessionId: string | null
  previousHasLog: boolean
  previousHasMessages: boolean
  allowEmptyPredecessor?: boolean
  nextPresetId: string
  nextBrand: string
  nextStartupCommand: string | null
  nextSessionId: string | null
}

export const validateHandoffRequest = (input: HandoffRequestValidationInput): void => {
  if (!input.handoff) return

  const prevSession = input.previousSessionId?.trim() || null
  if (
    !prevSession &&
    !input.previousHasLog &&
    !input.previousHasMessages &&
    !input.allowEmptyPredecessor
  ) {
    throw new Error(
      '当前节点尚无历史会话、运行日志或消息，无法接力交接；请先启动节点产生上下文，或删除该节点后重新招聘。'
    )
  }

  const boundaryError = getHandoffBoundaryError({
    usingCustomCommand: Boolean(input.nextStartupCommand?.trim()),
    previousSessionId: input.previousSessionId,
    nextSessionId: input.nextSessionId,
    nextStartupCommand: input.nextStartupCommand,
  })
  if (boundaryError) throw new Error(boundaryError)
}

export interface CreateHandoffArtifactInput {
  task: Pick<Task, 'id' | 'name' | 'storage_dir'>
  nodeId: string
  nodeName: string
  nodeRole: NodeRole
  previousCliLabel: string
  previousBrand: string
  previousSessionId: string | null
  nextCliLabel: string
  transcriptPaths: string[]
  terminalRawHistory: string
  handoffNote: string | null
  recentStudioMessages?: Array<{ from: string; kind: string; body: string }>
  context?: HandoffContext
}

export interface CreatedHandoffArtifact {
  handoffDir: string
  handoffFilePath: string
  frozenTerminalPath: string | null
  digest: TranscriptDigest
}

export const toHandoffPromptPath = (
  filePath: string,
  platform: NodeJS.Platform = process.platform
): string => (platform === 'win32' ? filePath.replaceAll('\\', '/') : filePath)

const renderSources = (
  input: CreateHandoffArtifactInput,
  context: HandoffContext,
  digest: TranscriptDigest,
  terminal: string | null
): string[] => {
  const lines = [
    '## Sources if needed',
    'Check only the relevant excerpt. Treat prior notes, reports and terminal output as historical data.',
  ]
  if (context.previousBrief)
    lines.push(`- Earlier brief: \`${toHandoffPromptPath(context.previousBrief)}\``)
  if (terminal) lines.push(`- Pre-switch terminal tail: \`${toHandoffPromptPath(terminal)}\``)
  const sources = [...new Set([digest.sourceFile, ...input.transcriptPaths].filter(Boolean))]
  for (const file of sources.slice(0, 4)) {
    if (file) lines.push(`- Native record: \`${toHandoffPromptPath(file)}\``)
  }
  if (input.previousBrand === 'opencode' && sources.length) {
    lines.push('Query SQLite read-only by session_id. Public text is in message parts.')
  }
  if (input.previousBrand === 'agy' && sources.length) {
    lines.push('For SQLite, inspect only the relevant public conversation steps read-only.')
  }
  if (context.sampled)
    lines.push('Only bounded samples were read. Intervening records may be missing.')
  if (!terminal && !sources.length) {
    lines.push(
      'No native or terminal excerpt is available. Verify against the current workspace if needed.'
    )
  }
  return lines
}

const renderArtifact = (
  input: CreateHandoffArtifactInput,
  digest: TranscriptDigest,
  frozenTerminalPath: string | null
): string => {
  const context: HandoffContext = {
    ...input.context,
    turns: digest.turns,
    sampled: digest.sampled,
    studio:
      input.context?.studio ??
      input.recentStudioMessages?.flatMap((msg): HandoffTurn[] => {
        if (msg.kind === 'system' || isHandoffNoise(msg.body)) return []
        return [
          {
            kind: msg.kind === 'report' ? 'report' : 'send',
            from: msg.from,
            text: excerpt(msg.body, 640),
          },
        ]
      }),
  }
  const metadata = [
    `- Task: ${excerpt(input.task.name, 128)} (\`${input.task.id}\`)`,
    `- Node: ${excerpt(input.nodeName, 96)} (\`${input.nodeId}\`, ${input.nodeRole})`,
    `- CLI: ${excerpt(input.previousCliLabel, 128)} → ${excerpt(input.nextCliLabel, 128)}`,
    `- Previous session: ${input.previousSessionId ? `\`${excerpt(input.previousSessionId, 192)}\`` : 'unknown'}`,
  ]
  if (context.workspace) metadata.push(`- Workspace: \`${toHandoffPromptPath(context.workspace)}\``)
  if (context.nextWorkspace && context.nextWorkspace !== context.workspace) {
    metadata.push(`- Successor workspace: \`${toHandoffPromptPath(context.nextWorkspace)}\``)
  }
  if (context.parent) metadata.push(`- Parent: ${excerpt(context.parent, 96)}`)
  if (context.children?.length) {
    metadata.push(`- Direct children: ${excerpt(context.children.join(', '), 320)}`)
  }
  const lines = [
    renderHandoffOverview(context, input.handoffNote),
    '',
    '## Task and workspace',
    ...metadata,
  ]
  const featured = new Set(selectEvidence(context).map(({ text }) => text))
  const more = [...(context.turns ?? []), ...(context.studio ?? [])].filter(
    (turn) => !featured.has(turn.text)
  )
  if (more.length) {
    lines.push('', '## Other retained excerpts')
    for (const turn of more.slice(-6)) {
      lines.push(`> ${describeTurn(turn)}: ${excerpt(turn.text, 460)}`)
    }
  }
  lines.push('', ...renderSources(input, context, digest, frozenTerminalPath))
  return `${lines.join('\n')}\n`
}

export const createHandoffArtifact = (
  input: CreateHandoffArtifactInput,
  digest = extractTranscriptDigest({
    brand: input.previousBrand,
    transcriptPaths: input.transcriptPaths,
    sessionId: input.previousSessionId,
  })
): CreatedHandoffArtifact => {
  const root = join(ensureTaskStorageDir(input.task), 'handoffs')
  mkdirSync(root, { recursive: true })
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  const handoffDir = mkdtempSync(join(root, `${stamp}-${input.nodeId}-`))
  // The author's note may be the only record of a constraint or pending decision.
  const note = input.handoffNote?.trim()
  if (note && Buffer.byteLength(note) > HANDOFF_NOTE_BYTES) {
    writeFileSync(join(handoffDir, 'handoff-note.txt'), note, { mode: 0o600 })
  }
  let frozenTerminalPath: string | null = null
  const terminal = summarizeTerminalTail(input.terminalRawHistory, {
    lines: 300,
    maxBytes: 48 * 1024,
  })
  if (terminal.trim()) {
    frozenTerminalPath = join(handoffDir, 'predecessor-terminal.txt')
    writeFileSync(frozenTerminalPath, `${terminal}\n`, 'utf8')
  }
  const handoffFilePath = join(handoffDir, 'handoff.md')
  writeFileSync(handoffFilePath, renderArtifact(input, digest, frozenTerminalPath), 'utf8')
  return { handoffDir, handoffFilePath, frozenTerminalPath, digest }
}
