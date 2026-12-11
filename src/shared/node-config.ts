import { extractCommandSessionId, extractFreshClaudeSessionId } from './handoff-command.ts'
import {
  inferPresetFromTokens,
  matchesExecutableToken,
  normalizeExecutableName,
  PUBLIC_CLI_CAPABILITIES,
  permissionModesForPreset,
  skipCommandEnvPrefix,
  splitCommandLine,
} from './presets.ts'
import type { AgentNode, CommandPreset, PermissionMode } from './types.ts'

export type NodeModelSource = 'explicit' | 'command' | 'session' | 'config' | 'default'

export interface NodeDisplayConfig {
  brand: string
  cliLabel: string
  startupCommand: string | null
  model: string | null
  modelSource: NodeModelSource
  mode: PermissionMode
  modeLabel: string
  sessionId: string | null
}

export interface ParsedCliOptions {
  model: string | null
  mode: PermissionMode | null
  profile: string | null
  inlineEnv: Record<string, string>
  args: string[]
}

const COMMAND_SEPARATORS = new Set(['&&', '||', ';', '|', '\n'])
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'login'])
const WINDOWS_SHELLS = new Set(['cmd'])
const POWERSHELLS = new Set(['powershell', 'pwsh'])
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
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1)
  }
  return value
}

const truncateAtSeparator = (tokens: string[]): string[] => {
  const out: string[] = []
  for (const tok of tokens) {
    if (COMMAND_SEPARATORS.has(tok)) break
    if (tok === '|&') break
    out.push(tok)
  }
  return out
}

const unwrapShellCommand = (tokens: string[], depth: number): string[] => {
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
  flags: FlagOccurrence[],
  names: readonly string[]
): { value: string | null; index: number } | null => {
  let found: { value: string | null; index: number } | null = null
  for (const item of flags) {
    if (names.includes(item.flag)) found = { value: item.value, index: item.index }
  }
  return found
}

export const extractModelFromArgs = (args: readonly string[], brand = ''): string | null => {
  const flags = collectFlags(args, brand)
  const direct = lastFlagValue(flags, ['--model', '-m'])
  if (direct?.value?.trim()) return stripOuterQuotes(direct.value.trim())
  if (brand === 'codex') {
    let fromConfig: string | null = null
    for (const item of flags) {
      if (item.flag !== '-c' && item.flag !== '--config') continue
      const match = /^model\s*=\s*(.+)$/s.exec(item.value ?? '')
      const val = match?.[1]?.trim()
      if (val) fromConfig = stripOuterQuotes(val)
    }
    if (fromConfig) return fromConfig
  }
  return null
}

export const extractProfileFromArgs = (args: readonly string[], brand = ''): string | null => {
  const flags = collectFlags(args, brand)
  return lastFlagValue(flags, ['--profile'])?.value?.trim() || null
}

const mapModeValue = (
  flag: string,
  rawValue: string | null,
  brand: string
): PermissionMode | null => {
  const value = rawValue?.trim()
  if (!value) return null
  if (flag === '--permission-mode') {
    if (value === 'acceptEdits') return brand === 'agy' ? 'accept-edits' : 'auto'
    if (value === 'bypassPermissions') return 'full-access'
    if (value === 'plan') return 'plan'
    if (value === 'default') return 'default'
  }
  if (flag === '--approval-mode') {
    if (value === 'auto_edit') return 'auto'
    if (value === 'yolo') return 'full-access'
    if (value === 'plan') return 'plan'
    if (value === 'default') return 'default'
  }
  if (flag === '--mode') {
    if (value === 'accept-edits' || value === 'acceptEdits') {
      return brand === 'claude' ? 'auto' : 'accept-edits'
    }
    if (value === 'auto') return 'auto'
    if (value === 'plan') return 'plan'
    if (value === 'bypass' || value === 'bypass-permissions' || value === 'bypassPermissions') {
      return 'full-access'
    }
    if (value === 'default') return 'default'
  }
  if (flag === '--sandbox' && brand === 'codex' && value === 'danger-full-access') {
    return 'full-access'
  }
  return null
}

