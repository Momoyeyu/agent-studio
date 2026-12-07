import { basename } from 'node:path'
import { PUBLIC_CLI_CAPABILITIES, splitCommandLine } from '../shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  PermissionMode,
  PresetCapabilities,
  ResolvedLaunch,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'

export { splitCommandLine } from '../shared/presets.ts'

export const presetLaunchString = (preset: CommandPreset): string =>
  [preset.command, ...preset.args].join(' ')

const normalizeExecutable = (token: string | undefined): string | null => {
  if (!token) return null
  const segment = token.replace(/^.*[\\/]/, '')
  if (!segment) return null
  return segment.toLowerCase().replace(/\.(cmd|bat|exe|ps1)$/u, '')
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
  const norm = normalizeExecutable(clean)
  if (!norm) return null
  return PACKAGE_FAMILY_BRAND[norm] ?? norm
}

export const createShellLaunch = (
  startupCommand: string,
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform
): { command: string; args: string[] } => {
  const trimmed = startupCommand.trim()
  if (platform === 'win32') {
    return {
      command: env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', trimmed],
    }
  }
  const shell = env.SHELL || '/bin/sh'
  const shellName = basename(shell).toLowerCase()
  const flag =
    shellName.includes('bash') || shellName.includes('zsh') || shellName.includes('ksh')
      ? '-lic'
      : '-ic'
  return { command: shell, args: [flag, trimmed] }
}

export const inferPresetFromStartupCommand = (
  presets: CommandPreset[],
  startupCommand: string
): { preset: CommandPreset | null; capabilities: PresetCapabilities | null; brand: string } => {
  const trimmed = startupCommand.trim()
  if (!trimmed) return { preset: null, capabilities: null, brand: 'custom' }
  const tokens = splitCommandLine(trimmed)
  if (tokens.length === 0) return { preset: null, capabilities: null, brand: 'custom' }

  // Skip leading env assignments / `env` command
  let start = 0
  while (start < tokens.length) {
    const tok = tokens[start] ?? ''
    if (tok === 'env') {
      start++
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      start++
      continue
    }
    break
  }
  const effective = tokens.slice(start)

  // 1. Check longest-prefix match against registered custom presets / aliases first
  const customPresets = [...presets]
    .filter((p) => !p.is_builtin)
    .sort((a, b) => 1 + b.args.length - (1 + a.args.length))
  for (const preset of customPresets) {
    const prefix = [preset.command, ...preset.args]
    if (
      prefix.length > 0 &&
      effective.length >= prefix.length &&
      prefix.every((tok, idx) => {
        const actual = effective[idx]
        if (idx === 0) {
          return actual === tok || normalizeExecutable(actual) === normalizeExecutable(tok)
        }
        return actual === tok
      })
    ) {
      const rootId = preset.base_preset_id ?? preset.id
      const caps = PUBLIC_CLI_CAPABILITIES[rootId] ?? null
      return { preset, capabilities: caps, brand: caps?.brand ?? preset.id }
    }
  }

  // 2. Check executable or package/wrapper tokens against built-in CLIs
  const runners = new Set(['npx', 'npm', 'pnpm', 'yarn', 'bunx', 'uvx', 'node', 'exec'])
  const firstNorm = normalizeExecutable(effective[0])
  if (firstNorm && PUBLIC_CLI_CAPABILITIES[firstNorm]) {
    const caps = PUBLIC_CLI_CAPABILITIES[firstNorm]
    const matched = presets.find((p) => p.id === caps.brand) ?? null
    return { preset: matched, capabilities: caps, brand: caps.brand }
  }

  // Scan up to the first few non-flag tokens (handles `npx @anthropic-ai/claude-code`, `wrapper codex ...`)
  const scanLimit = firstNorm && runners.has(firstNorm) ? 5 : 3
  for (let i = 1; i < Math.min(effective.length, scanLimit); i++) {
    const tok = effective[i] ?? ''
    if (!tok || tok.startsWith('-')) continue
    const candidate = stripPackageToBrand(tok)
    if (candidate && PUBLIC_CLI_CAPABILITIES[candidate]) {
      const caps = PUBLIC_CLI_CAPABILITIES[candidate]
      const matched = presets.find((p) => p.id === caps.brand) ?? null
      return { preset: matched, capabilities: caps, brand: caps.brand }
    }
  }

  return { preset: null, capabilities: null, brand: firstNorm ?? 'custom' }
}

