import { quoteCommandArg, tokenizePreservingQuotes } from './command-tokens.ts'
import {
  COMMAND_SEPARATORS,
  CONTINUE_FLAGS,
  isInterpreterCommand,
  isOptionValue,
  resolveCommandName,
  type SessionResumeArg,
  scanSessionResumeArgs,
  UUID_RE,
} from './session-command-scan.ts'

export type { SessionResumeArg } from './session-command-scan.ts'

export interface StripSessionResumeResult {
  command: string
  stripped: boolean
}

export interface HandoffBoundaryInput {
  usingCustomCommand: boolean
  previousSessionId: string | null
  nextSessionId: string | null
  nextStartupCommand: string | null
}

export const stripSessionResumeArgs = (command: string): StripSessionResumeResult => {
  if (!command.trim()) return { command: command.trim(), stripped: false }
  const { tokens, keep, found } = scanSessionResumeArgs(command)
  const stripped = found.some((item) => item.strippable)
  if (!stripped) return { command: command.trim(), stripped: false }
  const cleaned = tokens
    .filter((_, idx) => keep[idx])
    .map((tok) => tok.raw)
    .join(' ')
    .trim()
  return { command: cleaned, stripped: true }
}

export const findResidualSessionResume = (command: string): SessionResumeArg | null => {
  const { found } = scanSessionResumeArgs(command)
  return found.find((item) => !item.strippable) ?? null
}

export const extractCommandSessionId = (command: string | null | undefined): string | null => {
  const trimmed = command?.trim()
  if (!trimmed) return null
  const { found } = scanSessionResumeArgs(trimmed)
  for (const item of found) {
    const id = item.sessionId?.trim()
    if (id && !id.startsWith('-') && id !== '<session-id>' && id !== '<id>') return id
  }
  return null
}

/**
 * True only when a simple direct command provably pins the CLI to `sessionId` (or a fresh
 * pre-assigned `--session-id`). Shell chains, interpreters, `codex exec`, and bare
 * `-c`/`--continue`/`resume --last` resolve "latest in cwd" at launch time and must keep the
 * same-cwd startup lock.
 */
