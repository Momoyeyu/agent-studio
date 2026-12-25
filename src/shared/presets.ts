import {
  normalizeExecutableName,
  skipCommandEnvPrefix,
  splitCommandLine,
  truncateAtSeparator,
  unwrapShellCommand,
} from './command-line.ts'
import { CLAUDE_NATIVE, CODEX_NATIVE, KIMI_NATIVE } from './native-capabilities.ts'
import type { CommandPreset, PermissionModeOption, PresetCapabilities } from './types.ts'

export {
  normalizeExecutableName,
  skipCommandEnvPrefix,
  splitCommandLine,
  truncateAtSeparator,
  unwrapShellCommand,
} from './command-line.ts'

const FALLBACK_PERMISSION_MODE: PermissionModeOption = { id: 'default', label: 'Default', args: [] }

export const DEFAULT_PERMISSION_MODES: PermissionModeOption[] = [FALLBACK_PERMISSION_MODE]

export const PUBLIC_CLI_CAPABILITIES: Record<string, PresetCapabilities> = {
  claude: {
    brand: 'claude',
    display_name: 'Claude Code',
    command: 'claude',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      { id: 'auto', label: 'Accept edits', args: ['--permission-mode', 'acceptEdits'] },
      { id: 'plan', label: 'Plan', args: ['--permission-mode', 'plan'] },
      { id: 'full-access', label: 'Bypass', args: ['--dangerously-skip-permissions'] },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['--permission-mode', 'acceptEdits'],
      full_access: ['--dangerously-skip-permissions'],
    },
    resume_args: (sessionId) => ['--resume', sessionId],
    session_capture: { kind: 'glob-newest', pattern: '~/.claude/projects/{cwd_slug}/*.jsonl' },
    prompt_ready: /(?:^|\n)\s*❯(?:[\s\u00a0]|$)/,
    paste_style: 'bracketed',
    interrupt: { busy_delivery: 'interrupt', stop_keys: ['\u001b'] },
    native: CLAUDE_NATIVE,
  },
  codex: {
    brand: 'codex',
    display_name: 'Codex',
    command: 'codex',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      {
        id: 'auto',
        label: 'Workspace write',
        args: ['--ask-for-approval', 'never', '--sandbox', 'workspace-write'],
      },
      {
        id: 'full-access',
        label: 'Full access',
        args: ['--dangerously-bypass-approvals-and-sandbox'],
      },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['--ask-for-approval', 'never', '--sandbox', 'workspace-write'],
      full_access: ['--dangerously-bypass-approvals-and-sandbox'],
    },
    resume_args: (sessionId) => ['resume', sessionId],
    session_capture: { kind: 'glob-newest', pattern: '~/.codex/sessions/**/*.jsonl' },
    prompt_ready: /(?:\?\s+for shortcuts|(?:^|\n)\s*›(?:[\s\u00a0]|$))/,
    paste_style: 'bracketed',
    interrupt: { busy_delivery: 'interrupt', stop_keys: ['\u001b'] },
    native: CODEX_NATIVE,
    // `-c` is a config override here, unlike Claude's `-c` (--continue).
    value_flags: ['-c', '--config'],
  },
  gemini: {
    brand: 'gemini',
    display_name: 'Gemini CLI',
    command: 'gemini',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      { id: 'auto', label: 'Auto edit', args: ['--approval-mode', 'auto_edit'] },
      { id: 'full-access', label: 'YOLO', args: ['--yolo'] },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['--approval-mode', 'auto_edit'],
      full_access: ['--yolo'],
    },
    resume_args: (sessionId) => ['--resume', sessionId],
    session_capture: { kind: 'glob-newest', pattern: '~/.gemini/tmp/*/chats/*.{json,jsonl}' },
    prompt_ready: /(?:Type your message|[│┃]\s*[>❯](?:[\s\u00a0]|$))/i,
    paste_style: 'plain',
    interrupt: { busy_delivery: 'interrupt', stop_keys: ['\u001b'] },
  },
  kimi: {
    brand: 'kimi',
    display_name: 'Kimi Code',
    command: 'kimi',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      { id: 'auto', label: 'Ask when needed (-y)', args: ['-y'] },
      { id: 'full-access', label: 'Never ask (--auto)', args: ['--auto'] },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['-y'],
      full_access: ['--auto'],
    },
    resume_args: (sessionId) => ['--session', sessionId],
    prompt_ready: /(?:[│┃]\s*>\s*[^│┃\n]*[│┃]|(?:^|\n)\s*(?:✨\s*)?[>❯›]\s*(?:$|\n\s*─{4,}))/,
    paste_style: 'bracketed',
    // Kimi Code queues Enter while busy by default; Ctrl-S steers into the running turn.
    interrupt: { busy_delivery: 'steer', steer_keys: '\u0013', stop_keys: ['\u001b'] },
    native: KIMI_NATIVE,
  },
  agy: {
    brand: 'agy',
    display_name: 'Antigravity CLI',
    command: 'agy',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      { id: 'accept-edits', label: 'Accept edits', args: ['--mode', 'accept-edits'] },
      { id: 'auto', label: 'Auto', args: ['--mode', 'auto'] },
      { id: 'plan', label: 'Plan', args: ['--mode', 'plan'] },
      { id: 'full-access', label: 'Bypass', args: ['--dangerously-skip-permissions'] },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['--mode', 'auto'],
      full_access: ['--dangerously-skip-permissions'],
    },
    resume_args: (sessionId) => ['--conversation', sessionId],
    session_capture: {
      kind: 'stdout-regex',
      pattern:
        '\\bResume with[^\\n]*?(?:\\r?\\n+\\s*|[\\s:]+)(?:\\S*agy\\s+)?--conversation[=:\\s]+([0-9a-fA-F-]{36})',
    },
    prompt_ready:
      /(?:(?:^|\n)\s*[>❯›](?:[\s\u00a0][^\n]*)?\n(?:\s*\n)?\s*(?:─{4,}|\?\s*for shortcuts)|\?\s+for shortcuts)/,
    paste_style: 'bracketed',
    interrupt: { busy_delivery: 'interrupt', stop_keys: ['\u001b'] },
  },
  opencode: {
    brand: 'opencode',
    display_name: 'OpenCode',
    command: 'opencode',
    permission_modes: [{ id: 'default', label: 'Default', args: [] }],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: [],
      full_access: [],
    },
    resume_args: (sessionId) => ['--session', sessionId],
    prompt_ready: /(?:Ask anything|ctrl\+p\s+commands)/i,
    paste_style: 'bracketed',
    // OpenCode needs two separated Esc writes (5s window) and allows up to 5s cooperative stop.
    interrupt: {
      busy_delivery: 'interrupt',
      stop_keys: ['\u001b', '\u001b'],
      stop_key_delay_ms: 250,
      stop_timeout_ms: 6000,
    },
  },
  qwen: {
    brand: 'qwen',
    display_name: 'Qwen Code',
    command: 'qwen',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      { id: 'auto', label: 'Auto edit', args: ['--approval-mode', 'auto_edit'] },
      { id: 'full-access', label: 'YOLO', args: ['--approval-mode', 'yolo'] },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['--approval-mode', 'auto_edit'],
      full_access: ['--approval-mode', 'yolo'],
    },
    resume_args: (sessionId) => ['--resume', sessionId],
    session_capture: { kind: 'glob-newest', pattern: '~/.qwen/projects/*/chats/*.jsonl' },
    prompt_ready: /(?:Type your message|[│┃]\s*[>❯](?:[\s\u00a0]|$))/i,
    paste_style: 'plain',
    // Qwen Code (>= 0.19.12) steers plain Enter mid-turn; Esc restores the cancelled prompt.
    interrupt: { busy_delivery: 'steer', steer_keys: '\r', stop_keys: ['\u001b'] },
  },
}

