interface CommandToken {
  raw: string
  value: string
  quoted: boolean
}

export interface SessionResumeArg {
  flag: string
  sessionId: string | null
  strippable: boolean
}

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

const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh'])
const WINDOWS_SHELLS = new Set(['cmd'])
const POWERSHELLS = new Set(['powershell', 'pwsh'])
const OTHER_INTERPRETERS = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'osascript'])

const CONTINUE_FLAGS = new Set(['--continue', '-c', '--last'])
const SESSION_VALUE_FLAGS = new Set(['--resume', '--conversation', '--session'])
const PROMPT_VALUE_FLAGS = new Set([
  '-p',
  '--prompt',
  '--message',
  '--system-prompt',
  '--append-system-prompt',
])
const COMMAND_SEPARATORS = new Set(['&&', '||', ';', '|'])
const MAX_SCRIPT_DEPTH = 4

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const SESSION_PREFIX_RE = /^(?:session|ses|conv|conversation)[_-][A-Za-z0-9-]{8,}$/i

const looksLikeSessionId = (value: string): boolean =>
  UUID_RE.test(value) || SESSION_PREFIX_RE.test(value)

const tokenizePreservingQuotes = (input: string): CommandToken[] => {
  const tokens: CommandToken[] = []
  let i = 0
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i] ?? '')) i++
    if (i >= input.length) break
    const start = i
    let value = ''
    let quoted = false
    let quote: '"' | "'" | null = null

    while (i < input.length) {
      const ch = input[i] ?? ''
      const next = input[i + 1]
      if (quote === "'") {
        if (ch === "'") quote = null
        else value += ch
        i++
        continue
      }
      if (quote === '"') {
        if (ch === '\\' && (next === '"' || next === '\\')) {
          value += next
          i += 2
          continue
        }
        if (ch === '"') quote = null
        else value += ch
        i++
        continue
      }
      if (
        ch === '\\' &&
        next !== undefined &&
        (/\s/.test(next) || next === '"' || next === "'" || next === '\\')
      ) {
        value += next
        i += 2
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        quoted = true
        i++
        continue
      }
      if (/\s/.test(ch)) break
      value += ch
      i++
    }
    tokens.push({ raw: input.slice(start, i), value, quoted })
  }
  return tokens
}

const findExecutableIndex = (tokens: CommandToken[]): number => {
  let idx = 0
  while (idx < tokens.length) {
    const val = tokens[idx]?.value ?? ''
    if (COMMAND_SEPARATORS.has(val)) return -1
    if (val === 'env') {
      idx++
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

const resolveCommandName = (tokens: CommandToken[]): { name: string; index: number } => {
  const index = findExecutableIndex(tokens)
  if (index < 0) return { name: '', index: -1 }
  const val = tokens[index]?.value ?? ''
  const base = val.split(/[\\/]/).pop() ?? val
  return { name: base.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase(), index }
}

const isOptionValue = (tok: CommandToken | undefined): tok is CommandToken =>
  tok !== undefined && !tok.value.startsWith('-') && !COMMAND_SEPARATORS.has(tok.value)

const isWrappedInOuterQuotes = (raw: string): boolean => {
  if (raw.length < 2) return false
  const quote = raw[0]
  if ((quote !== '"' && quote !== "'") || raw[raw.length - 1] !== quote) return false
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]
    if (quote === '"' && ch === '\\' && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
      i++
      continue
    }
    if (ch === quote) return false
  }
  return true
}

const hasBalancedQuotes = (input: string): boolean => {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? ''
    const next = input[i + 1]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && (next === '"' || next === '\\')) {
        i++
        continue
      }
      if (ch === '"') quote = null
      continue
    }
    if (
      ch === '\\' &&
      next !== undefined &&
      (/\s/.test(next) || next === '"' || next === "'" || next === '\\')
    ) {
      i++
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
  }
  return quote === null
}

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

