import { splitCommandLine } from '../shared/command-line.ts'

export interface OutgoingStudioHint {
  kind: 'send' | 'report'
  target: string | null
}

const STUDIO_OUTGOING_CMD_RE =
  /(?:^|[\n;|]|&&|\|\|)\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:\S+\/)?studio\s+(send|report)(?=\s|$)((?:[^"'\\\n;&|]|\\.|"(?:(?:[^"\\])|\\.)*"|'[^']*')*)/

export const parseOutgoingStudioCommand = (command: string): OutgoingStudioHint | null => {
  const match = STUDIO_OUTGOING_CMD_RE.exec(command)
  const kind = match?.[1]
  if (kind !== 'send' && kind !== 'report') return null
  const tokens = splitCommandLine(match?.[2] ?? '')
  let target: string | null = null
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? ''
    if (token === '--') {
      if (kind === 'send') target = tokens[i + 1] ?? null
      break
    }
    if (token === '--user' || token.startsWith('--user=')) return null
    if (kind === 'report' && (token === '--to' || token.startsWith('--to='))) {
      target = token === '--to' ? (tokens[++i] ?? '') : token.slice('--to='.length)
      if (!target.trim() || target.startsWith('--')) return null
      continue
    }
    if (token.startsWith('-')) {
      if (/^(?:-m|--message|--title|--kind|--note)$/.test(token)) i += 1
      continue
    }
    if (kind === 'report') continue
    target = token
    break
  }
  return { kind, target: target?.trim() || null }
}
