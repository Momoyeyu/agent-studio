const COMMAND_SEPARATORS = new Set(['&&', '||', ';', '|', '\n'])
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'login'])
const WINDOWS_SHELLS = new Set(['cmd'])
const POWERSHELLS = new Set(['powershell', 'pwsh'])

export const splitCommandLine = (input: string): string[] => {
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: '"' | "'" | null = null
  const text = input.trim()

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ''
    const next = text[i + 1]

    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }

    if (ch === '\\') {
      const afterNext = text[i + 2]
      // Preserve Windows UNC prefixes (\\server\share, \\wsl$\...). Outside quotes, only escape
      // whitespace, quotes, and backslashes so unquoted paths like C:\Users\foo keep backslashes.
      if (current === '' && next === '\\' && afterNext && !/[\s\\]/.test(afterNext)) {
        current += '\\\\'
        hasToken = true
        i++
      } else if (
        next !== undefined &&
        (quote === '"'
          ? next === '"' || next === '\\'
          : /\s/.test(next) || next === '"' || next === "'" || next === '\\')
      ) {
        current += next
        hasToken = true
        i++
      } else {
        current += ch
        hasToken = true
      }
      continue
    }

    if (quote === '"') {
      if (ch === '"') quote = null
      else current += ch
      continue
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  return tokens
}

export const normalizeExecutableName = (token: string | undefined): string | null => {
  if (!token) return null
  const segment = token.replace(/^.*[\\/]/, '')
  if (!segment) return null
  return segment.toLowerCase().replace(/\.(cmd|bat|exe|ps1)$/u, '')
}

// Skip leading `env` options (`-u NAME`, `-i`, `-0`, ...) and `KEY=VALUE` assignments so
// `env -u FOO BAR=2 <wrapper> claude` resolves `<wrapper>` instead of treating `-u` as the executable.
export const skipCommandEnvPrefix = (
  tokens: string[],
  inlineEnv?: Record<string, string>
): number => {
  let start = 0
  let inEnvCommand = false
  while (start < tokens.length) {
    const tok = tokens[start] ?? ''
    if (tok === 'env' || normalizeExecutableName(tok) === 'env') {
      inEnvCommand = true
      start++
      continue
    }
    const eq = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tok)
    if (eq?.[1]) {
      if (inlineEnv) inlineEnv[eq[1]] = eq[2] ?? ''
      start++
      continue
    }
    if (!inEnvCommand) break
    if (tok === '--') {
      start++
      break
    }
    if (tok === '-u' || tok === '--unset') {
      const name = tokens[start + 1]
      if (inlineEnv && name) delete inlineEnv[name]
      start += 2
      continue
    }
    if (tok.startsWith('--unset=')) {
      if (inlineEnv) delete inlineEnv[tok.slice('--unset='.length)]
      start++
      continue
    }
    if (/^(?:-[i0]+|--ignore-environment|--null)$/.test(tok)) {
      start++
      continue
    }
    break
  }
  return start
}

export const truncateAtSeparator = (tokens: string[]): string[] => {
  const out: string[] = []
  for (const tok of tokens) {
    if (COMMAND_SEPARATORS.has(tok) || tok === '|&') break
    out.push(tok)
  }
  return out
}

export const unwrapShellCommand = (tokens: string[], depth = 0): string[] => {
  if (depth > 3 || tokens.length === 0) return []
  const inlineEnv: Record<string, string> = {}
  const envEnd = skipCommandEnvPrefix(tokens, inlineEnv)
  const rest = tokens.slice(envEnd)
  const shell = normalizeExecutableName(rest[0]) ?? ''
  let script: string | null = null

  if (POSIX_SHELLS.has(shell)) {
    for (let i = 1; i < rest.length; i++) {
      const tok = rest[i] ?? ''
      if (tok === '--' || !tok.startsWith('-')) break
      if (tok === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok)) {
        script = rest[i + 1] ?? null
        break
      }
    }
  } else if (WINDOWS_SHELLS.has(shell)) {
    for (let i = 1; i < rest.length; i++) {
      const tok = (rest[i] ?? '').toLowerCase()
      if (tok === '/c' || tok === '/k') {
        const raw = rest.slice(i + 1).join(' ')
        script =
          raw.startsWith('""') && raw.endsWith('"') && raw.length >= 4 ? raw.slice(1, -1) : raw
        break
      }
    }
  } else if (POWERSHELLS.has(shell)) {
    for (let i = 1; i < rest.length; i++) {
      const tok = (rest[i] ?? '').toLowerCase()
      if (tok === '-command' || tok === '-c') {
        script = rest.slice(i + 1).join(' ')
        break
      }
    }
  }

  const envTokens = Object.entries(inlineEnv).map(([k, v]) => `${k}=${v}`)
  if (script === null) return [...envTokens, ...truncateAtSeparator(rest)]
  const scriptTokens = splitCommandLine(script)
  if (POWERSHELLS.has(shell) && scriptTokens[0] === '&') scriptTokens.shift()
  const inner = unwrapShellCommand(scriptTokens, depth + 1)
  return [...envTokens, ...inner]
}