const extractShellScript = (
  tokens: CommandToken[],
  execIndex: number,
  commandName: string
): string | null => {
  if (POSIX_SHELLS.has(commandName)) {
    for (let i = execIndex + 1; i < tokens.length; i++) {
      const val = tokens[i]?.value ?? ''
      if (COMMAND_SEPARATORS.has(val) || val === '--' || !val.startsWith('-')) return null
      if (val === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(val)) {
        return tokens[i + 1]?.value ?? null
      }
    }
    return null
  }
  if (WINDOWS_SHELLS.has(commandName)) {
    for (let i = execIndex + 1; i < tokens.length; i++) {
      const val = tokens[i]?.value.toLowerCase() ?? ''
      if (val === '/c' || val === '/k') {
        return unwrapScriptQuotes(tokens.slice(i + 1), true)
      }
    }
    return null
  }
  if (POWERSHELLS.has(commandName)) {
    for (let i = execIndex + 1; i < tokens.length; i++) {
      const val = tokens[i]?.value.toLowerCase() ?? ''
      if (val === '-command' || val === '-c') {
        return unwrapScriptQuotes(tokens.slice(i + 1), false)
      }
    }
    return null
  }
  return null
}

const scanSegment = (
  tokens: CommandToken[],
  options: { allowStrip: boolean; inScript: boolean; depth: number },
  found: SessionResumeArg[],
  keep: boolean[]
): void => {
  const { name: commandName, index: execIndex } = resolveCommandName(tokens)
  if (execIndex < 0) return

  const isInterpreter =
    POSIX_SHELLS.has(commandName) ||
    WINDOWS_SHELLS.has(commandName) ||
    POWERSHELLS.has(commandName) ||
    OTHER_INTERPRETERS.has(commandName)

  if (isInterpreter) {
    if (options.depth >= MAX_SCRIPT_DEPTH) return
    const script = extractShellScript(tokens, execIndex, commandName)
    if (!script) return
    const scriptTokens = tokenizePreservingQuotes(script)
    let segmentStart = 0
    for (let i = 0; i <= scriptTokens.length; i++) {
      const tok = scriptTokens[i]
      if (i === scriptTokens.length || (tok && COMMAND_SEPARATORS.has(tok.value))) {
        const segment = scriptTokens.slice(segmentStart, i)
        if (segment.length > 0) {
          scanSegment(
            segment,
            { allowStrip: false, inScript: true, depth: options.depth + 1 },
            found,
            []
          )
        }
        segmentStart = i + 1
      }
    }
    return
  }

  const strippableAllowed = options.allowStrip

  for (let i = execIndex + 1; i < tokens.length; i++) {
    const tok = tokens[i]
    if (!tok) continue
    const val = tok.value

    if (COMMAND_SEPARATORS.has(val) || val === '--') break

    // `codex exec ...` treats subsequent words as prompt/exec input, not the top-level `resume` subcommand.
    if (commandName === 'codex' && val === 'exec') break

    const inlineMatch = /^(--resume|--conversation|--session|-r|-S)=(.*)$/s.exec(val)
    if (inlineMatch) {
      const flag = inlineMatch[1] ?? ''
      const argVal = inlineMatch[2] ?? ''
      const isAmbiguousShort = flag === '-r' || (flag === '-S' && commandName !== 'kimi')
      const strippable = strippableAllowed && (isAmbiguousShort ? looksLikeSessionId(argVal) : true)
      found.push({ flag, sessionId: argVal || null, strippable })
      if (strippable) keep[i] = false
      continue
    }

    if (SESSION_VALUE_FLAGS.has(val) || (val === '-S' && commandName === 'kimi')) {
      const next = tokens[i + 1]
      const hasValue = isOptionValue(next)
      found.push({
        flag: val,
        sessionId: hasValue ? next.value : null,
        strippable: strippableAllowed,
      })
      if (strippableAllowed) {
        keep[i] = false
        if (hasValue) keep[i + 1] = false
      }
      if (hasValue) i++
      continue
    }

    if (CONTINUE_FLAGS.has(val)) {
      found.push({ flag: val, sessionId: null, strippable: strippableAllowed })
      if (strippableAllowed) keep[i] = false
      continue
    }

    if (val === '-r' || val === '-S') {
      const next = tokens[i + 1]
      const hasValue = isOptionValue(next)
      const strippable = strippableAllowed && hasValue && looksLikeSessionId(next.value)
      found.push({ flag: val, sessionId: hasValue ? next.value : null, strippable })
      if (strippable) {
        keep[i] = false
        keep[i + 1] = false
      }
      if (hasValue) i++
      continue
    }

    if (val === 'resume') {
      const next = tokens[i + 1]
      if (next && (next.value === '--last' || next.value === '-c')) {
        found.push({ flag: 'resume', sessionId: null, strippable: strippableAllowed })
        if (strippableAllowed) {
          keep[i] = false
          keep[i + 1] = false
        }
        i++
        continue
      }
      const hasValue = isOptionValue(next)
      if (commandName === 'codex') {
        found.push({
          flag: 'resume',
          sessionId: hasValue ? next.value : null,
          strippable: strippableAllowed,
        })
        if (strippableAllowed) {
          keep[i] = false
          if (hasValue) keep[i + 1] = false
        }
        if (hasValue) i++
      } else if (hasValue && looksLikeSessionId(next.value)) {
        found.push({ flag: 'resume', sessionId: next.value, strippable: strippableAllowed })
        if (strippableAllowed) {
          keep[i] = false
          keep[i + 1] = false
        }
        i++
      } else if (hasValue) {
        i++
      }
      continue
    }

    if (PROMPT_VALUE_FLAGS.has(val)) {
      const next = tokens[i + 1]
      if (next && !COMMAND_SEPARATORS.has(next.value)) i++
      continue
    }
    if (val.startsWith('-') && !val.includes('=')) {
      const next = tokens[i + 1]
      if (next?.quoted) i++
    }
  }
}

