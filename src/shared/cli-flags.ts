import {
  inferPresetFromTokens,
  matchesExecutableToken,
  normalizeExecutableName,
  PUBLIC_CLI_CAPABILITIES,
  skipCommandEnvPrefix,
  splitCommandLine,
  truncateAtSeparator,
  unwrapShellCommand,
} from './presets.ts'
import type { AgentNode, CommandPreset, PermissionMode } from './types.ts'

export interface ParsedCliOptions {
  model: string | null
  mode: PermissionMode | null
  profile: string | null
  inlineEnv: Record<string, string>
  args: string[]
}

const RUNNERS = new Set(['npx', 'npm', 'pnpm', 'yarn', 'bunx', 'uvx', 'node', 'exec'])
const RUNNER_FLAGS_WITH_VALUE = new Set([
  '-p',
  '--package',
  '-c',
  '--call',
  '--config',
  '--registry',
])

interface FlagOccurrence {
  flag: string
  value: string | null
  index: number
}

const stripOuterQuotes = (value: string): string => {
  const quote = value[0]
  return value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)
    ? value.slice(1, -1)
    : value
}

const normalizeShortFlag = (flag: string, brand: string): string => {
  if (brand === 'codex') {
    if (flag === '-a') return '--ask-for-approval'
    if (flag === '-s') return '--sandbox'
  }
  if ((brand === 'gemini' || brand === 'qwen') && flag === '-y') return '--yolo'
  return flag
}

const collectFlags = (args: readonly string[], brand: string): FlagOccurrence[] => {
  const flags: FlagOccurrence[] = []
  for (let i = 0; i < args.length; i++) {
    const raw = args[i] ?? ''
    if (raw === '--') break
    if (!raw.startsWith('-') || raw === '-') continue
    const eq = raw.indexOf('=')
    const flag = normalizeShortFlag(eq === -1 ? raw : raw.slice(0, eq), brand)
    let value: string | null = eq === -1 ? null : raw.slice(eq + 1)
    if (value === null) {
      const next = args[i + 1]
      if (next !== undefined && next !== '--' && !next.startsWith('-')) {
        value = next
        i++
      }
    }
    flags.push({ flag, value, index: i })
  }
  return flags
}

const lastFlagValue = (
  flags: readonly FlagOccurrence[],
  names: readonly string[]
): FlagOccurrence | null => flags.findLast((item) => names.includes(item.flag)) ?? null

const extractModelFromFlags = (flags: readonly FlagOccurrence[], brand: string): string | null => {
  const direct = lastFlagValue(flags, ['--model', '-m'])
  if (direct?.value?.trim()) return stripOuterQuotes(direct.value.trim())
  if (brand !== 'codex') return null
  let fromConfig: string | null = null
  for (const item of flags) {
    if (item.flag !== '-c' && item.flag !== '--config') continue
    const val = /^model\s*=\s*(.+)$/s.exec(item.value ?? '')?.[1]?.trim()
    if (val) fromConfig = stripOuterQuotes(val)
  }
  return fromConfig
}

const extractProfileFromFlags = (flags: readonly FlagOccurrence[]): string | null =>
  lastFlagValue(flags, ['--profile'])?.value?.trim() || null

export const extractModelFromArgs = (args: readonly string[], brand = ''): string | null =>
  extractModelFromFlags(collectFlags(args, brand), brand)

export const extractProfileFromArgs = (args: readonly string[], brand = ''): string | null =>
  extractProfileFromFlags(collectFlags(args, brand))

const COMMON_MODE_VALUES: Record<string, PermissionMode> = { plan: 'plan', default: 'default' }
const MODE_FLAG_VALUES: Record<string, Record<string, PermissionMode>> = {
  '--permission-mode': {
    ...COMMON_MODE_VALUES,
    acceptEdits: 'auto',
    bypassPermissions: 'full-access',
  },
  '--approval-mode': {
    ...COMMON_MODE_VALUES,
    auto_edit: 'auto',
    yolo: 'full-access',
  },
  '--mode': {
    ...COMMON_MODE_VALUES,
    auto: 'auto',
    'accept-edits': 'accept-edits',
    acceptEdits: 'accept-edits',
    bypass: 'full-access',
    'bypass-permissions': 'full-access',
    bypassPermissions: 'full-access',
  },
}

