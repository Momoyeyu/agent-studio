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
  'worktree',
  'root',
  'refresh',
  'observe',
  'allow-persistent',
  'swarm',
  'no-swarm',
  'help',
  'h',
])

// Arguments of these commands end at the first `/` token: from there on, every token belongs to
// one verbatim native command line, so `--reasoning=xhigh` is never read as a Studio flag.
const RAW_TAIL_COMMANDS = new Set(['command'])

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
  /** Sets a non-default process exit code (errors already exit with 1). */
  exit?: (code: number) => void
}

export type CommandHandler = (ctx: CliContext) => Promise<void>

const readLongFlag = (token: string, rest: string[], index: number, flags: Flags): number => {
  const eq = token.indexOf('=')
  if (eq !== -1) {
    flags[token.slice(2, eq)] = token.slice(eq + 1)
    return index
  }
  const name = token.slice(2)
  const next = rest[index + 1]
  if (!BOOLEAN_FLAGS.has(name) && next !== undefined && !next.startsWith('--')) {
    flags[name] = next
    return index + 1
  }
  flags[name] = true
  return index
}

const readShortFlag = (
  token: string,
  rest: string[],
  index: number,
  flags: Flags
): number | null => {
  const name = token.length === 2 ? SHORT_FLAGS[token[1] ?? ''] : undefined
  if (!name) return null
  if (BOOLEAN_FLAGS.has(name)) {
    flags[name] = true
    return index
  }
  flags[name] = rest[index + 1] ?? ''
  return index + 1
}

export const parseArgs = (argv: string[]): ParsedArgs => {
  const [rawFirst = 'help', ...rawRest] = argv
  const isFlagOnly = rawFirst.startsWith('-')
  const command = isFlagOnly ? 'help' : rawFirst
  const rest = isFlagOnly ? argv : rawRest
  const positional: string[] = []
  const flags: Flags = {}
  const rawTail = RAW_TAIL_COMMANDS.has(command)
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] ?? ''
    if (token === '--') {
      positional.push(...rest.slice(i + 1))
      break
    }
    if (rawTail && token.startsWith('/')) {
      positional.push(...rest.slice(i))
      break
    }
    if (token.startsWith('--')) {
      i = readLongFlag(token, rest, i, flags)
      continue
    }
    if (token.startsWith('-')) {
      const nextIndex = readShortFlag(token, rest, i, flags)
      if (nextIndex !== null) {
        i = nextIndex
        continue
      }
    }
    positional.push(token)
  }
  return { command, positional, flags }
}

export const requireTarget = (target: string | boolean | undefined, usage: string): string => {
  const value = target === undefined || target === false ? '' : String(target)
  if (!value) throw new Error(usage)
  return value
}

const readStdinText = async (): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

export const readStdin = async (): Promise<string> => (await readStdinText()).trim()

/** Exact stdin text; only one trailing newline (LF or CRLF) is removed. */
export const readStdinExact = async (): Promise<string> =>
  (await readStdinText()).replace(/\r?\n$/, '')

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

export const parseMode = (flags: Flags): PermissionMode | undefined => {
  const mode = flags.mode ? String(flags.mode) : undefined
  if (mode && !KNOWN_MODES.includes(mode)) {
    throw new Error(`Invalid --mode "${mode}" (expected ${KNOWN_MODES.join(' | ')})`)
  }
  return mode as PermissionMode | undefined
}

/** `--effort <level|default>` and `--swarm` / `--no-swarm`; omitted options stay absent (inherited), and `default` clears effort (`null`). */
export const parseLaunchOptions = (flags: Flags): { effort?: string | null; swarm?: boolean } => {
  for (const name of ['swarm', 'no-swarm']) {
    if (flags[name] !== undefined && flags[name] !== true) {
      throw new Error(`--${name} takes no value (use --swarm or --no-swarm)`)
    }
  }
  if (flags.swarm === true && flags['no-swarm'] === true) {
    throw new Error('--swarm cannot be combined with --no-swarm')
  }
  const options: { effort?: string | null; swarm?: boolean } = {}
  if (flags.effort !== undefined) {
    if (typeof flags.effort !== 'string' || !flags.effort.trim()) {
      throw new Error('--effort requires a level (e.g. --effort max)')
    }
    const effort = flags.effort.trim()
    options.effort = effort === 'default' ? null : effort
  }
  if (flags.swarm === true) options.swarm = true
  if (flags['no-swarm'] === true) options.swarm = false
  return options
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
