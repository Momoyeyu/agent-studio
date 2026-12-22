import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import { isInterpreterCommand } from '../shared/session-command-scan.ts'
import type { CommandPreset } from '../shared/types.ts'

const SIMPLE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

const EXPLICIT_DIR_ENV_KEYS = [
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'KIMI_HOME',
  'KIMI_CODE_HOME',
  'GEMINI_HOME',
  'GEMINI_CLI_HOME',
  'QWEN_HOME',
  'QWEN_RUNTIME_DIR',
  'OPENCODE_CONFIG_DIR',
  'ANTIGRAVITY_HOME',
  'AGY_HOME',
] as const

const CONFIG_ARG_FLAGS = new Set(['--config', '--config-file', '--config-dir', '--settings', '-c'])

const defaultHome = (): string =>
  (process.platform === 'win32' && process.env.USERPROFILE?.trim()) || homedir()

const expandHome = (value: string, home: string): string => {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2))
  return value
}

const resolveFrom = (raw: string, base: string, home: string): string => {
  const expanded = expandHome(raw.trim(), home)
  return isAbsolute(expanded) ? expanded : resolve(base, expanded)
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const looksLikeFile = (path: string): boolean => /\.(?:toml|json|jsonc|yaml|yml|db)$/i.test(path)

const pushUnique = (list: string[], value: string | null | undefined) => {
  const trimmed = value?.trim()
  if (trimmed && !list.includes(trimmed)) list.push(trimmed)
}

const extractSubcommandAndConfigDirs = (
  executable: string,
  args: string[],
  home: string
): { subcommand: string | null; configDirs: string[] } => {
  const configDirs: string[] = []
  let subcommand: string | null = null
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (!arg) continue
    if (arg === '--') {
      const next = args.slice(i + 1).find((a) => a && !a.startsWith('-'))
      if (!subcommand && next) subcommand = next
      break
    }
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=')
      const flag = eq === -1 ? arg : arg.slice(0, eq)
      // A shell's -c payload and the following script arguments are not config paths.
      if (flag === '-c' && isInterpreterCommand(executable)) break
      if (CONFIG_ARG_FLAGS.has(flag)) {
        const value = eq === -1 ? args[++i] : arg.slice(eq + 1)
        const trimmed = value?.trim()
        // Codex and its wrappers also accept inline overrides such as -c key=value.
        if ((flag === '-c' || flag === '--config') && /^[\w.-]+\s*=/.test(trimmed ?? '')) continue
        if (trimmed) {
          const full = resolveFrom(trimmed, process.cwd(), home)
          pushUnique(
            configDirs,
            flag !== '--config-dir' && looksLikeFile(full) ? dirname(full) : full
          )
        }
      }
      continue
    }
    if (!subcommand) subcommand = arg
  }
  return { subcommand, configDirs }
}

export const resolveBrandForPreset = (
  preset: Pick<CommandPreset, 'id' | 'base_preset_id'> | null | undefined
): string => {
  if (!preset) return 'generic'
  const rootId = preset.base_preset_id ?? preset.id
  return PUBLIC_CLI_CAPABILITIES[rootId]?.brand ?? rootId
}

/**
 * Resolve ordered candidate home/config roots for a CLI preset or wrapper alias.
 * Purely structural (env vars, wrapper harness layouts, standard home) with zero
 * hardcoded vendor/wrapper names.
 */
export const resolvePresetHomeRoots = (
  preset:
    | Pick<CommandPreset, 'id' | 'base_preset_id' | 'command' | 'args' | 'env'>
    | null
    | undefined,
  brandOverride?: string,
  baseHome = defaultHome()
): { home: string; xdgConfig: string; wrapperRoots: string[]; roots: string[] } => {
  const presetEnv = preset?.env ?? {}
  const envVal = (key: string): string | undefined => {
    const fromPreset = presetEnv[key]?.trim()
    if (fromPreset) return fromPreset
    return process.env[key]?.trim() || undefined
  }

  const home = resolveFrom(
    presetEnv.HOME ?? presetEnv.USERPROFILE ?? baseHome,
    process.cwd(),
    baseHome
  )
  const xdgConfig = resolveFrom(envVal('XDG_CONFIG_HOME') ?? join(home, '.config'), home, home)
  const brand =
    brandOverride ??
    (preset
      ? (PUBLIC_CLI_CAPABILITIES[preset.base_preset_id ?? preset.id]?.brand ?? preset.id)
      : 'generic')

  const wrapperRoots: string[] = []
  const roots: string[] = []

  const wrapperName = basename(preset?.command ?? '').replace(/\.[^.]+$/, '')
  const { subcommand, configDirs } = extractSubcommandAndConfigDirs(
    wrapperName.toLowerCase(),
    preset?.args ?? [],
    home
  )
  for (const dir of configDirs) {
    pushUnique(wrapperRoots, dir)
    pushUnique(roots, dir)
  }

  for (const key of EXPLICIT_DIR_ENV_KEYS) {
    const fromPreset = presetEnv[key]?.trim()
    if (fromPreset) {
      const full = resolveFrom(fromPreset, home, home)
      pushUnique(wrapperRoots, full)
      pushUnique(roots, full)
    }
  }

  if (SIMPLE_NAME_RE.test(wrapperName) && wrapperName !== brand) {
    const targets: string[] = []
    if (subcommand && SIMPLE_NAME_RE.test(subcommand)) pushUnique(targets, subcommand)
    pushUnique(targets, brand)
    for (const target of targets) {
      const candidates = [
        join(home, `.${wrapperName}`, 'harnesses', target, 'home'),
        join(home, `.${wrapperName}`, 'harnesses', target),
        join(home, `.${wrapperName}`, target, 'home'),
        join(home, `.${wrapperName}`, target),
        join(xdgConfig, wrapperName, target),
      ]
      for (const candidate of candidates) {
        if (existsSync(candidate) && isDirectory(candidate)) {
          pushUnique(wrapperRoots, candidate)
        }
        pushUnique(roots, candidate)
      }
    }
  }

  for (const key of EXPLICIT_DIR_ENV_KEYS) {
    const fromProc = process.env[key]?.trim()
    if (fromProc) pushUnique(roots, resolveFrom(fromProc, home, home))
  }

  pushUnique(roots, home)
  pushUnique(roots, xdgConfig)

  const isWindows = process.platform === 'win32'
  const userProfile = isWindows ? process.env.USERPROFILE?.trim() : undefined
  if (userProfile) pushUnique(roots, resolveFrom(userProfile, home, home))
  if (!presetEnv.HOME?.trim() && !presetEnv.USERPROFILE?.trim() && process.env.HOME?.trim()) {
    pushUnique(roots, resolveFrom(process.env.HOME, home, home))
  }

  const appData = envVal('APPDATA') ?? (isWindows ? join(home, 'AppData', 'Roaming') : undefined)
  const localAppData =
    envVal('LOCALAPPDATA') ?? (isWindows ? join(home, 'AppData', 'Local') : undefined)
  for (const dataRoot of [appData, localAppData]) {
    if (!dataRoot) continue
    const resolvedDataRoot = resolveFrom(dataRoot, home, home)
    pushUnique(roots, resolvedDataRoot)
    pushUnique(roots, join(resolvedDataRoot, brand))
  }

  return { home, xdgConfig, wrapperRoots, roots }
}
