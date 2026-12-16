import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { CommandPreset } from '../../shared/types.ts'
import {
  EXPLICIT_DIR_ENV_KEYS,
  isDirectory,
  type ModelCollector,
  makeEnvLookup,
  pushUnique,
  resolveFrom,
  SIMPLE_NAME_RE,
  uniquePaths,
} from './shared.ts'

const CONFIG_ARG_FLAGS = new Set(['--config', '--config-dir', '--settings'])
const MODEL_ARG_FLAGS = new Set(['--model', '-m'])
const VALUE_ARG_FLAGS = new Set([...CONFIG_ARG_FLAGS, ...MODEL_ARG_FLAGS, '-c', '--profile'])

export interface DiscoveryPaths {
  home: string
  xdgConfig: string
  roots: string[]
  explicitFiles: string[]
  profile: string | null
  opencodeConfigFile: string | null
}

export interface DiscoveryContext extends DiscoveryPaths {
  collector: ModelCollector
  setDefault: (id: string | null | undefined) => void
  hasDefault: () => boolean
}

interface ParsedPresetArgs {
  configPaths: Array<{ path: string; isDir: boolean }>
  model: string | null
  profile: string | null
  subcommand: string | null
}

const parsePresetArgs = (args: string[]): ParsedPresetArgs => {
  const configPaths: Array<{ path: string; isDir: boolean }> = []
  let model: string | null = null
  let profile: string | null = null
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
      if (VALUE_ARG_FLAGS.has(flag)) {
        const value = eq === -1 ? args[++i] : arg.slice(eq + 1)
        const trimmed = value?.trim()
        if (!trimmed) continue
        if (CONFIG_ARG_FLAGS.has(flag) || flag === '-c') {
          configPaths.push({ path: trimmed, isDir: flag === '--config-dir' })
        } else if (MODEL_ARG_FLAGS.has(flag) && !model) {
          model = trimmed
        } else if (flag === '--profile' && !profile) {
          profile = trimmed
        }
      }
      continue
    }
    if (!subcommand) subcommand = arg
  }
  return { configPaths, model, profile, subcommand }
}

const looksLikeConfigFile = (path: string): boolean => /\.(?:toml|json|jsonc|yaml|yml)$/i.test(path)

const wrapperRoots = (
  wrapperName: string,
  subcommand: string | null,
  brand: string,
  home: string,
  xdgConfig: string
): string[] => {
  if (!SIMPLE_NAME_RE.test(wrapperName) || wrapperName === brand) return []
  const targets = uniquePaths([
    ...(subcommand && SIMPLE_NAME_RE.test(subcommand) ? [subcommand] : []),
    brand,
  ])
  return targets.flatMap((target) => [
    join(home, `.${wrapperName}`, 'harnesses', target, 'home'),
    join(home, `.${wrapperName}`, 'harnesses', target),
    join(home, `.${wrapperName}`, target, 'home'),
    join(home, `.${wrapperName}`, target),
    join(xdgConfig, wrapperName, target),
  ])
}

export type PresetModelSource = Pick<
  CommandPreset,
  'id' | 'base_preset_id' | 'command' | 'args' | 'env'
>

export const resolveDiscoveryPaths = (
  preset: PresetModelSource,
  brand: string
): { paths: DiscoveryPaths; cliModel: string | null } => {
  const cwd = process.cwd()
  const env = makeEnvLookup(preset.env ?? {})
  const home = resolveFrom(env('HOME') ?? env('USERPROFILE') ?? homedir(), cwd, homedir())
  const xdgConfig = resolveFrom(env('XDG_CONFIG_HOME') ?? join(home, '.config'), home, home)
  const parsedArgs = parsePresetArgs(preset.args ?? [])

  const roots: string[] = []
  const explicitFiles: string[] = []
  for (const { path: rawPath, isDir } of parsedArgs.configPaths) {
    const full = resolveFrom(rawPath, cwd, home)
    if (!isDir && (looksLikeConfigFile(full) || !isDirectory(full))) {
      pushUnique(explicitFiles, full)
      pushUnique(roots, dirname(full))
    } else {
      pushUnique(roots, full)
    }
  }

  const presetOpencode = env('OPENCODE_CONFIG')
  const opencodeConfigFile = presetOpencode ? resolveFrom(presetOpencode, cwd, home) : null
  if (opencodeConfigFile) pushUnique(roots, dirname(opencodeConfigFile))
  for (const key of EXPLICIT_DIR_ENV_KEYS) {
    const value = env(key)
    if (value) pushUnique(roots, resolveFrom(value, home, home))
  }

  const wrapperName = basename(preset.command ?? '').replace(/\.[^.]+$/, '')
  for (const dir of wrapperRoots(wrapperName, parsedArgs.subcommand, brand, home, xdgConfig)) {
    pushUnique(roots, dir)
  }

  const processOpencode = process.env.OPENCODE_CONFIG?.trim()
  if (processOpencode) {
    const resolved = resolveFrom(processOpencode, cwd, home)
    if (!opencodeConfigFile) {
      pushUnique(roots, dirname(resolved))
    }
  }
  for (const key of EXPLICIT_DIR_ENV_KEYS) {
    const value = process.env[key]?.trim()
    if (value) pushUnique(roots, resolveFrom(value, home, home))
  }
  pushUnique(roots, home)
  pushUnique(roots, xdgConfig)

  return {
    paths: {
      home,
      xdgConfig,
      roots: uniquePaths(roots),
      explicitFiles: uniquePaths(explicitFiles),
      profile: parsedArgs.profile,
      opencodeConfigFile:
        opencodeConfigFile ?? (processOpencode ? resolveFrom(processOpencode, cwd, home) : null),
    },
    cliModel: parsedArgs.model,
  }
}
