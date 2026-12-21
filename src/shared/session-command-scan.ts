import {
  type CommandToken,
  hasBalancedQuotes,
  isWrappedInOuterQuotes,
  tokenizePreservingQuotes,
} from './command-tokens.ts'

export interface SessionResumeArg {
  flag: string
  sessionId: string | null
  strippable: boolean
}

const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh'])
const WINDOWS_SHELLS = new Set(['cmd'])
const POWERSHELLS = new Set(['powershell', 'pwsh'])
const OTHER_INTERPRETERS = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'osascript'])

export const CONTINUE_FLAGS = new Set(['--continue', '-c', '--last'])
const SESSION_VALUE_FLAGS = new Set(['--resume', '--conversation', '--session'])
const PROMPT_VALUE_FLAGS = new Set([
  '-p',
  '--prompt',
  '--message',
  '--system-prompt',
  '--append-system-prompt',
])
export const COMMAND_SEPARATORS = new Set(['&&', '||', ';', '|'])
const MAX_SCRIPT_DEPTH = 4

export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const SESSION_PREFIX_RE = /^(?:session|ses|conv|conversation)[_-][A-Za-z0-9-]{8,}$/i

const looksLikeSessionId = (value: string): boolean =>
  UUID_RE.test(value) || SESSION_PREFIX_RE.test(value)

const skipEnvArguments = (tokens: CommandToken[], start: number): number => {
  let idx = start
  while (idx < tokens.length) {
    const envTok = tokens[idx]?.value ?? ''
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(envTok)) {
      idx++
      continue
    }
    if ((envTok === '-u' || envTok === '--unset') && idx + 1 < tokens.length) {
      idx += 2
      continue
    }
    if (envTok.startsWith('-')) {
      idx++
      continue
    }
    break
  }
  return idx
}

const findExecutableIndex = (tokens: CommandToken[]): number => {
  let idx = 0
  while (idx < tokens.length) {
    const val = tokens[idx]?.value ?? ''
    if (COMMAND_SEPARATORS.has(val)) return -1
    if (val === 'env') {
      idx = skipEnvArguments(tokens, idx + 1)
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(val)) {
      idx++
      continue
    }
    return idx
  }
  return -1
}

export const resolveCommandName = (tokens: CommandToken[]): { name: string; index: number } => {
  const index = findExecutableIndex(tokens)
  if (index < 0) return { name: '', index: -1 }
  const val = tokens[index]?.value ?? ''
  const base = val.split(/[\\/]/).pop() ?? val
  return { name: base.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase(), index }
}

export const isInterpreterCommand = (commandName: string): boolean =>
  POSIX_SHELLS.has(commandName) ||
  WINDOWS_SHELLS.has(commandName) ||
  POWERSHELLS.has(commandName) ||
  OTHER_INTERPRETERS.has(commandName)

export const isOptionValue = (tok: CommandToken | undefined): tok is CommandToken =>
  tok !== undefined && !tok.value.startsWith('-') && !COMMAND_SEPARATORS.has(tok.value)

const unwrapScriptQuotes = (tokens: CommandToken[], isCmd: boolean): string | null => {
  const rawScript = tokens.map((t) => t.raw).join(' ')
  if (!rawScript) return null
  if (isWrappedInOuterQuotes(rawScript)) return rawScript.slice(1, -1)
  // `cmd /c ""C:\Program Files\...\claude.cmd" args"` wraps an already-quoted command line.
  if (isCmd && rawScript.length >= 4 && rawScript.startsWith('""') && rawScript.endsWith('"')) {
    const inner = rawScript.slice(1, -1)
    if (hasBalancedQuotes(inner)) return inner
  }
  return rawScript
}

const extractPosixShellScript = (tokens: CommandToken[], execIndex: number): string | null => {
  for (let i = execIndex + 1; i < tokens.length; i++) {
    const val = tokens[i]?.value ?? ''
    if (COMMAND_SEPARATORS.has(val) || val === '--' || !val.startsWith('-')) return null
    if (val === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(val)) {
      return tokens[i + 1]?.value ?? null
    }
  }
  return null
}

