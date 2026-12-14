import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import {
  extractFreshClaudeSessionId,
  findArgSessionId,
  syncCommandSessionId,
  withFreshClaudeSessionId,
} from '../shared/handoff-command.ts'
import {
  inferPresetFromStartupCommand,
  normalizeExecutableName,
  PUBLIC_CLI_CAPABILITIES,
  skipCommandEnvPrefix,
  splitCommandLine,
  truncateAtSeparator,
  unwrapShellCommand,
} from '../shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  PermissionMode,
  PresetCapabilities,
  ResolvedLaunch,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'

export { inferPresetFromStartupCommand, splitCommandLine } from '../shared/presets.ts'

const normalizeExecutable = normalizeExecutableName

export const presetLaunchString = (preset: CommandPreset): string =>
  [preset.command, ...preset.args].join(' ')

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

const WINDOWS_EXT_PRIORITY = ['.exe', '.cmd', '.bat', '.com']

const quoteCmdArg = (arg: string): string => {
  if (arg.length > 0 && !/[\s"&|<>()^%!,;]/.test(arg)) return arg
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`
}

const readEnvKey = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
  return key ? env[key] : undefined
}

const isRegularFile = (filePath: string): boolean => {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

export const findExecutableOnWindows = (command: string, env: NodeJS.ProcessEnv): string | null => {
  const pathext = (readEnvKey(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean)
  const orderedExts = [
    ...WINDOWS_EXT_PRIORITY,
    ...pathext.filter((ext) => !WINDOWS_EXT_PRIORITY.includes(ext)),
  ]
  const lowerCommand = command.toLowerCase()
  const hasKnownExt = orderedExts.some((ext) => lowerCommand.endsWith(ext))
  const candidatesFor = (base: string): string[] =>
    hasKnownExt ? [base] : orderedExts.map((ext) => `${base}${ext}`)

  if (/[\\/]/.test(command)) {
    for (const candidate of candidatesFor(command)) {
      if (isRegularFile(candidate)) return resolve(candidate)
    }
    return null
  }
  const pathValue = readEnvKey(env, 'PATH') ?? ''
  for (const rawDir of pathValue.split(';')) {
    const dir = rawDir.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    for (const candidate of candidatesFor(join(dir, command))) {
      if (isRegularFile(candidate)) return candidate
    }
  }
  return null
}

const WINDOWS_SHELL_NAMES = new Set([
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
])

export const resolveLaunchForPlatform = (
  launch: Pick<ResolvedLaunch, 'command' | 'args'>,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[] } => {
  if (platform !== 'win32') return { command: launch.command, args: launch.args }
  const base = basename(launch.command).toLowerCase()
  if (WINDOWS_SHELL_NAMES.has(base)) {
    return {
      command:
        base === 'cmd' || base === 'cmd.exe' ? env.ComSpec || launch.command : launch.command,
      args: launch.args,
    }
  }
  const resolved = findExecutableOnWindows(launch.command, env)
  if (!resolved) return { command: launch.command, args: launch.args }
  const ext = extname(resolved).toLowerCase()
  if (ext === '.cmd' || ext === '.bat') {
    const comspec = env.ComSpec || 'cmd.exe'
    const commandLine = [`"${resolved.replaceAll('"', '')}"`, ...launch.args.map(quoteCmdArg)].join(
      ' '
    )
    return { command: comspec, args: ['/d', '/s', '/c', commandLine] }
  }
  return { command: resolved, args: launch.args }
}

// node-pty CRT-escapes string[] args, which corrupts quotes inside `cmd /c` payloads.
// Passing a pre-escaped command line string on Windows preserves cmd.exe quoting verbatim.
export const toPtySpawnArgs = (
  launch: { command: string; args: string[] },
  platform: NodeJS.Platform = process.platform
): string[] | string => {
  if (platform !== 'win32') return launch.args
  const base = basename(launch.command).toLowerCase()
  if (
    (base === 'cmd' || base === 'cmd.exe') &&
    launch.args.length === 4 &&
    launch.args[0] === '/d' &&
    launch.args[1] === '/s' &&
    launch.args[2] === '/c'
  ) {
    return `/d /s /c "${launch.args[3]}"`
  }
  return launch.args
}