export const BUILTIN_PRESET_IDS = Object.keys(PUBLIC_CLI_CAPABILITIES)

export const permissionModesForPreset = (
  preset?: Pick<CommandPreset, 'id' | 'base_preset_id'> | null
): PermissionModeOption[] => {
  if (!preset) return DEFAULT_PERMISSION_MODES
  const rootId = preset.base_preset_id ?? preset.id
  return PUBLIC_CLI_CAPABILITIES[rootId]?.permission_modes ?? DEFAULT_PERMISSION_MODES
}

export const preferredPermissionMode = (modes: PermissionModeOption[]): PermissionModeOption =>
  modes.find((m) => m.id === 'auto') ?? modes[0] ?? FALLBACK_PERMISSION_MODE

/**
 * Format a compact, human-distinguishable session ID badge.
 * Strips common vendor prefixes like `session_` (Kimi 2.9+) and `ses_` (OpenCode)
 * so 8-char pills do not collapse to an identical prefix.
 */
export const formatShortSessionId = (sessionId: string, length = 8): string => {
  const trimmed = sessionId.trim()
  const stripped = trimmed.replace(/^(?:session[_-]|ses[_-])/i, '')
  return (stripped || trimmed).slice(0, length)
}

export const matchesExecutableToken = (
  actual: string | undefined,
  expected: string | undefined
): boolean => {
  if (!actual || !expected) return false
  if (actual === expected) return true
  const hasPath = (t: string) => /[\\/]/.test(t)
  const normPath = (t: string) => {
    const p = t.replace(/\\/g, '/').replace(/\/+$/, '')
    return /^[A-Za-z]:\//.test(p) || p.startsWith('//') ? p.toLowerCase() : p
  }
  if (hasPath(expected)) return hasPath(actual) && normPath(actual) === normPath(expected)
  const actualName = normalizeExecutableName(actual)
  const expectedName = normalizeExecutableName(expected)
  if (!actualName || actualName !== expectedName) return false
  return PUBLIC_CLI_CAPABILITIES[expectedName] ? !hasPath(actual) && actual === expected : true
}