const extractFlagScript = (
  tokens: CommandToken[],
  execIndex: number,
  flags: ReadonlySet<string>,
  isCmd: boolean
): string | null => {
  for (let i = execIndex + 1; i < tokens.length; i++) {
    const val = tokens[i]?.value.toLowerCase() ?? ''
    if (flags.has(val)) return unwrapScriptQuotes(tokens.slice(i + 1), isCmd)
  }
  return null
}

const extractShellScript = (
  tokens: CommandToken[],
  execIndex: number,
  commandName: string
): string | null => {
  if (POSIX_SHELLS.has(commandName)) return extractPosixShellScript(tokens, execIndex)
  if (WINDOWS_SHELLS.has(commandName)) {
    return extractFlagScript(tokens, execIndex, new Set(['/c', '/k']), true)
  }
  if (POWERSHELLS.has(commandName)) {
    return extractFlagScript(tokens, execIndex, new Set(['-command', '-c']), false)
  }
  return null
}

interface ResumeTokenMatch {
  arg: SessionResumeArg | null
  consumed: number
}

const matchInlineResumeFlag = (
  val: string,
  commandName: string,
  allowStrip: boolean
): ResumeTokenMatch | null => {
  const match = /^(--resume|--conversation|--session|-r|-S)=(.*)$/s.exec(val)
  if (!match) return null
  const flag = match[1] ?? ''
  const argVal = match[2] ?? ''
  const isAmbiguousShort = flag === '-r' || (flag === '-S' && commandName !== 'kimi')
  const strippable = allowStrip && (isAmbiguousShort ? looksLikeSessionId(argVal) : true)
  return { arg: { flag, sessionId: argVal || null, strippable }, consumed: 1 }
}

const matchSessionValueFlag = (
  tokens: CommandToken[],
  i: number,
  commandName: string,
  allowStrip: boolean
): ResumeTokenMatch | null => {
  const val = tokens[i]?.value ?? ''
  if (!SESSION_VALUE_FLAGS.has(val) && !(val === '-S' && commandName === 'kimi')) return null
  const next = tokens[i + 1]
  const hasValue = isOptionValue(next)
  return {
    arg: { flag: val, sessionId: hasValue ? next.value : null, strippable: allowStrip },
    consumed: hasValue ? 2 : 1,
  }
}

const matchShortResumeFlag = (
  tokens: CommandToken[],
  i: number,
  allowStrip: boolean
): ResumeTokenMatch | null => {
  const val = tokens[i]?.value ?? ''
  if (val !== '-r' && val !== '-S') return null
  const next = tokens[i + 1]
  const hasValue = isOptionValue(next)
  const strippable = allowStrip && hasValue && looksLikeSessionId(next.value)
  return {
    arg: { flag: val, sessionId: hasValue ? next.value : null, strippable },
    consumed: hasValue ? 2 : 1,
  }
}

const matchResumeSubcommand = (
  tokens: CommandToken[],
  i: number,
  commandName: string,
  allowStrip: boolean
): ResumeTokenMatch => {
  const next = tokens[i + 1]
  if (next && (next.value === '--last' || (next.value === '-c' && commandName !== 'codex'))) {
    return { arg: { flag: 'resume', sessionId: null, strippable: allowStrip }, consumed: 2 }
  }
  const hasValue = isOptionValue(next)
  if (commandName === 'codex') {
    return {
      arg: { flag: 'resume', sessionId: hasValue ? next.value : null, strippable: allowStrip },
      consumed: hasValue ? 2 : 1,
    }
  }
  if (hasValue && looksLikeSessionId(next.value)) {
    return { arg: { flag: 'resume', sessionId: next.value, strippable: allowStrip }, consumed: 2 }
  }
  return { arg: null, consumed: hasValue ? 2 : 1 }
}