const mapModeValue = (
  flag: string,
  rawValue: string | null,
  brand: string
): PermissionMode | null => {
  const value = rawValue?.trim()
  if (!value) return null
  if (flag === '--permission-mode' && value === 'acceptEdits' && brand === 'agy') {
    return 'accept-edits'
  }
  if (
    flag === '--mode' &&
    (value === 'accept-edits' || value === 'acceptEdits') &&
    brand === 'claude'
  ) {
    return 'auto'
  }
  if (flag === '--sandbox') {
    return brand === 'codex' && value === 'danger-full-access' ? 'full-access' : null
  }
  return MODE_FLAG_VALUES[flag]?.[value] ?? null
}

const matchBareModeFlag = (flag: string, brand: string): PermissionMode | null => {
  if (
    flag === '--dangerously-skip-permissions' ||
    flag === '--dangerously-bypass-approvals-and-sandbox' ||
    flag === '--yolo'
  ) {
    return 'full-access'
  }
  if (flag === '-y') return brand === 'kimi' ? 'auto' : 'full-access'
  if (flag === '--auto' || (flag === '--full-auto' && brand === 'codex')) return 'auto'
  return null
}

const lastMatchingIndex = (flags: readonly FlagOccurrence[], required: FlagOccurrence): number =>
  flags.findLast(
    (item) =>
      item.flag === required.flag && (required.value === null || item.value === required.value)
  )?.index ?? -1

// Multi-flag capability modes (e.g. Codex `--ask-for-approval never --sandbox workspace-write`)
// match regardless of argument order; the latest required flag determines precedence.
const matchCapabilityModes = (
  flags: readonly FlagOccurrence[],
  brand: string
): { mode: PermissionMode; index: number }[] => {
  const matches: { mode: PermissionMode; index: number }[] = []
  for (const opt of PUBLIC_CLI_CAPABILITIES[brand]?.permission_modes ?? []) {
    if (opt.id === 'default' || opt.args.length === 0) continue
    const indices = collectFlags(opt.args, brand).map((req) => lastMatchingIndex(flags, req))
    if (indices.every((idx) => idx >= 0)) {
      matches.push({ mode: opt.id, index: Math.max(...indices) })
    }
  }
  return matches
}

const inferModeFromFlags = (
  flags: readonly FlagOccurrence[],
  brand: string
): PermissionMode | null => {
  const supported = new Set(
    (PUBLIC_CLI_CAPABILITIES[brand]?.permission_modes ?? []).map((opt) => opt.id)
  )
  let bestMode: PermissionMode | null = null
  let bestIndex = -1
  const consider = (mode: PermissionMode | null, index: number) => {
    if (!mode || (mode !== 'default' && !supported.has(mode))) return
    if (!bestMode || index >= bestIndex) {
      bestMode = mode
      bestIndex = index
    }
  }

  for (const item of flags) {
    consider(
      matchBareModeFlag(item.flag, brand) ?? mapModeValue(item.flag, item.value, brand),
      item.index
    )
  }
  for (const { mode, index } of matchCapabilityModes(flags, brand)) {
    consider(mode, index)
  }
  return bestMode
}

export const inferModeFromArgs = (args: readonly string[], brand: string): PermissionMode | null =>
  inferModeFromFlags(collectFlags(args, brand), brand)

const sliceAfterExecutable = (
  tokens: readonly string[],
  brand: string,
  matchedPreset: CommandPreset | null
): string[] => {
  if (tokens.length === 0) return []
  if (matchedPreset && !matchedPreset.is_builtin) {
    const prefix = [matchedPreset.command, ...matchedPreset.args]
    if (
      tokens.length >= prefix.length &&
      prefix.every((tok, idx) =>
        idx === 0 ? matchesExecutableToken(tokens[idx], tok) : tokens[idx] === tok
      )
    ) {
      return [...matchedPreset.args, ...tokens.slice(prefix.length)]
    }
  }

  const firstNorm = normalizeExecutableName(tokens[0]) ?? ''
  if (RUNNERS.has(firstNorm)) {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i] ?? ''
      if (tok === '--') break
      if (RUNNER_FLAGS_WITH_VALUE.has(tok)) {
        i++
        continue
      }
      if (tok.startsWith('-')) continue
      return tokens.slice(i + 1)
    }
    return tokens.slice(1)
  }

  const matchesBrand = (tok: string | undefined): boolean => {
    const norm = normalizeExecutableName(tok)
    if (!norm) return false
    return norm === brand || Boolean(PUBLIC_CLI_CAPABILITIES[norm])
  }
  if (matchesBrand(tokens[0])) return tokens.slice(1)
  for (let i = 1; i < Math.min(tokens.length, 4); i++) {
    const tok = tokens[i]
    if (!tok || tok.startsWith('-')) continue
    if (matchesBrand(tok)) return tokens.slice(i + 1)
  }
  return tokens.slice(1)
}

