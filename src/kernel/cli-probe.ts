import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, win32 as pathWin32, resolve } from 'node:path'
import { extractExecutableToken, installHintForBrand } from '../shared/cli-installation.ts'
import { sanitizeInheritedEnv } from '../shared/inherited-env.ts'
import {
  inferPresetFromStartupCommand,
  PUBLIC_CLI_CAPABILITIES,
  skipCommandEnvPrefix,
  splitCommandLine,
  truncateAtSeparator,
  unwrapShellCommand,
} from '../shared/presets.ts'
import type { CommandPreset } from '../shared/types.ts'
import { mergeEnvPath } from './paths.ts'
import { findExecutableOnWindows } from './presets.ts'

export interface CliProbeTarget {
  token: string | null
  label: string
  hint?: string
  prependPath?: string
  replacePath?: string
  cwd?: string
  unverifiable?: boolean
  // `startup_command` runs inside a login shell that may define functions/aliases (e.g. `nvm`).
  allowShellFallback?: boolean
}

// `startup_command` runs through a login shell (`sh -lic` / `cmd /c`). When the first token is a
// shell builtin or keyword (e.g. `cd /x && claude`, `call wrapper.cmd`), the real CLI cannot be
// resolved statically, so availability treats it as unverifiable (installed, non-blocking).
const POSIX_SHELL_BUILTINS = [
  '.',
  ':',
  '[',
  '[[',
  '{',
  '}',
  '!',
  'alias',
  'autoload',
  'bg',
  'bind',
  'break',
  'builtin',
  'caller',
  'case',
  'cd',
  'command',
  'compgen',
  'complete',
  'compopt',
  'continue',
  'declare',
  'dirs',
  'disown',
  'do',
  'done',
  'echo',
  'elif',
  'else',
  'emulate',
  'enable',
  'esac',
  'eval',
  'exec',
  'exit',
  'export',
  'false',
  'fc',
  'fg',
  'fi',
  'for',
  'function',
  'functions',
  'getopts',
  'hash',
  'help',
  'history',
  'if',
  'integer',
  'jobs',
  'kill',
  'let',
  'local',
  'logout',
  'mapfile',
  'nocorrect',
  'noglob',
  'popd',
  'printf',
  'pushd',
  'pwd',
  'read',
  'readarray',
  'readonly',
  'rehash',
  'return',
  'select',
  'set',
  'setopt',
  'shift',
  'shopt',
  'source',
  'suspend',
  'test',
  'then',
  'time',
  'times',
  'trap',
  'true',
  'type',
  'typeset',
  'ulimit',
  'umask',
  'unalias',
  'unfunction',
  'unhash',
  'unset',
  'unsetopt',
  'until',
  'vared',
  'wait',
  'whence',
  'where',
  'which',
  'while',
  'zle',
  'zmodload',
]
const CMD_BUILTINS = [
  '@echo',
  'assoc',
  'break',
  'call',
  'cd',
  'chdir',
  'cls',
  'color',
  'copy',
  'date',
  'del',
  'dir',
  'do',
  'echo',
  'else',
  'endlocal',
  'erase',
  'exit',
  'for',
  'ftype',
  'goto',
  'if',
  'md',
  'mkdir',
  'move',
  'path',
  'pause',
  'popd',
  'prompt',
  'pushd',
  'rd',
  'rem',
  'ren',
  'rename',
  'rmdir',
  'set',
  'setlocal',
  'shift',
  'start',
  'time',
  'title',
  'type',
  'ver',
  'vol',
]
const POSIX_BUILTIN_SET = new Set(POSIX_SHELL_BUILTINS)
const CMD_BUILTIN_SET = new Set([...POSIX_SHELL_BUILTINS, ...CMD_BUILTINS])

// `splitCommandLine` splits on whitespace only, so attached shell operators survive inside the
// first token (`claude;`, `claude&&echo`, `(cd`). Cut them off before looking the token up.
const stripAttachedShellSyntax = (token: string): string => {
  let out = token
  while (out.startsWith('(')) out = out.slice(1)
  const cut = out.search(/[;&|]/)
  if (cut >= 0) out = out.slice(0, cut)
  return out.trim()
}