const matchPreset = (presets: readonly CommandPreset[], ref: string): CommandPreset | undefined => {
  const lower = ref.trim().toLowerCase()
  return (
    presets.find((p) => p.id.toLowerCase() === lower) ??
    presets.find((p) => p.display_name.toLowerCase() === lower) ??
    presets.find((p) => presetLaunchString(p).toLowerCase() === lower)
  )
}

export const resolvePreset = (
  db: StudioDb,
  ref: string,
  presets?: readonly CommandPreset[]
): { preset: CommandPreset; capabilities: PresetCapabilities | null } => {
  const needle = ref.trim()
  const direct = presets ? presets.find((p) => p.id === needle) : db.getPreset(needle)
  const list = direct ? presets : (presets ?? db.listPresets())
  const preset = direct ?? (list ? matchPreset(list, needle) : undefined)
  if (!preset) {
    const available = (list ?? []).map((p) => `${p.id} (${presetLaunchString(p)})`).join(', ')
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

const IMPLICIT_CONTINUE_ARGS = new Set(['--continue', '-c', '--last'])

const hasExplicitResumeArgs = (args: string[]): boolean => {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (/^(?:--resume|--session|--conversation|-r|-S)=.+/.test(arg)) return true
    if (['--resume', '-r', '--session', '-S', '--conversation', 'resume'].includes(arg)) {
      const next = args[i + 1]
      if (next && !next.startsWith('-')) return true
    }
  }
  return false
}

const hasResumeArgs = (args: string[]): boolean =>
  hasExplicitResumeArgs(args) ||
  args.some((arg) => IMPLICIT_CONTINUE_ARGS.has(arg) || arg === 'resume')

// Preset args such as `claude -c` or `codex resume --last` mean "latest in cwd"; when the node
// already tracks a session_id, pin the launch to that exact session instead.
const stripImplicitContinueArgs = (args: string[]): string[] => {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (IMPLICIT_CONTINUE_ARGS.has(arg)) continue
    if (arg === 'resume') {
      const next = args[i + 1]
      if (!next || next === '--last' || next === '-c') {
        if (next) i++
        continue
      }
    }
    out.push(arg)
  }
  return out
}