const matchResumeToken = (
  tokens: CommandToken[],
  i: number,
  commandName: string,
  allowStrip: boolean
): ResumeTokenMatch | null => {
  const val = tokens[i]?.value ?? ''
  if (commandName === 'codex' && (val === '-c' || val === '--config')) {
    return { arg: null, consumed: isOptionValue(tokens[i + 1]) ? 2 : 1 }
  }
  const flagMatch =
    matchInlineResumeFlag(val, commandName, allowStrip) ??
    matchSessionValueFlag(tokens, i, commandName, allowStrip) ??
    (CONTINUE_FLAGS.has(val)
      ? { arg: { flag: val, sessionId: null, strippable: allowStrip }, consumed: 1 }
      : null) ??
    matchShortResumeFlag(tokens, i, allowStrip)
  if (flagMatch) return flagMatch
  return val === 'resume' ? matchResumeSubcommand(tokens, i, commandName, allowStrip) : null
}

const skipFlagValue = (tokens: CommandToken[], i: number, val: string): number => {
  const next = tokens[i + 1]
  if (PROMPT_VALUE_FLAGS.has(val)) {
    return next && !COMMAND_SEPARATORS.has(next.value) ? 1 : 0
  }
  if (val.startsWith('-') && !val.includes('=') && next?.quoted) return 1
  return 0
}

const scanInterpreterScript = (
  tokens: CommandToken[],
  execIndex: number,
  commandName: string,
  depth: number,
  found: SessionResumeArg[]
): void => {
  if (depth >= MAX_SCRIPT_DEPTH) return
  const script = extractShellScript(tokens, execIndex, commandName)
  if (!script) return
  const scriptTokens = tokenizePreservingQuotes(script)
  let segmentStart = 0
  for (let i = 0; i <= scriptTokens.length; i++) {
    const tok = scriptTokens[i]
    if (i === scriptTokens.length || (tok && COMMAND_SEPARATORS.has(tok.value))) {
      const segment = scriptTokens.slice(segmentStart, i)
      if (segment.length > 0) {
        scanSegment(segment, { allowStrip: false, depth: depth + 1 }, found, [])
      }
      segmentStart = i + 1
    }
  }
}

const scanCommandArgs = (
  tokens: CommandToken[],
  execIndex: number,
  commandName: string,
  allowStrip: boolean,
  found: SessionResumeArg[],
  keep: boolean[]
): void => {
  for (let i = execIndex + 1; i < tokens.length; i++) {
    const tok = tokens[i]
    if (!tok) continue
    const val = tok.value
    if (COMMAND_SEPARATORS.has(val) || val === '--') break
    // `codex exec ...` treats subsequent words as prompt/exec input, not the top-level `resume` subcommand.
    if (commandName === 'codex' && val === 'exec') break

    const match = matchResumeToken(tokens, i, commandName, allowStrip)
    if (match) {
      if (match.arg) found.push(match.arg)
      if (match.arg?.strippable) {
        for (let k = i; k < i + match.consumed; k++) keep[k] = false
      }
      i += match.consumed - 1
      continue
    }
    i += skipFlagValue(tokens, i, val)
  }
}

const scanSegment = (
  tokens: CommandToken[],
  options: { allowStrip: boolean; depth: number },
  found: SessionResumeArg[],
  keep: boolean[]
): void => {
  const { name: commandName, index: execIndex } = resolveCommandName(tokens)
  if (execIndex < 0) return
  if (isInterpreterCommand(commandName)) {
    scanInterpreterScript(tokens, execIndex, commandName, options.depth, found)
    return
  }
  scanCommandArgs(tokens, execIndex, commandName, options.allowStrip, found, keep)
}

export const scanSessionResumeArgs = (command: string) => {
  const tokens = tokenizePreservingQuotes(command)
  const keep = new Array<boolean>(tokens.length).fill(true)
  const found: SessionResumeArg[] = []
  scanSegment(tokens, { allowStrip: true, depth: 0 }, found, keep)
  return { tokens, keep, found }
}
