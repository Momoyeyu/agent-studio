import type { NodeInteractionState } from './types.ts'

/** Launch settings a node keeps across restarts, handoffs and one-step returns. */
export interface NativeLaunchOptions {
  /** Reasoning effort applied on every launch; `null` leaves the CLI's own default. */
  effort?: string | null
  /** Explicit swarm switch; `null` leaves the preset environment untouched. */
  swarm?: boolean | null
}

/** Public-CLI controls, declared as data in the capability table. */
export interface NativeCapabilities {
  /** Per-launch effort option: `--effort <level>` or a `--config <key>=<level>` override. */
  effort?: { flag: string; key?: string; aliases?: string[] }
  /** Launch environment for an explicit swarm choice. */
  swarm?: { on: Record<string, string>; off: Record<string, string> }
  /** Model flag spellings a preset may already contain, replaced by an intentional node model. */
  model_aliases?: string[]
  /** Config-override spelling of the model (Codex `-c model=…`), replaced by an explicit node model. */
  model_config?: { flag: string; key: string; aliases?: string[] }
  /** How an unrecognized slash command is handled: rejected by the CLI or sent as a prompt. */
  unknown_command: 'rejected' | 'prompt'
  /**
   * Commands known for this CLI: discovery context and verified names, never a full allowlist.
   * `arguments` pins the exact tails a command accepts when any other tail would become a prompt.
   */
  commands?: Array<{
    name: string
    argument_hint?: string
    arguments?: string[]
    description: string
  }>
  /** Commands whose interactive use may save a user default. Requires an explicit acknowledgement. */
  persistent_commands?: Array<{ name: string; effect: string }>
}

export const NATIVE_COMMAND_MAX_BYTES = 512
const COMMAND_NAME_RE = /^\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
// Control characters (C0, DEL, C1) and Unicode line separators never reach a CLI composer.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects.
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/** Splits one slash-command line into its name and the verbatim argument tail, or `null`. */
export const parseNativeCommandLine = (line: string): { name: string; tail: string } | null => {
  if (!line || line !== line.trim() || UNSAFE_TEXT_RE.test(line)) return null
  if (new TextEncoder().encode(line).length > NATIVE_COMMAND_MAX_BYTES) return null
  const space = line.indexOf(' ')
  const name = space === -1 ? line : line.slice(0, space)
  if (!COMMAND_NAME_RE.test(name)) return null
  return { name, tail: space === -1 ? '' : line.slice(space + 1) }
}

const LAUNCH_VALUE_RE = /^[a-z][a-z0-9_-]{0,31}$/

/** Effort values are single safe tokens; the CLI-specific level list is checked separately. */
export const isNativeLaunchValue = (value: string): boolean => LAUNCH_VALUE_RE.test(value)

export type NativeCommandStatus = 'blocked' | 'rejected' | 'sent' | 'awaiting_input' | 'applied'

/** Outcomes returned with `status: 'blocked'`; nothing reached the CLI. */
export const NATIVE_COMMAND_BLOCKS = [
  'not_running',
  'custom_command',
  'unsupported',
  'dialog_pending',
  'busy',
  'draft_pending',
  'queued',
  'stale',
  'unverified_command',
  'persistence_unacknowledged',
] as const

export type NativeCommandBlock = (typeof NATIVE_COMMAND_BLOCKS)[number]

/** Request errors thrown as `StudioRpcError` with `native_command.<reason>`. */
export type NativeCommandError = 'permission' | 'invalid_line' | 'not_found'
export const NATIVE_COMMAND_ERROR_PREFIX = 'native_command.'

export interface NativeCommandInput {
  task_id: string
  target: string
  line: string
  /** Confirms a command that may save a user default (see `persistent_commands`). */
  allow_persistent?: boolean
}

export interface NativeCommandResult {
  node_id: string
  /** Command name only; arguments are never echoed back or into team messages. */
  command: string
  status: NativeCommandStatus
  reason: NativeCommandBlock | string | null
  /** Bounded screen lines observed after the attempt, the only basis for the status. */
  evidence: string[]
  interaction: NodeInteractionState | null
  /** Effects the CLI reported, e.g. a setting saved as the user's default. */
  side_effects: string[]
}

export type NativeCommandOrigin = 'capability' | 'help' | 'observed'

export interface NativeCommandInfo {
  name: string
  argument_hint: string | null
  description: string | null
  origin: NativeCommandOrigin
  /** Set when interactive use may persist a user default. */
  persistence: string | null
}

export interface NativeLaunchControl {
  /** Exact launch spelling, e.g. `--effort <level>` or `--config model_reasoning_effort=<level>`. */
  syntax: string
  /** Accepted values when a trustworthy source listed them; `null` when unverified. */
  values: string[] | null
  source: 'capability' | 'help' | 'catalog'
}

export interface NativeCatalog {
  node_id: string
  brand: string
  /** Current node launch settings. */
  launch_state: { model: string | null; effort: string | null; swarm: boolean | null }
  launch: {
    model: NativeLaunchControl | null
    effort: NativeLaunchControl | null
    swarm: NativeLaunchControl | null
  }
  commands: NativeCommandInfo[]
  /** Per-model effort levels from a verified read-only source. */
  models: Array<{ id: string; effort_levels: string[] }> | null
  unknown_command: 'rejected' | 'prompt' | 'unknown'
  /** Sources that could not be read, with the reason. */
  unavailable: Array<{ what: string; reason: string }>
  observed_at: number
}

export interface NativeCatalogInput {
  task_id: string
  target: string
  /** Re-read side-process sources instead of the cached catalog. */
  refresh?: boolean
  /** Explicit live palette observation; changes the CLI screen briefly and follows command guards. */
  observe?: boolean
}