export const resolveSessionCapturePreset = (
  db: StudioDb,
  node: Pick<AgentNode, 'preset_id' | 'startup_command'>,
  brand: string,
  presets: CommandPreset[] = db.listPresets()
): CommandPreset | null => {
  let resolvedPreset: CommandPreset | null = null
  const customCommand = node.startup_command?.trim()
  if (customCommand) {
    const tokens = truncateAtSeparator(unwrapShellCommand(splitCommandLine(customCommand)))
    const inlineEnv: Record<string, string> = {}
    const effective = tokens.slice(skipCommandEnvPrefix(tokens, inlineEnv))
    resolvedPreset = inferPresetFromStartupCommand(presets, customCommand).preset
    const cmd = effective[0]
    if (cmd) {
      const resolvedNorm = normalizeExecutable(resolvedPreset?.command)
      const sameExecutable = resolvedNorm !== null && normalizeExecutable(cmd) === resolvedNorm
      if (!resolvedPreset || !sameExecutable) {
        return {
          id: brand || 'custom',
          base_preset_id: brand || null,
          display_name: brand || cmd,
          command: cmd,
          args: effective.slice(1),
          env: { ...(resolvedPreset?.env ?? {}), ...inlineEnv },
          is_builtin: false,
          created_at: 0,
          updated_at: 0,
        }
      }
      if (Object.keys(inlineEnv).length > 0) {
        return { ...resolvedPreset, env: { ...resolvedPreset.env, ...inlineEnv } }
      }
    }
  }
  if (!resolvedPreset && node.preset_id && node.preset_id !== 'custom') {
    resolvedPreset = matchPreset(presets, node.preset_id) ?? null
  }
  return resolvedPreset
}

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
    const presets = db.listPresets()
    const inferred = inferPresetFromStartupCommand(presets, customCommand)
    let fallbackPreset: CommandPreset | null = inferred.preset
    let fallbackCaps: PresetCapabilities | null = inferred.capabilities
    if (!fallbackPreset && node.preset_id && node.preset_id !== 'custom') {
      try {
        const resolved = resolvePreset(db, node.preset_id, presets)
        fallbackPreset = resolved.preset
        fallbackCaps = fallbackCaps ?? resolved.capabilities
      } catch {
        // Ignore unknown preset fallback when custom startup_command is explicit
      }
    }
    let freshSessionId: string | null = null
    let resolvedCustomCommand = customCommand
    const isResumeLaunch =
      options.resume !== false && Boolean(node.session_id?.trim() && fallbackCaps?.resume_args)
    if (isResumeLaunch && node.session_id && fallbackCaps?.resume_args) {
      resolvedCustomCommand = syncCommandSessionId(
        customCommand,
        node.session_id,
        fallbackCaps.resume_args
      )
    } else if (fallbackCaps?.brand === 'claude') {
      const existingId = extractFreshClaudeSessionId(customCommand)
      if (existingId) {
        freshSessionId = existingId
      } else {
        const nextSessionId = randomUUID()
        const updated = withFreshClaudeSessionId(customCommand, nextSessionId)
        if (updated !== customCommand) {
          resolvedCustomCommand = updated
          freshSessionId = nextSessionId
        }
      }
    }
    return {
      command: shellLaunch.command,
      args: shellLaunch.args.map((arg, idx) =>
        idx === shellLaunch.args.length - 1 ? resolvedCustomCommand : arg
      ),
      env: fallbackPreset ? { ...fallbackPreset.env } : {},
      brand: fallbackCaps?.brand ?? inferred.brand,
      capabilities: fallbackCaps,
      freshSessionId,
    }
  }

  const { preset, capabilities } = resolvePreset(db, node.preset_id)
  let args = [...preset.args]
  const mode: PermissionMode = node.mode ?? 'default'
  if (capabilities && mode !== 'default') {
    const legacyModeArgs = new Map<string, string[] | undefined>([
      ['full-access', capabilities.mode_args?.full_access],
      ['auto', capabilities.mode_args?.auto],
    ])
    const modeArgs =
      capabilities.permission_modes?.find((opt) => opt.id === mode)?.args ??
      legacyModeArgs.get(mode)
    if (modeArgs?.length) args = appendMissing(args, modeArgs)
  }
  if (capabilities && node.model && capabilities.model_args) {
    args = appendMissing(args, capabilities.model_args(node.model))
  }
  if (
    options.resume !== false &&
    node.session_id &&
    capabilities?.resume_args &&
    !hasExplicitResumeArgs(args)
  ) {
    args = [...stripImplicitContinueArgs(args), ...capabilities.resume_args(node.session_id)]
  }
  let freshSessionId: string | null = null
  if (
    capabilities?.brand === 'claude' &&
    !hasResumeArgs(args) &&
    !args.includes('--fork-session')
  ) {
    const existing = findArgSessionId(args)
    if (existing.sessionId) {
      freshSessionId = existing.sessionId
    } else if (!existing.present) {
      freshSessionId = randomUUID()
      args = [...args, '--session-id', freshSessionId]
    }
  }
  return {
    command: preset.command,
    args,
    env: { ...preset.env },
    brand: capabilities?.brand ?? preset.id,
    capabilities,
    freshSessionId,
  }
}
