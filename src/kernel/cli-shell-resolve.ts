import { execFile } from 'node:child_process'
import { basename } from 'node:path'

const SHELL_PROBE_TIMEOUT_MS = 1500

export type ShellExecFile = (
  file: string,
  args: string[],
  options: { timeout: number; env: NodeJS.ProcessEnv; cwd?: string; windowsHide?: boolean },
  callback: (error: Error | null) => void
) => void

export interface ShellResolveOptions {
  cwd?: string
  exec?: ShellExecFile
}

type ProbeOutcome = 'found' | 'missing' | 'unknown'

const defaultExec: ShellExecFile = (file, args, options, callback) => {
  execFile(file, args, options, (error) => callback(error))
}

const readEnvKey = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
  return key ? env[key] : undefined
}

const runProbe = (
  exec: ShellExecFile,
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; windowsHide?: boolean }
): Promise<ProbeOutcome> =>
  new Promise((resolve) => {
    exec(file, args, { ...options, timeout: SHELL_PROBE_TIMEOUT_MS }, (error) => {
      if (!error) return resolve('found')
      const err = error as { code?: unknown; killed?: boolean }
      // Only a real non-zero shell exit means "not found"; ENOENT (missing cwd/shell) and timeouts
      // are unknown so a bad cwd or slow rc file fails open instead of blocking a valid CLI.
      resolve(typeof err.code === 'number' && !err.killed ? 'missing' : 'unknown')
    })
  })

// Mirrors `createShellLaunch` (`presets.ts`): bash/zsh/ksh read login profiles (`~/.zprofile`,
// `~/.bash_profile`) only with `-l`, so probe `-lic` and `-ic` in parallel. Returns true if either
// resolves the token, false only when every probe exits non-zero, and null otherwise (fail-open).
export const resolveInLoginShell = async (
  token: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  options: ShellResolveOptions = {}
): Promise<boolean | null> => {
  const exec = options.exec ?? defaultExec
  if (platform === 'win32') {
    const safe = token.replaceAll('"', '')
    const outcome = await runProbe(
      exec,
      readEnvKey(env, 'ComSpec') || 'cmd.exe',
      ['/d', '/s', '/c', `where "${safe}" >nul 2>nul`],
      { env, cwd: options.cwd, windowsHide: true }
    )
    if (outcome === 'found') return true
    return outcome === 'missing' ? false : null
  }
  const shell = env.SHELL || '/bin/sh'
  const shellName = basename(shell).toLowerCase()
  const usesLoginFlag =
    shellName.includes('bash') || shellName.includes('zsh') || shellName.includes('ksh')
  const flags = usesLoginFlag ? ['-lic', '-ic'] : ['-ic']
  const outcomes = await Promise.all(
    flags.map((flag) =>
      runProbe(exec, shell, [flag, 'command -v -- "$1" >/dev/null 2>&1', 'sh', token], {
        env,
        cwd: options.cwd,
      })
    )
  )
  if (outcomes.includes('found')) return true
  return outcomes.every((outcome) => outcome === 'missing') ? false : null
}