export const resolvePreset = (
  db: StudioDb,
  ref: string
): { preset: CommandPreset; capabilities: PresetCapabilities | null } => {
  const needle = ref.trim()
  const lower = needle.toLowerCase()
  const presets = db.listPresets()
  const preset =
    presets.find((p) => p.id.toLowerCase() === lower) ??
    presets.find((p) => p.display_name.toLowerCase() === lower) ??
    presets.find((p) => presetLaunchString(p).toLowerCase() === lower)
  if (!preset) {
    const available = presets.map((p) => `${p.id} (${presetLaunchString(p)})`).join(', ')
    throw new Error(`Unknown preset "${ref}". Available presets: ${available}`)
  }
  const capabilityRootId = preset.base_preset_id ?? preset.id
  const capabilities = PUBLIC_CLI_CAPABILITIES[capabilityRootId] ?? null
  return { preset, capabilities }
}

const appendMissing = (base: string[], extra: string[]): string[] => {
  const seen = new Set(base)
  const added: string[] = []
  for (let i = 0; i < extra.length; i++) {
    const token = extra[i]
    if (!token) continue
    const nextToken = extra[i + 1]
    const takesValue =
      token.startsWith('--') &&
      !token.includes('=') &&
      typeof nextToken === 'string' &&
      !nextToken.startsWith('-')
    if (!seen.has(token)) {
      added.push(token)
      seen.add(token)
      if (takesValue && nextToken !== undefined) {
        i++
        added.push(nextToken)
      }
    } else if (takesValue) {
      i++
    }
  }
  return base.concat(added)
}

const hasResumeArgs = (args: string[]): boolean =>
  args.some((arg) =>
    ['resume', '--resume', '-r', '--continue', '-c', '--session', '-S', '--conversation'].includes(
      arg
    )
  )

export const buildNodeLaunch = (
  db: StudioDb,
  node: Pick<AgentNode, 'preset_id' | 'model' | 'mode' | 'session_id'> & {
    startup_command?: string | null
  },
  options: { resume?: boolean } = {}
): ResolvedLaunch => {
  const customCommand = node.startup_command?.trim()
  if (customCommand) {
    const shellLaunch = createShellLaunch(customCommand)
    const inferred = inferPresetFromStartupCommand(db.listPresets(), customCommand)
    let fallbackPreset: CommandPreset | null = inferred.preset
    let fallbackCaps: PresetCapabilities | null = inferred.capabilities
    if (!fallbackPreset && node.preset_id && node.preset_id !== 'custom') {
      try {
        const resolved = resolvePreset(db, node.preset_id)
        fallbackPreset = resolved.preset
        fallbackCaps = fallbackCaps ?? resolved.capabilities
      } catch {
        // Ignore unknown preset fallback when custom startup_command is explicit
      }
    }
    return {
      command: shellLaunch.command,
      args: shellLaunch.args,
      env: fallbackPreset ? { ...fallbackPreset.env } : {},
      brand: fallbackCaps?.brand ?? inferred.brand,
      capabilities: fallbackCaps,
    }
  }

  const { preset, capabilities } = resolvePreset(db, node.preset_id)
  let args = [...preset.args]
  const mode: PermissionMode = node.mode ?? 'default'
  if (capabilities && mode !== 'default') {
    const modeArgs =
      capabilities.permission_modes?.find((opt) => opt.id === mode)?.args ??
      (mode === 'full-access'
        ? capabilities.mode_args?.full_access
        : mode === 'auto'
          ? capabilities.mode_args?.auto
          : undefined)
    if (modeArgs?.length) args = appendMissing(args, modeArgs)
  }
  if (capabilities && node.model && capabilities.model_args) {
    args = appendMissing(args, capabilities.model_args(node.model))
  }
  if (
    options.resume !== false &&
    node.session_id &&
    capabilities?.resume_args &&
    !hasResumeArgs(args)
  ) {
    args = [...args, ...capabilities.resume_args(node.session_id)]
  }
  return {
    command: preset.command,
    args,
    env: { ...preset.env },
    brand: capabilities?.brand ?? preset.id,
    capabilities,
  }
}
