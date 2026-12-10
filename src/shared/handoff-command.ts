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

const SHELL_COMMANDS = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'cmd',
  'powershell',
  'pwsh',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'osascript',
  'env',
])

const CONTINUE_FLAGS = new Set(['--continue', '-c', '--last'])
const SESSION_VALUE_FLAGS = new Set(['--resume', '--conversation', '--session'])
const COMMAND_SEPARATORS = new Set(['&&', '||', ';', '|'])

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

const resolveCommandName = (tokens: CommandToken[]): string => {
  let idx = 0
  while (idx < tokens.length) {
    const val = tokens[idx]?.value ?? ''
    if (COMMAND_SEPARATORS.has(val)) return ''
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
    const base = val.split(/[\\/]/).pop() ?? val
    return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase()
  }
  return ''
}

const isOptionValue = (tok: CommandToken | undefined): tok is CommandToken =>
  tok !== undefined && !tok.value.startsWith('-') && !COMMAND_SEPARATORS.has(tok.value)

const scanSessionResumeArgs = (command: string) => {
  const tokens = tokenizePreservingQuotes(command)
  const commandName = resolveCommandName(tokens)
  const isShell = SHELL_COMMANDS.has(commandName)
  const keep = new Array<boolean>(tokens.length).fill(true)
  const found: SessionResumeArg[] = []

  if (!isShell) {
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (!tok || tok.quoted) continue
      const val = tok.value

      if (COMMAND_SEPARATORS.has(val) || val === '--') break

      const inlineMatch = /^(--resume|--conversation|--session|-r)=(.*)$/s.exec(val)
      if (inlineMatch) {
        const flag = inlineMatch[1] ?? ''
        const argVal = inlineMatch[2] ?? ''
        const strippable = flag === '-r' ? looksLikeSessionId(argVal) : true
        found.push({ flag, sessionId: argVal || null, strippable })
        if (strippable) keep[i] = false
        continue
      }

      if (SESSION_VALUE_FLAGS.has(val)) {
        const next = tokens[i + 1]
        const hasValue = isOptionValue(next)
        found.push({ flag: val, sessionId: hasValue ? next.value : null, strippable: true })
        keep[i] = false
        if (hasValue) {
          keep[i + 1] = false
          i++
        }
        continue
      }

      if (CONTINUE_FLAGS.has(val)) {
        found.push({ flag: val, sessionId: null, strippable: true })
        keep[i] = false
        continue
      }

      if (val === '-r') {
        const next = tokens[i + 1]
        const hasValue = isOptionValue(next)
        const strippable = hasValue && looksLikeSessionId(next.value)
        found.push({ flag: '-r', sessionId: hasValue ? next.value : null, strippable })
        if (strippable) {
          keep[i] = false
          keep[i + 1] = false
        }
        if (hasValue) i++
        continue
      }

      if (val === 'resume') {
        const next = tokens[i + 1]
        if (next && !next.quoted && (next.value === '--last' || next.value === '-c')) {
          found.push({ flag: 'resume', sessionId: null, strippable: true })
          keep[i] = false
          keep[i + 1] = false
          i++
          continue
        }
        const hasValue = isOptionValue(next)
        if (commandName === 'codex') {
          found.push({ flag: 'resume', sessionId: hasValue ? next.value : null, strippable: true })
          keep[i] = false
          if (hasValue) {
            keep[i + 1] = false
            i++
          }
        } else if (hasValue && looksLikeSessionId(next.value)) {
          found.push({ flag: 'resume', sessionId: next.value, strippable: true })
          keep[i] = false
          keep[i + 1] = false
          i++
        } else if (hasValue) {
          i++
        }
      }
    }
  }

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
