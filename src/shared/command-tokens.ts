export interface CommandToken {
  raw: string
  value: string
  quoted: boolean
}

const readTokenBody = (
  input: string,
  start: number
): { end: number; value: string; quoted: boolean } => {
  let i = start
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
  return { end: i, value, quoted }
}

export const tokenizePreservingQuotes = (input: string): CommandToken[] => {
  const tokens: CommandToken[] = []
  let i = 0
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i] ?? '')) i++
    if (i >= input.length) break
    const { end, value, quoted } = readTokenBody(input, i)
    tokens.push({ raw: input.slice(i, end), value, quoted })
    i = end
  }
  return tokens
}

export const isWrappedInOuterQuotes = (raw: string): boolean => {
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

export const hasBalancedQuotes = (input: string): boolean => {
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

export const quoteCommandArg = (value: string): string =>
  /[\s"']/.test(value) ? `"${value.replace(/(["\\])/g, '\\$1')}"` : value