const PACKAGE_FAMILY_BRAND: Record<string, string> = {
  'claude-code': 'claude',
  'gemini-cli': 'gemini',
  'qwen-code': 'qwen',
  'opencode-ai': 'opencode',
  'kimi-cli': 'kimi',
}

const stripPackageToBrand = (token: string): string | null => {
  let clean = token.trim()
  if (!clean) return null
  if (clean.startsWith('@')) {
    const slash = clean.indexOf('/')
    clean = slash === -1 ? clean.slice(1) : clean.slice(slash + 1)
  }
  const ver = clean.lastIndexOf('@')
  if (ver > 0) clean = clean.slice(0, ver)
  const norm = normalizeExecutableName(clean)
  if (!norm) return null
  return PACKAGE_FAMILY_BRAND[norm] ?? norm
}

const isShellExecutable = (name: string | null): boolean =>
  name !== null && /^(?:sh|bash|zsh|dash|ksh|login|cmd|powershell|pwsh)$/.test(name)

export const inferPresetFromStartupCommand = (
  presets: CommandPreset[],
  startupCommand: string
): { preset: CommandPreset | null; capabilities: PresetCapabilities | null; brand: string } => {
  const tokens = truncateAtSeparator(unwrapShellCommand(splitCommandLine(startupCommand.trim())))
  return inferPresetFromTokens(presets, tokens)
}