const scanSessionResumeArgs = (command: string) => {
  const tokens = tokenizePreservingQuotes(command)
  const keep = new Array<boolean>(tokens.length).fill(true)
  const found: SessionResumeArg[] = []
  scanSegment(tokens, { allowStrip: true, inScript: false, depth: 0 }, found, keep)
  return { tokens, keep, found }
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

const quoteCommandArg = (value: string): string =>
  /[\s"']/.test(value) ? `"${value.replace(/(["\\])/g, '\\$1')}"` : value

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

  let baseTokens = tokenizePreservingQuotes(strippedCommand)
  if (!stripped) {
    // Wrapper commands (e.g. `mywrapper codex resume <short-id>`) hide the `codex` executable name,
    // so strip an unquoted `resume <value>` subcommand pair before appending the tracked ID.
    for (let i = 0; i < baseTokens.length; i++) {
      const tok = baseTokens[i]
      const next = baseTokens[i + 1]
      if (tok?.value === 'resume' && !tok.quoted && next && isOptionValue(next)) {
        baseTokens = [...baseTokens.slice(0, i), ...baseTokens.slice(i + 2)]
        break
      }
    }
  }
  const baseCommand = baseTokens
    .map((tok) => tok.raw)
    .join(' ')
    .trim()
  if (!baseCommand) return trimmedCmd
  const tokens = baseTokens
  if (tokens.some((tok) => COMMAND_SEPARATORS.has(tok.value))) return trimmedCmd
  const { name: commandName, index: execIndex } = resolveCommandName(tokens)
  if (execIndex < 0) return trimmedCmd
  if (
    POSIX_SHELLS.has(commandName) ||
    WINDOWS_SHELLS.has(commandName) ||
    POWERSHELLS.has(commandName) ||
    OTHER_INTERPRETERS.has(commandName)
  ) {
    return trimmedCmd
  }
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
  if (execIndex < 0) return trimmedCmd
  if (
    POSIX_SHELLS.has(commandName) ||
    WINDOWS_SHELLS.has(commandName) ||
    POWERSHELLS.has(commandName) ||
    OTHER_INTERPRETERS.has(commandName)
  ) {
    return trimmedCmd
  }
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