export const commandPinsSessionId = (
  command: string | null | undefined,
  sessionId: string | null | undefined,
  freshSessionId?: string | null
): boolean => {
  const target = sessionId?.trim() ?? ''
  const trimmed = command?.trim() ?? ''
  if (!target || !trimmed) return false
  const tokens = tokenizePreservingQuotes(trimmed)
  if (
    tokens.length === 0 ||
    tokens.some(
      (tok) => !tok.quoted && (COMMAND_SEPARATORS.has(tok.value) || /[;&|<>`]|\$\(/.test(tok.value))
    )
  ) {
    return false
  }
  const { name: commandName, index: execIndex } = resolveCommandName(tokens)
  if (execIndex < 0 || isInterpreterCommand(commandName)) return false
  const firstArg = tokens
    .slice(execIndex + 1)
    .find((tok) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value))?.value
  if (commandName === 'codex' && firstArg === 'exec') return false

  const { found } = scanSessionResumeArgs(trimmed)
  if (found.length > 0) {
    return found.every((item) => (item.sessionId?.trim() ?? '') === target)
  }
  const pinnedFresh = freshSessionId?.trim() || extractFreshClaudeSessionId(trimmed)
  return Boolean(pinnedFresh && pinnedFresh === target)
}

const stripUnquotedResumePair = (tokens: ReturnType<typeof tokenizePreservingQuotes>) => {
  // Wrapper commands (e.g. `mywrapper codex resume <short-id>`) hide the `codex` executable name,
  // so strip an unquoted `resume <value>` subcommand pair before appending the tracked ID.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    const next = tokens[i + 1]
    if (tok?.value === 'resume' && !tok.quoted && next && isOptionValue(next)) {
      return [...tokens.slice(0, i), ...tokens.slice(i + 2)]
    }
  }
  return tokens
}

/**
 * Point a simple custom startup command at the node's latest tracked session ID:
 * replaces a stale embedded resume flag or appends resume args when missing.
 * Leaves shell-wrapped (`sh -c ...`), chained (`&&`), or non-interactive (`codex exec`)
 * commands untouched so extra arguments never land in the wrong process.
 */
export const syncCommandSessionId = (
  command: string,
  sessionId: string,
  buildResumeArgs: (sessionId: string) => string[]
): string => {
  const trimmedCmd = command.trim()
  const targetId = sessionId.trim()
  if (!trimmedCmd || !targetId) return trimmedCmd

  const { found } = scanSessionResumeArgs(trimmedCmd)
  if (found.length > 0 && found.every((item) => item.sessionId === targetId)) {
    return trimmedCmd
  }

  const { command: strippedCommand, stripped } = stripSessionResumeArgs(trimmedCmd)
  if (!strippedCommand || findResidualSessionResume(strippedCommand)) return trimmedCmd

  const strippedTokens = tokenizePreservingQuotes(strippedCommand)
  const tokens = stripped ? strippedTokens : stripUnquotedResumePair(strippedTokens)
  const baseCommand = tokens
    .map((tok) => tok.raw)
    .join(' ')
    .trim()
  if (!baseCommand) return trimmedCmd
  if (tokens.some((tok) => COMMAND_SEPARATORS.has(tok.value))) return trimmedCmd
  const { name: commandName, index: execIndex } = resolveCommandName(tokens)
  if (execIndex < 0 || isInterpreterCommand(commandName)) return trimmedCmd
  const firstArg = tokens
    .slice(execIndex + 1)
    .find((tok) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value))?.value
  if (commandName === 'codex' && firstArg === 'exec') return trimmedCmd

  const resumeArgs = buildResumeArgs(targetId).filter((tok) => tok.length > 0)
  if (resumeArgs.length === 0) return trimmedCmd

  const synced = [baseCommand, ...resumeArgs.map(quoteCommandArg)].join(' ')
  return synced === trimmedCmd ? trimmedCmd : synced
}

const findSessionIdToken = (values: string[]): { present: boolean; sessionId: string | null } => {
  for (let i = 0; i < values.length; i++) {
    const val = values[i] ?? ''
    if (val === '--session-id') {
      const next = values[i + 1]?.trim() ?? ''
      return {
        present: true,
        sessionId: UUID_RE.test(next) ? next : null,
      }
    }
    if (val.startsWith('--session-id=')) {
      const inline = val.slice('--session-id='.length).trim()
      return {
        present: true,
        sessionId: UUID_RE.test(inline) ? inline : null,
      }
    }
  }
  return { present: false, sessionId: null }
}

export const findArgSessionId = (
  args: readonly string[]
): { present: boolean; sessionId: string | null } => findSessionIdToken([...args])

export const isClaudeResumeCommand = (command: string): boolean => {
  const tokens = tokenizePreservingQuotes(command)
  if (tokens.some((tok) => !tok.quoted && tok.value === '--fork-session')) return true
  if (scanSessionResumeArgs(command).found.length > 0) return true
  const { name, index } = resolveCommandName(tokens)
  if (name === 'claude') {
    const sub = tokens.slice(index + 1).find((tok) => !tok.value.startsWith('-'))?.value
    if (sub === 'resume') return true
  }
  return false
}

/**
 * Pin a fresh interactive Claude custom command to a pre-generated session UUID so
 * lazy transcript creation in a shared cwd cannot collide with sibling nodes.
 * Shell-wrapped, chained, or resume/fork commands are left untouched.
 */
export const withFreshClaudeSessionId = (command: string, sessionId: string): string => {
  const trimmedCmd = command.trim()
  const targetId = sessionId.trim()
  if (!trimmedCmd || !UUID_RE.test(targetId)) return trimmedCmd
  if (isClaudeResumeCommand(trimmedCmd)) return trimmedCmd
  const tokens = tokenizePreservingQuotes(trimmedCmd)
  if (
    !tokens.length ||
    tokens.some(
      (tok) => !tok.quoted && (COMMAND_SEPARATORS.has(tok.value) || /[;&|<>`]|\$\(/.test(tok.value))
    )
  ) {
    return trimmedCmd
  }
  if (findSessionIdToken(tokens.map((tok) => tok.value)).present) return trimmedCmd
  const { name: commandName, index: execIndex } = resolveCommandName(tokens)
  if (execIndex < 0 || isInterpreterCommand(commandName)) return trimmedCmd
  return `${trimmedCmd} --session-id ${quoteCommandArg(targetId)}`
}

export const extractFreshClaudeSessionId = (command: string): string | null => {
  const trimmedCmd = command.trim()
  if (!trimmedCmd || isClaudeResumeCommand(trimmedCmd)) return null
  return findSessionIdToken(tokenizePreservingQuotes(trimmedCmd).map((tok) => tok.value)).sessionId
}

const MANAGED_SESSION_ENV_KEY_RE =
  /^(?:CLAUDECODE|CLAUDE_CODE_(?:\w*SESSION\w*|SKIP_PROMPT_HISTORY|STARTER_SAVES_NOTHING|ENTRYPOINT|SSE_PORT))$/i

export const isManagedSessionEnvKey = (key: string): boolean => MANAGED_SESSION_ENV_KEY_RE.test(key)

const MANAGED_SESSION_FLAG_RE =
  /^(?:--session-id(?:=.*)?|--fork-session|--no-session-persistence)$/i

// Detect session persistence/resume knobs hand-written into `studio recruit --command`
// so the CLI can warn that Agent Studio manages session lifecycle automatically.
export const detectManualSessionOverrides = (command: string): string[] => {
  const trimmed = command.trim()
  if (!trimmed) return []
  const hits = new Set<string>()
  const tokens = tokenizePreservingQuotes(trimmed)
  for (let i = 0; i < tokens.length; i++) {
    const val = tokens[i]?.value ?? ''
    const envMatch = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(val)
    if (envMatch?.[1] && isManagedSessionEnvKey(envMatch[1])) {
      hits.add(envMatch[1])
    }
    if ((val === '-u' || val === '--unset') && tokens[i + 1]) {
      const name = tokens[i + 1]?.value ?? ''
      if (isManagedSessionEnvKey(name)) hits.add(name)
    } else if (val.startsWith('--unset=')) {
      const name = val.slice('--unset='.length)
      if (isManagedSessionEnvKey(name)) hits.add(name)
    }
    if (!tokens[i]?.quoted && MANAGED_SESSION_FLAG_RE.test(val)) {
      hits.add(val.split('=')[0] ?? val)
    }
  }
  for (const item of scanSessionResumeArgs(trimmed).found) {
    hits.add(item.flag)
  }
  return [...hits]
}

export const getHandoffBoundaryError = (input: HandoffBoundaryInput): string | null => {
  const prevSession = input.previousSessionId?.trim() || null
  const rawCmd = input.usingCustomCommand ? input.nextStartupCommand?.trim() || null : null

  if (!rawCmd) {
    const nextSession = input.nextSessionId?.trim() || null
    if (prevSession && nextSession && prevSession === nextSession) {
      return '不能向同一个会话接力：目标 Session ID 与当前会话相同，请留空开启全新会话或填入其他会话。'
    }
    return null
  }

  const stripped = stripSessionResumeArgs(rawCmd)
  const residual = stripped.command ? findResidualSessionResume(stripped.command) : null

  if (!stripped.stripped && prevSession && residual?.sessionId === prevSession) {
    return '不能向同一个会话接力：自定义启动指令仍包含指向前序会话的恢复参数，请移除该参数以开启全新会话。'
  }

  if (residual) {
    if (CONTINUE_FLAGS.has(residual.flag) || (residual.flag === 'resume' && !residual.sessionId)) {
      return `自定义启动指令仍包含无法自动移除的 ${residual.flag} 参数，可能重新进入前序会话；请移除该参数以开启全新会话。`
    }
    return `自定义启动指令中的 ${residual.flag} 参数无法安全自动移除，请手动移除会话恢复参数或改用预设开启全新会话。`
  }

  return null
}
