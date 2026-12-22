import {
  extractFreshClaudeSessionId,
  isClaudeResumeCommand,
  stripSessionResumeArgs,
  withFreshClaudeSessionId,
} from '../shared/handoff-command.ts'

export const END_OF_OPTIONS = '--'

/** Adds options before an end-of-options `--` marker, never into the positional tail after it. */
export const withOptions = (args: readonly string[], extra: readonly string[]): string[] => {
  const end = args.indexOf(END_OF_OPTIONS)
  return end === -1 ? [...args, ...extra] : [...args.slice(0, end), ...extra, ...args.slice(end)]
}

export const appendMissing = (base: string[], extra: string[]): string[] => {
  const seen = new Set(base)
  const added: string[] = []
  for (let i = 0; i < extra.length; i++) {
    const token = extra[i]
    if (!token) continue
    const nextToken = extra[i + 1]
    const takesValue =
      token.startsWith('--') &&
      !token.includes('=') &&
      typeof nextToken === 'string' &&
      !nextToken.startsWith('-')
    if (!seen.has(token)) {
      added.push(token)
      seen.add(token)
      if (takesValue && nextToken !== undefined) {
        i++
        added.push(nextToken)
      }
    } else if (takesValue) {
      i++
    }
  }
  return base.concat(added)
}

const IMPLICIT_CONTINUE_ARGS = new Set(['--continue', '-c', '--last'])

export const hasExplicitResumeArgs = (args: string[]): boolean => {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (/^(?:--resume|--session|--conversation|-r|-S)=.+/.test(arg)) return true
    if (['--resume', '-r', '--session', '-S', '--conversation', 'resume'].includes(arg)) {
      const next = args[i + 1]
      if (next && !next.startsWith('-')) return true
    }
  }
  return false
}

/** Args with every `valueFlags` option and its value removed, for flag-meaning checks only. */
const withoutValueOptions = (args: string[], valueFlags: readonly string[]): string[] =>
  args.filter(
    (_, i) => !valueFlags.includes(args[i] ?? '') && !valueFlags.includes(args[i - 1] ?? '')
  )

export const hasResumeArgs = (args: string[], valueFlags: readonly string[] = []): boolean => {
  const flags = withoutValueOptions(args, valueFlags)
  return (
    hasExplicitResumeArgs(flags) ||
    flags.some((arg) => IMPLICIT_CONTINUE_ARGS.has(arg) || arg === 'resume')
  )
}

// Preset args such as `claude -c` or `codex resume --last` mean "latest in cwd"; when the node
// already tracks a session_id, pin the launch to that exact session instead. `valueFlags` are the
// CLI's own value options (Codex `-c key=value`), kept verbatim with their values.
export const stripImplicitContinueArgs = (
  args: string[],
  valueFlags: readonly string[] = []
): string[] => {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (valueFlags.includes(arg)) {
      out.push(...args.slice(i, i + 2))
      i++
      continue
    }
    if (IMPLICIT_CONTINUE_ARGS.has(arg)) continue
    if (arg === 'resume') {
      const next = args[i + 1]
      if (!next || next === '--last' || next === '-c') {
        if (next) i++
        continue
      }
    }
    out.push(arg)
  }
  return out
}

const PINNED_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface ResumeTargetOptions {
  resume?: boolean
  applyModelOverride?: boolean
  transcriptExists?: (brand: string, sessionId: string) => boolean
}

export const resolveResumeTarget = (
  trackedSessionId: string | null,
  brand: string,
  hasResumeSupport: boolean,
  options: ResumeTargetOptions
): { resumeSessionId: string | null; unmaterializedId: string | null } => {
  if (options.resume === false || !trackedSessionId || !hasResumeSupport) {
    return { resumeSessionId: null, unmaterializedId: null }
  }
  if (options.transcriptExists && !options.transcriptExists(brand, trackedSessionId)) {
    return {
      resumeSessionId: null,
      unmaterializedId: PINNED_UUID_RE.test(trackedSessionId) ? trackedSessionId : null,
    }
  }
  return { resumeSessionId: trackedSessionId, unmaterializedId: null }
}

export const pinFreshClaudeCommand = (
  customCommand: string,
  unmaterializedId: string | null,
  nextSessionId: () => string
): { command: string; freshSessionId: string | null } => {
  const base =
    unmaterializedId && isClaudeResumeCommand(customCommand)
      ? stripSessionResumeArgs(customCommand).command
      : customCommand
  const existingId = extractFreshClaudeSessionId(base)
  if (existingId) return { command: base, freshSessionId: existingId }
  if (isClaudeResumeCommand(base)) return { command: base, freshSessionId: null }
  const sessionId = unmaterializedId ?? nextSessionId()
  const updated = withFreshClaudeSessionId(base, sessionId)
  return {
    command: updated,
    freshSessionId: updated !== base ? sessionId : null,
  }
}
