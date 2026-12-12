export interface TomlTable {
  [key: string]: TomlValue
}

export type TomlValue = string | TomlValue[] | TomlTable | null

export interface TomlEntry {
  section: string[]
  keyPath: string[]
  value: TomlValue
}

const stripTomlComment = (line: string): string => {
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? ''
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote === '"') {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') return line.slice(0, i)
  }
  return line
}

const splitTomlPath = (raw: string): string[] => {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  for (const ch of raw) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote === '"') {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '.') {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current.trim())
  return parts.filter(Boolean)
}

const tomlDelimiterDelta = (text: string): number => {
  let delta = 0
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ''
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote === '"') {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '[' || ch === '{') delta++
    else if (ch === ']' || ch === '}') delta--
  }
  return delta
}

const splitTomlTopLevel = (input: string, separator: ',' | '='): string[] => {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let depth = 0
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? ''
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote === '"') {
      current += ch
      escaped = true
      continue
    }
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') depth--
    if (ch === separator && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

const parseTomlValue = (raw: string): TomlValue => {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const value: unknown = JSON.parse(trimmed)
      return typeof value === 'string' ? value : trimmed.slice(1, -1)
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1)
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1)
    const items: TomlValue[] = []
    for (const part of splitTomlTopLevel(inner, ',')) {
      if (!part.trim()) continue
      const parsed = parseTomlValue(part)
      if (parsed !== null) items.push(parsed)
    }
    return items
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1)
    const table: TomlTable = {}
    for (const part of splitTomlTopLevel(inner, ',')) {
      if (!part.trim()) continue
      const [rawKey, ...rest] = splitTomlTopLevel(part, '=')
      if (!rawKey || rest.length === 0) continue
      const keyPath = splitTomlPath(rawKey)
      const key = keyPath.at(-1)
      if (!key) continue
      table[key] = parseTomlValue(rest.join('='))
    }
    return table
  }
  return null
}

export const parseTomlEntries = (raw: string): TomlEntry[] => {
  const entries: TomlEntry[] = []
  const lines = raw.split(/\r?\n/)
  let section: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i] ?? '').trim()
    if (!line) continue
    if (line.startsWith('[')) {
      const isArray = line.startsWith('[[')
      const closer = isArray ? ']]' : ']'
      if (line.endsWith(closer)) {
        section = splitTomlPath(line.slice(isArray ? 2 : 1, isArray ? -2 : -1))
      }
      continue
    }
    const [rawKey, ...rest] = splitTomlTopLevel(line, '=')
    if (!rawKey || rest.length === 0) continue
    const keyPath = splitTomlPath(rawKey)
    if (keyPath.length === 0) continue
    let rawValue = rest.join('=')
    let depth = tomlDelimiterDelta(rawValue)
    while (depth > 0 && i + 1 < lines.length) {
      i++
      const nextLine = stripTomlComment(lines[i] ?? '')
      rawValue += `\n${nextLine}`
      depth += tomlDelimiterDelta(nextLine)
    }
    entries.push({ section, keyPath, value: parseTomlValue(rawValue) })
  }
  return entries
}
