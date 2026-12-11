import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import {
  extractFreshClaudeSessionId,
  findArgSessionId,
  syncCommandSessionId,
  withFreshClaudeSessionId,
} from '../shared/handoff-command.ts'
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

// Skip leading `env` options (`-u NAME`, `-i`, `-0`, ...) and `KEY=VALUE` assignments so
// `env -u FOO BAR=2 <wrapper> claude` resolves `<wrapper>` instead of treating `-u` as the executable.
const skipCommandEnvPrefix = (tokens: string[], inlineEnv?: Record<string, string>): number => {
  let start = 0
  let inEnvCommand = false
  while (start < tokens.length) {
    const tok = tokens[start] ?? ''
    if (tok === 'env' || normalizeExecutable(tok) === 'env') {
      inEnvCommand = true
      start++
      continue
    }
    const eq = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tok)
    if (eq?.[1]) {
      if (inlineEnv) inlineEnv[eq[1]] = eq[2] ?? ''
      start++
      continue
    }
    if (!inEnvCommand) break
    if (tok === '--') {
      start++
      break
    }
    if (tok === '-u' || tok === '--unset') {
      const name = tokens[start + 1]
      if (inlineEnv && name) delete inlineEnv[name]
      start += 2
      continue
    }
    if (tok.startsWith('--unset=')) {
      if (inlineEnv) delete inlineEnv[tok.slice('--unset='.length)]
      start++
      continue
    }
    if (
      tok === '-i' ||
      tok === '--ignore-environment' ||
      tok === '-0' ||
      tok === '--null' ||
      /^-[i0]+$/.test(tok)
    ) {
      start++
      continue
    }
    break
  }
  return start
}

export const inferPresetFromStartupCommand = (
  presets: CommandPreset[],
  startupCommand: string
): { preset: CommandPreset | null; capabilities: PresetCapabilities | null; brand: string } => {
  const trimmed = startupCommand.trim()
  if (!trimmed) return { preset: null, capabilities: null, brand: 'custom' }
  const tokens = splitCommandLine(trimmed)
  if (tokens.length === 0) return { preset: null, capabilities: null, brand: 'custom' }

  const effective = tokens.slice(skipCommandEnvPrefix(tokens))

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
  args.some(
    (arg) =>
      [
        'resume',
        '--resume',
        '-r',
        '--continue',
        '-c',
        '--session',
        '-S',
        '--conversation',
      ].includes(arg) || /^(?:--resume|--session|--conversation|-r|-S)=/.test(arg)
  )

export const resolveSessionCapturePreset = (
  db: StudioDb,
  node: Pick<AgentNode, 'preset_id' | 'startup_command'>,
  brand: string
): CommandPreset | null => {
  let resolvedPreset: CommandPreset | null = null
  const customCommand = node.startup_command?.trim()
  if (customCommand) {
    const tokens = splitCommandLine(customCommand)
    const inlineEnv: Record<string, string> = {}
    const effective = tokens.slice(skipCommandEnvPrefix(tokens, inlineEnv))
    resolvedPreset = inferPresetFromStartupCommand(db.listPresets(), customCommand).preset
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
    try {
      resolvedPreset = resolvePreset(db, node.preset_id).preset
    } catch {
      resolvedPreset = null
    }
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