export const tokenizeStartupCommand = (command: string): string[] =>
  truncateAtSeparator(unwrapShellCommand(splitCommandLine(command), 0))

export const parseCliTokens = (
  unwrapped: string[],
  brand: string,
  matchedPreset: CommandPreset | null
): ParsedCliOptions => {
  const inlineEnv: Record<string, string> = {}
  const start = skipCommandEnvPrefix(unwrapped, inlineEnv)
  const args = sliceAfterExecutable(
    truncateAtSeparator(unwrapped.slice(start)),
    brand,
    matchedPreset
  )
  const flags = collectFlags(args, brand)
  return {
    model: extractModelFromFlags(flags, brand),
    mode: inferModeFromFlags(flags, brand),
    profile: extractProfileFromFlags(flags),
    inlineEnv,
    args,
  }
}

export const parseCliCommand = (
  command: string | null | undefined,
  brand: string,
  matchedPreset: CommandPreset | null = null
): ParsedCliOptions => {
  const trimmed = command?.trim() ?? ''
  if (!trimmed) return { model: null, mode: null, profile: null, inlineEnv: {}, args: [] }
  return parseCliTokens(tokenizeStartupCommand(trimmed), brand, matchedPreset)
}

export const resolveNodeBrand = (
  node: Pick<AgentNode, 'preset_id' | 'startup_command' | 'resolved_brand'>,
  preset: CommandPreset | null | undefined,
  presets: readonly CommandPreset[] = []
): { brand: string; preset: CommandPreset | null; matchedPreset: CommandPreset | null } => {
  const resolvedInput = preset ?? presets.find((p) => p.id === node.preset_id) ?? null
  const ownRootId =
    resolvedInput?.base_preset_id ?? resolvedInput?.id ?? node.resolved_brand ?? node.preset_id
  const ownBrand = PUBLIC_CLI_CAPABILITIES[ownRootId]?.brand ?? null
  const startup = node.startup_command?.trim()
  if (!startup) {
    return { brand: ownBrand ?? ownRootId, preset: resolvedInput, matchedPreset: null }
  }

  const allPresets =
    resolvedInput && !presets.some((p) => p.id === resolvedInput.id)
      ? [resolvedInput, ...presets]
      : presets
  const unwrapped = tokenizeStartupCommand(startup)
  const first = unwrapped[skipCommandEnvPrefix(unwrapped)]
  const inferred = inferPresetFromTokens([...allPresets], unwrapped)

  if (inferred.preset) {
    const inferredRootId = inferred.preset.base_preset_id ?? inferred.preset.id
    const inferredBrand = PUBLIC_CLI_CAPABILITIES[inferredRootId]?.brand ?? inferred.brand
    if (
      resolvedInput &&
      ownBrand &&
      inferred.preset.is_builtin &&
      inferredBrand === ownBrand &&
      (first === ownBrand || matchesExecutableToken(first, resolvedInput.command))
    ) {
      return { brand: ownBrand, preset: resolvedInput, matchedPreset: resolvedInput }
    }
    return { brand: inferredBrand, preset: inferred.preset, matchedPreset: inferred.preset }
  }

  const knownBrand = PUBLIC_CLI_CAPABILITIES[inferred.brand] ? inferred.brand : null
  const brand =
    ownBrand && (!knownBrand || knownBrand === ownBrand)
      ? ownBrand
      : (knownBrand ?? ownBrand ?? inferred.brand)
  return { brand, preset: resolvedInput, matchedPreset: null }
}