export const inferPresetFromTokens = (
  presets: CommandPreset[],
  tokens: string[]
): { preset: CommandPreset | null; capabilities: PresetCapabilities | null; brand: string } => {
  const effective = tokens.slice(skipCommandEnvPrefix(tokens))
  if (effective.length === 0) return { preset: null, capabilities: null, brand: 'custom' }
  const builtinMatch = (brand: string) => ({
    preset: presets.find((p) => p.id === brand) ?? null,
    capabilities: PUBLIC_CLI_CAPABILITIES[brand] ?? null,
    brand,
  })

  // 1. Check longest-prefix match against registered custom presets / aliases first
  const customPresets = [...presets]
    .filter((p) => !p.is_builtin)
    .sort((a, b) => 1 + b.args.length - (1 + a.args.length))
  for (const preset of customPresets) {
    const prefix = [preset.command, ...preset.args]
    if (
      prefix.length > 0 &&
      effective.length >= prefix.length &&
      prefix.every((tok, idx) =>
        idx === 0 ? matchesExecutableToken(effective[idx], tok) : effective[idx] === tok
      )
    ) {
      const rootId = preset.base_preset_id ?? preset.id
      const caps = PUBLIC_CLI_CAPABILITIES[rootId] ?? null
      return { preset, capabilities: caps, brand: caps?.brand ?? preset.id }
    }
  }

  // 2. Check executable or package/wrapper tokens against built-in CLIs
  const runners = new Set(['npx', 'npm', 'pnpm', 'yarn', 'bunx', 'uvx', 'node', 'exec'])
  const firstNorm = normalizeExecutableName(effective[0])
  if (firstNorm && PUBLIC_CLI_CAPABILITIES[firstNorm]) return builtinMatch(firstNorm)

  // Scan up to the first few non-flag tokens (handles `npx @anthropic-ai/claude-code`, `wrapper codex ...`)
  const scanLimit = firstNorm && runners.has(firstNorm) ? 5 : 3
  for (let i = 1; i < Math.min(effective.length, scanLimit); i++) {
    const tok = effective[i] ?? ''
    if (!tok || tok.startsWith('-')) continue
    const candidate = stripPackageToBrand(tok)
    if (candidate && PUBLIC_CLI_CAPABILITIES[candidate]) return builtinMatch(candidate)
  }

  const fallbackBrand = isShellExecutable(firstNorm) ? 'custom' : (firstNorm ?? 'custom')
  return { preset: null, capabilities: null, brand: fallbackBrand }
}

export type PresetLink = Pick<CommandPreset, 'id' | 'base_preset_id'>

export interface NodeBrandFallback {
  /** `base_preset_id` recorded on the node's most recent session segment. */
  segmentBasePresetId?: string | null
  startupCommand?: string | null
}

const walkAliasRoot = (presets: readonly PresetLink[], presetId: string): string | null => {
  let current: PresetLink | undefined = presets.find((preset) => preset.id === presetId)
  if (!current) return null
  for (let depth = 0; current?.base_preset_id && depth < 8; depth += 1) {
    const baseId: string = current.base_preset_id
    current = presets.find((preset) => preset.id === baseId) ?? { id: baseId, base_preset_id: null }
  }
  return current?.id ?? null
}

const builtinBrandOf = (id: string | null | undefined): string | null => {
  const trimmed = id?.trim()
  return trimmed && PUBLIC_CLI_CAPABILITIES[trimmed] ? trimmed : null
}

/**
 * Resolves a node's public CLI brand even after its alias row was deleted from `command_presets`:
 * alias inheritance -> builtin `preset_id` -> latest session segment's `base_preset_id` ->
 * `startup_command` inference. Returns the raw `presetId` when nothing matches.
 */
export const resolvePresetFallbackBrand = (
  presets: readonly PresetLink[],
  presetId: string,
  fallback: NodeBrandFallback = {}
): string => {
  const chained = walkAliasRoot(presets, presetId)
  if (chained) return chained
  const direct = builtinBrandOf(presetId)
  if (direct) return direct
  const fromSegment =
    walkAliasRoot(presets, fallback.segmentBasePresetId ?? '') ??
    builtinBrandOf(fallback.segmentBasePresetId)
  if (fromSegment) return fromSegment
  const startupCommand = fallback.startupCommand?.trim()
  if (startupCommand) {
    const inferred = inferPresetFromStartupCommand([], startupCommand)
    if (inferred.capabilities) return inferred.capabilities.brand
  }
  return presetId
}