export const inferModeFromArgs = (
  args: readonly string[],
  brand: string
): PermissionMode | null => {
  const flags = collectFlags(args, brand)
  const supported = new Set(
    (PUBLIC_CLI_CAPABILITIES[brand]?.permission_modes ?? []).map((opt) => opt.id)
  )
  const state: { best: { mode: PermissionMode; index: number } | null } = { best: null }
  const consider = (mode: PermissionMode | null, index: number) => {
    if (!mode) return
    if (mode !== 'default' && !supported.has(mode)) return
    if (!state.best || index >= state.best.index) state.best = { mode, index }
  }

  for (const item of flags) {
    if (item.flag === '--dangerously-skip-permissions') consider('full-access', item.index)
    else if (item.flag === '--dangerously-bypass-approvals-and-sandbox') {
      consider('full-access', item.index)
    } else if (item.flag === '--yolo') consider('full-access', item.index)
    else if (item.flag === '-y') consider(brand === 'kimi' ? 'auto' : 'full-access', item.index)
    else if (item.flag === '--auto') consider('auto', item.index)
    else if (item.flag === '--full-auto' && brand === 'codex') consider('auto', item.index)
    else consider(mapModeValue(item.flag, item.value, brand), item.index)
  }

  // Multi-flag capability modes (e.g. Codex `--ask-for-approval never --sandbox workspace-write`)
  // match regardless of argument order.
  for (const opt of PUBLIC_CLI_CAPABILITIES[brand]?.permission_modes ?? []) {
    if (opt.id === 'default' || opt.args.length === 0) continue
    const required = collectFlags(opt.args, brand)
    let maxIndex = -1
    let satisfied = required.length > 0
    for (const req of required) {
      let matchedIndex = -1
      for (const item of flags) {
        if (item.flag !== req.flag) continue
        if (req.value === null || item.value === req.value) matchedIndex = item.index
      }
      if (matchedIndex === -1) {
        satisfied = false
        break
      }
      maxIndex = Math.max(maxIndex, matchedIndex)
    }
    if (satisfied) consider(opt.id, maxIndex)
  }

  return state.best?.mode ?? null
}

const sliceAfterExecutable = (
  tokens: string[],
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
    if (norm === brand) return true
    return Boolean(PUBLIC_CLI_CAPABILITIES[norm])
  }
  if (matchesBrand(tokens[0])) return tokens.slice(1)
  for (let i = 1; i < Math.min(tokens.length, 4); i++) {
    const tok = tokens[i]
    if (!tok || tok.startsWith('-')) continue
    if (matchesBrand(tok)) return tokens.slice(i + 1)
  }
  return tokens.slice(1)
}

export const parseCliCommand = (
  command: string | null | undefined,
  brand: string,
  matchedPreset: CommandPreset | null = null
): ParsedCliOptions => {
  const trimmed = command?.trim() ?? ''
  if (!trimmed) return { model: null, mode: null, profile: null, inlineEnv: {}, args: [] }
  const unwrapped = unwrapShellCommand(splitCommandLine(trimmed), 0)
  const inlineEnv: Record<string, string> = {}
  const start = skipCommandEnvPrefix(unwrapped, inlineEnv)
  const args = sliceAfterExecutable(
    truncateAtSeparator(unwrapped.slice(start)),
    brand,
    matchedPreset
  )
  return {
    model: extractModelFromArgs(args, brand),
    mode: inferModeFromArgs(args, brand),
    profile: extractProfileFromArgs(args, brand),
    inlineEnv,
    args,
  }
}

