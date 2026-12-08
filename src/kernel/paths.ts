import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const studioHome = (): string =>
  process.env.AGENT_STUDIO_HOME?.trim() || join(homedir(), '.agent-studio')

export const defaultDbPath = (): string =>
  process.env.AGENT_STUDIO_DB?.trim() || join(studioHome(), 'studio.db')

export const cliBinDir = (): string => join(studioHome(), 'bin')

export const resolveTaskDir = (projectRootDir: string, taskId: string): string =>
  join(projectRootDir, '.agent-studio', 'tasks', taskId)

export interface TaskManifestNode {
  id: string
  parent_id: string | null
  name: string
  role: string
  sort_order: number
  preset_id: string
  model: string | null
  mode: string
  startup_command: string | null
  session_id: string | null
  cwd: string
}

export const writeTaskManifest = (
  projectRootDir: string,
  task: {
    id: string
    project_id: string
    name: string
    root_node_id: string
    created_at: number
    updated_at: number
  },
  nodes: TaskManifestNode[]
): string => {
  const taskDir = resolveTaskDir(projectRootDir, task.id)
  mkdirSync(taskDir, { recursive: true })
  const manifestPath = join(taskDir, 'task.json')
  const payload = {
    id: task.id,
    project_id: task.project_id,
    name: task.name,
    root_node_id: task.root_node_id,
    created_at: task.created_at,
    updated_at: task.updated_at,
    nodes: nodes.map((n) => ({
      id: n.id,
      parent_id: n.parent_id,
      name: n.name,
      role: n.role,
      sort_order: n.sort_order,
      preset_id: n.preset_id,
      model: n.model,
      mode: n.mode,
      startup_command: n.startup_command,
      session_id: n.session_id,
      cwd: n.cwd,
    })),
  }
  writeFileSync(manifestPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return manifestPath
}

export const ensureTaskWorkspace = (
  projectRootDir: string,
  task: {
    id: string
    project_id: string
    name: string
    root_node_id: string
    created_at: number
    updated_at: number
  },
  nodes: TaskManifestNode[] = []
): string => {
  const studioDir = join(projectRootDir, '.agent-studio')
  const taskDir = resolveTaskDir(projectRootDir, task.id)
  mkdirSync(join(taskDir, 'logs'), { recursive: true })
  mkdirSync(join(taskDir, 'worktrees'), { recursive: true })
  const gitignorePath = join(studioDir, '.gitignore')
  if (!existsSync(gitignorePath)) {
    writeFileSync(gitignorePath, '*\n', 'utf8')
  }
  writeTaskManifest(projectRootDir, task, nodes)
  return taskDir
}

export const ensureCliShims = (cliEntryPath: string): string => {
  const binDir = cliBinDir()
  mkdirSync(binDir, { recursive: true })
  const nodePath = process.execPath
  const quoteSh = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
  const script = `#!/bin/sh\nexec ${quoteSh(nodePath)} ${quoteSh(cliEntryPath)} "$@"\n`
  for (const name of ['studio', 'agent-studio']) {
    const shimPath = join(binDir, name)
    writeFileSync(shimPath, script, 'utf8')
    chmodSync(shimPath, 0o755)
    if (process.platform === 'win32') {
      writeFileSync(
        join(binDir, `${name}.cmd`),
        `@echo off\r\n"${nodePath}" "${cliEntryPath}" %*\r\n`,
        'utf8'
      )
    }
  }
  return binDir
}

const findNvmNodeBins = (): string[] => {
  const versionsDir = join(homedir(), '.nvm', 'versions', 'node')
  try {
    return readdirSync(versionsDir)
      .filter((entry) => /^v\d+\.\d+\.\d+$/.test(entry))
      .sort((a, b) => {
        const pa = a.slice(1).split('.').map(Number)
        const pb = b.slice(1).split('.').map(Number)
        for (let i = 0; i < 3; i++) {
          if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0)
        }
        return 0
      })
      .map((entry) => join(versionsDir, entry, 'bin'))
  } catch {
    return []
  }
}

let cachedLoginPath: string | null = null

export const discoverUserPath = async (): Promise<string> => {
  if (cachedLoginPath) return cachedLoginPath
  const home = homedir()
  const candidates = [
    join(home, '.local', 'bin'),
    join(home, '.kimi-code', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.local', 'share', 'mise', 'shims'),
    ...findNvmNodeBins(),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
  const current = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  let loginEntries: string[] = []
  if (process.platform !== 'win32') {
    const shell = process.env.SHELL || '/bin/zsh'
    try {
      const { stdout } = await execFileAsync(shell, ['-ilc', 'printf "%s" "$PATH"'], {
        timeout: 2500,
        env: { ...process.env, HOME: home },
      })
      loginEntries = stdout.split(delimiter).filter(Boolean)
    } catch {
      loginEntries = []
    }
  }
  const merged: string[] = []
  const seen = new Set<string>()
  for (const dir of [...loginEntries, ...current, ...candidates]) {
    const normalized = resolve(dir)
    if (!seen.has(normalized) && existsSync(normalized)) {
      seen.add(normalized)
      merged.push(dir)
    }
  }
  cachedLoginPath = merged.join(delimiter)
  return cachedLoginPath
}