export const pathSeparatorFor = (platform: NodeJS.Platform): string =>
  platform === 'win32' ? ';' : ':'

const readEnvKey = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
  return key ? env[key] : undefined
}

export const readEnvPathKey = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string =>
  platform === 'win32'
    ? (Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH')
    : 'PATH'

// Matches `buildSpawnEnv` (`pty-process.ts`), which accepts any PATH key casing from preset env.
export const readExtraPath = (env: Record<string, string> | undefined, pathSep: string): string => {
  if (!env) return ''
  return Object.entries(env)
    .filter(([key, value]) => key.toLowerCase() === 'path' && Boolean(value))
    .map(([, value]) => value)
    .join(pathSep)
}

// Mirrors the real launch PATH (`buildSpawnEnv` + `createNodeEnvProvider`) minus the `studio`
// shim directory and every `AGENT_STUDIO_*` variable: userPath, then preset PATH, then inherited.
export const buildCliProbeEnv = (input: {
  userPath: string
  extraPath?: string
  baseEnv?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}): NodeJS.ProcessEnv => {
  const platform = input.platform ?? process.platform
  const pathSep = pathSeparatorFor(platform)
  const baseEnv = sanitizeInheritedEnv(input.baseEnv ?? process.env, { allAgentStudioKeys: true })
  const prepend = [
    ...input.userPath.split(pathSep).filter(Boolean),
    ...(input.extraPath ?? '').split(pathSep).filter(Boolean),
  ]
  return mergeEnvPath(baseEnv, prepend, platform)
}

const isPosixExecutableFile = (filePath: string): boolean => {
  try {
    if (!statSync(filePath).isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export const findCliExecutable = (
  token: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  cwd?: string
): string | null => {
  const command = token.trim()
  if (!command) return null
  if (platform === 'win32') {
    const hasSep = /[\\/]/.test(command)
    const target = hasSep && !pathWin32.isAbsolute(command) && cwd ? resolve(cwd, command) : command
    return findExecutableOnWindows(target, env)
  }
  if (command.includes('/')) {
    const candidate = isAbsolute(command) ? command : resolve(cwd ?? process.cwd(), command)
    return isPosixExecutableFile(candidate) ? candidate : null
  }
  for (const rawDir of (readEnvKey(env, 'PATH') ?? '').split(delimiter)) {
    const dir = rawDir.trim()
    if (!dir) continue
    const candidate = join(dir, command)
    if (isPosixExecutableFile(candidate)) return candidate
  }
  return null
}

const isRelativePathToken = (token: string, platform: NodeJS.Platform): boolean => {
  if (platform === 'win32') return /[\\/]/.test(token) && !pathWin32.isAbsolute(token)
  return token.includes('/') && !isAbsolute(token)
}

const parseInlineEnv = (command: string): Record<string, string> => {
  const tokens = truncateAtSeparator(unwrapShellCommand(splitCommandLine(command)))
  const inlineEnv: Record<string, string> = {}
  skipCommandEnvPrefix(tokens, inlineEnv)
  return inlineEnv
}

const expandInlinePath = (
  raw: string,
  composedPath: string,
  platform: NodeJS.Platform
): string | null => {
  const expanded =
    platform === 'win32'
      ? raw.replace(/%PATH%/gi, () => composedPath)
      : raw.replace(/\$\{PATH\}|\$PATH\b/g, () => composedPath)
  return /[$`%]/.test(expanded) ? null : expanded
}

export const presetProbeTarget = (
  preset: CommandPreset,
  platform: NodeJS.Platform
): CliProbeTarget => {
  const rootId = preset.base_preset_id ?? preset.id
  const builtin = Object.hasOwn(PUBLIC_CLI_CAPABILITIES, rootId)
    ? PUBLIC_CLI_CAPABILITIES[rootId]
    : undefined
  // `buildNodeLaunch` passes `preset.command` verbatim to nodePty.spawn (no shell), so paths with
  // spaces (`C:\Program Files\nodejs\node.exe`, `/Users/Jane Doe/bin/claude`) must not be re-split.
  const token = (preset.is_builtin && builtin ? builtin.command : preset.command).trim() || null
  return {
    token,
    label: preset.display_name || preset.id,
    hint: installHintForBrand(rootId),
    prependPath: readExtraPath(preset.env, pathSeparatorFor(platform)),
    unverifiable: !token || isRelativePathToken(token, platform),
  }
}

const hasUnexpandedShellSyntax = (token: string, platform: NodeJS.Platform): boolean =>
  platform === 'win32' ? /[%`$]/.test(token) : /[$`]/.test(token)

const expandHomePrefix = (token: string, platform: NodeJS.Platform): string => {
  if (/^~(?=[\\/])/.test(token)) return join(homedir(), token.slice(2))
  if (platform === 'win32' && token === '~') return homedir()
  return token
}

// Login-shell fallback for `startup_command` static misses: resolves shell functions, aliases, and
// builtins (e.g. `nvm`) in the same shell `createShellLaunch` uses. Returns null on timeout/error
// so a slow rc file fails open instead of blocking a valid CLI.
export const resolveInLoginShell = (
  token: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): Promise<boolean | null> =>
  new Promise((resolveResult) => {
    const done = (error: unknown) => {
      if (!error) return resolveResult(true)
      const err = error as { code?: unknown; killed?: boolean }
      resolveResult(typeof err.code === 'number' && !err.killed ? false : null)
    }
    if (platform === 'win32') {
      const safe = token.replaceAll('"', '')
      execFile(
        readEnvKey(env, 'ComSpec') || 'cmd.exe',
        ['/d', '/s', '/c', `where "${safe}" >nul 2>nul`],
        { timeout: 1500, env, windowsHide: true },
        (error) => done(error)
      )
      return
    }
    const shell = env.SHELL || '/bin/sh'
    execFile(
      shell,
      ['-ic', 'command -v -- "$1" >/dev/null 2>&1', 'sh', token],
      { timeout: 1500, env },
      (error) => done(error)
    )
  })

export const startupCommandProbeTarget = (input: {
  startupCommand: string
  presets: CommandPreset[]
  fallbackBrand?: string | null
  fallbackEnv?: Record<string, string>
  cwd?: string
  composedPath: string
  platform: NodeJS.Platform
}): CliProbeTarget => {
  const rawToken = extractExecutableToken(input.startupCommand)
  const stripped = rawToken ? stripAttachedShellSyntax(rawToken) : ''
  const token = stripped ? expandHomePrefix(stripped, input.platform) : null
  const inferred = inferPresetFromStartupCommand(input.presets, input.startupCommand)
  const base: CliProbeTarget = {
    token,
    label: token ?? input.startupCommand.trim(),
    hint: installHintForBrand(inferred.brand) ?? installHintForBrand(input.fallbackBrand),
    prependPath: readExtraPath(input.fallbackEnv, pathSeparatorFor(input.platform)),
    cwd: input.cwd,
    allowShellFallback: true,
  }
  const builtins = input.platform === 'win32' ? CMD_BUILTIN_SET : POSIX_BUILTIN_SET
  if (
    !token ||
    builtins.has(token.toLowerCase()) ||
    hasUnexpandedShellSyntax(token, input.platform)
  ) {
    return { ...base, unverifiable: true }
  }
  if (!input.cwd && isRelativePathToken(token, input.platform)) {
    return { ...base, unverifiable: true }
  }
  const inlinePath = readEnvKey(parseInlineEnv(input.startupCommand), 'PATH')
  if (inlinePath === undefined) return base
  const expanded = expandInlinePath(inlinePath, input.composedPath, input.platform)
  return expanded === null ? { ...base, unverifiable: true } : { ...base, replacePath: expanded }
}