export const resolveNodeBrand = (
  node: Pick<AgentNode, 'preset_id' | 'startup_command'>,
  preset: CommandPreset | null | undefined,
  presets: readonly CommandPreset[] = []
): { brand: string; preset: CommandPreset | null; matchedPreset: CommandPreset | null } => {
  const resolvedInput = preset ?? presets.find((p) => p.id === node.preset_id) ?? null
  const ownRootId = resolvedInput?.base_preset_id ?? resolvedInput?.id ?? node.preset_id
  const ownBrand = PUBLIC_CLI_CAPABILITIES[ownRootId]?.brand ?? null
  const startup = node.startup_command?.trim()
  if (!startup) {
    return { brand: ownBrand ?? ownRootId, preset: resolvedInput, matchedPreset: null }
  }

  const allPresets =
    resolvedInput && !presets.some((p) => p.id === resolvedInput.id)
      ? [resolvedInput, ...presets]
      : presets
  const unwrapped = truncateAtSeparator(unwrapShellCommand(splitCommandLine(startup), 0))
  const effective = unwrapped.slice(skipCommandEnvPrefix(unwrapped))
  const inferred = inferPresetFromTokens([...allPresets], effective)

  if (inferred.preset) {
    const inferredRootId = inferred.preset.base_preset_id ?? inferred.preset.id
    const inferredBrand = PUBLIC_CLI_CAPABILITIES[inferredRootId]?.brand ?? inferred.brand
    const first = effective[0]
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

export const resolveNodeDisplayConfig = (
  node: Pick<
    AgentNode,
    | 'preset_id'
    | 'model'
    | 'mode'
    | 'startup_command'
    | 'session_id'
    | 'detected_model'
    | 'detected_model_source'
  >,
  preset?: CommandPreset | null,
  presets: readonly CommandPreset[] = []
): NodeDisplayConfig => {
  const startupCommand = node.startup_command?.trim() || null
  const { brand, preset: resolvedPreset, matchedPreset } = resolveNodeBrand(node, preset, presets)
  const parsed = startupCommand ? parseCliCommand(startupCommand, brand, matchedPreset) : null
  const presetArgs = resolvedPreset?.args ?? []
  const presetModel = presetArgs.length > 0 ? extractModelFromArgs(presetArgs, brand) : null
  const presetMode = presetArgs.length > 0 ? inferModeFromArgs(presetArgs, brand) : null

  const explicitModel = node.model?.trim() || null
  const commandModel = parsed?.model ?? presetModel
  const detectedModel = node.detected_model?.trim() || null
  const model = explicitModel ?? commandModel ?? detectedModel
  const modelSource: NodeModelSource = explicitModel
    ? 'explicit'
    : commandModel
      ? 'command'
      : detectedModel
        ? node.detected_model_source === 'session'
          ? 'session'
          : 'config'
        : 'default'

  const explicitMode = node.mode && node.mode !== 'default' ? node.mode : null
  const mode: PermissionMode = explicitMode ?? parsed?.mode ?? presetMode ?? 'default'

  const caps = PUBLIC_CLI_CAPABILITIES[brand]
  let executableLabel: string | null = null
  if (startupCommand) {
    const tokens = truncateAtSeparator(unwrapShellCommand(splitCommandLine(startupCommand), 0))
    executableLabel = normalizeExecutableName(tokens[skipCommandEnvPrefix(tokens)])
  }
  const cliLabel =
    resolvedPreset?.display_name ??
    preset?.display_name ??
    caps?.display_name ??
    executableLabel ??
    node.preset_id

  const modeLabel =
    permissionModesForPreset(resolvedPreset ?? preset).find((opt) => opt.id === mode)?.label ??
    caps?.permission_modes.find((opt) => opt.id === mode)?.label ??
    mode

  const sessionId =
    node.session_id?.trim() ||
    (startupCommand
      ? (extractCommandSessionId(startupCommand) ?? extractFreshClaudeSessionId(startupCommand))
      : null)

  return {
    brand,
    cliLabel,
    startupCommand,
    model,
    modelSource,
    mode,
    modeLabel,
    sessionId,
  }
}
