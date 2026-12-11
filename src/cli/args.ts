import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type { PermissionMode } from '../shared/types.ts'

const KNOWN_MODES = [
  ...new Set(
    Object.values(PUBLIC_CLI_CAPABILITIES).flatMap((caps) =>
      caps.permission_modes.map((opt) => opt.id)
    )
  ),
]

const BOOLEAN_FLAGS = new Set([
  'json',
  'stdin',
  'user',
  'interrupt',
  'recursive',
  'no-start',
  'no-enter',
  'no-handoff',
  'help',
  'h',
])

const SHORT_FLAGS: Record<string, string> = {
  n: 'name',
  m: 'model',
  l: 'lines',
  p: 'parent',
  h: 'help',
}

export type Flags = Record<string, string | boolean>

export interface ParsedArgs {
  command: string
  positional: string[]
  flags: Flags
}

export interface CliContext extends ParsedArgs {
  out: (data: unknown, human: () => void) => void
}

export type CommandHandler = (ctx: CliContext) => Promise<void>

export const parseArgs = (argv: string[]): ParsedArgs => {
  const [rawFirst = 'help', ...rawRest] = argv
  const isFlagOnly = rawFirst.startsWith('-')
  const command = isFlagOnly ? 'help' : rawFirst
  const rest = isFlagOnly ? argv : rawRest
  const positional: string[] = []
  const flags: Flags = {}
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] ?? ''
    if (token === '--') {
      positional.push(...rest.slice(i + 1))
      break
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1)
        continue
      }
      const name = token.slice(2)
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true
        continue
      }
      const next = rest[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = next
        i++
      } else {
        flags[name] = true
      }
      continue
    }
    const shortName =
      token.startsWith('-') && token.length === 2 ? SHORT_FLAGS[token[1] ?? ''] : undefined
    if (shortName) {
      if (BOOLEAN_FLAGS.has(shortName)) {
        flags[shortName] = true
      } else {
        i++
        flags[shortName] = rest[i] ?? ''
      }
      continue
    }
    positional.push(token)
  }
  return { command, positional, flags }
}

export const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

export const requireMessage = async (positional: string[], flags: Flags): Promise<string> => {
  if (flags.stdin === true) return readStdin()
  const joined = positional.join(' ').trim()
  if (joined) return joined
  if (!process.stdin.isTTY) {
    const piped = await readStdin()
    if (piped) return piped
  }
  throw new Error('Message body is required (pass text or use --stdin)')
}

export const rpc = async <T = unknown>(
  method: string,
  body: Record<string, unknown> = {}
): Promise<T> => {
  const baseUrl = process.env.AGENT_STUDIO_URL
  const token = process.env.AGENT_STUDIO_TOKEN
  if (!baseUrl || !token) {
    throw new Error(
      'Not inside an Agent Studio session (AGENT_STUDIO_URL / AGENT_STUDIO_TOKEN are unset)'
    )
  }
  const res = await fetch(`${baseUrl}/rpc/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
  const payload = (await res.json()) as { ok: boolean; data?: T; error?: string }
  if (!res.ok || !payload.ok) {
    throw new Error(payload.error ?? `Request failed (${res.status})`)
  }
  return payload.data as T
}

export const parseMode = (flags: Flags): PermissionMode | undefined => {
  const mode = flags.mode ? String(flags.mode) : undefined
  if (mode && !KNOWN_MODES.includes(mode)) {
    throw new Error(`Invalid --mode "${mode}" (expected ${KNOWN_MODES.join(' | ')})`)
  }
  return mode as PermissionMode | undefined
}

export const parseDelayMs = (flags: Flags): number | undefined => {
  if (flags.delay === undefined) return undefined
  const value = Number(flags.delay)
  if (!Number.isFinite(value)) throw new Error('--delay must be a finite number (milliseconds)')
  return value
}

export const splitKeyList = (items: string[]): string[] =>
  items
    .flatMap((item) => item.split(','))
    .map((item) => item.trim())
    .filter(Boolean)
