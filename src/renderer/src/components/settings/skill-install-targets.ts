import type { SkillStatus } from '../../../../shared/types.ts'

export type SkillInstallDirectoryState = 'installed' | 'synced' | 'pending' | 'failed'

export interface SkillInstallDirectoryRow {
  key: string
  label: string | null
  path: string
  displayPath: string
  state: SkillInstallDirectoryState
}

export interface SkillInstallTargetsSummary {
  totalCount: number
  homeDir: string | null
  directories: SkillInstallDirectoryRow[]
  customGroup: { title: string; rows: SkillInstallDirectoryRow[] } | null
  cliRow: SkillInstallDirectoryRow | null
  rawPaths: string[]
}

const BUILTIN_SKILL_ROOTS: ReadonlyArray<{ homePath: string; label: string }> = [
  { homePath: '~/.claude', label: 'Claude' },
  { homePath: '~/.codex', label: 'Codex' },
  { homePath: '~/.gemini', label: 'Gemini' },
  { homePath: '~/.gemini/antigravity-cli', label: 'Antigravity' },
  { homePath: '~/.agents', label: '通用 Agents 目录' },
]

const STANDARD_HOME_PREFIX = /^(?:\/(?:Users|home)\/[^/]+|[A-Za-z]:\/Users\/[^/]+|\/root)(?=\/)/

export const shortenHomePath = (target: string, homeDir?: string | null): string => {
  if (homeDir && (target === homeDir || target.startsWith(`${homeDir}/`))) {
    return `~${target.slice(homeDir.length)}`
  }
  return target
    .replace(/^\/(?:Users|home)\/[^/]+/, '~')
    .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+/, '~')
    .replace(/^\/root(?=\/|$)/, '~')
}

export const formatSkillHashLabel = (hash: string | null | undefined): string => {
  const trimmed = hash?.trim()
  return trimmed ? `Skill hash: ${trimmed}` : 'Skill hash: 未知'
}

const toSlashPath = (value: string): string => value.replaceAll('\\', '/').replace(/\/+$/, '')

const hasBuiltinHomeMarkers = (rootSet: ReadonlySet<string>, candidate: string): boolean =>
  rootSet.has(`${candidate}/.agents`) && rootSet.has(`${candidate}/.claude`)

const ANTIGRAVITY_ROOT_SUFFIX = '/.gemini/antigravity-cli'

// Only the primary Skill HOME always syncs antigravity-cli; custom Alias homes only when present on disk.
const resolveSkillHomeDir = (rootSet: ReadonlySet<string>): string | null => {
  for (const root of rootSet) {
    if (!root.endsWith(ANTIGRAVITY_ROOT_SUFFIX)) continue
    const candidate = root.slice(0, -ANTIGRAVITY_ROOT_SUFFIX.length)
    if (candidate && hasBuiltinHomeMarkers(rootSet, candidate)) return candidate
  }
  for (const root of rootSet) {
    const candidate = STANDARD_HOME_PREFIX.exec(root)?.[0]
    if (candidate && hasBuiltinHomeMarkers(rootSet, candidate)) return candidate
  }
  return null
}

const skillRootOfPath = (rawPath: string): string | null => {
  const normalized = toSlashPath(rawPath)
  const match =
    /^(.*)\/skills\/agent-studio(?:\/.*)?$/.exec(normalized) ??
    /^(.*)\/commands\/agent-studio\.(?:md|toml)$/.exec(normalized)
  return match?.[1] || null
}

const hasSkillDirectoryError = (root: string, errorPaths: readonly string[]): boolean => {
  const skillDir = `${root}/skills/agent-studio`
  return errorPaths.some((errPath) => {
    const errRoot = skillRootOfPath(errPath)
    if (errRoot) return errRoot === root
    const trimmed = errPath.replace(/\/+$/, '')
    return trimmed.length > 0 && skillDir.startsWith(`${trimmed}/`)
  })
}

const buildSkillDirectoryRows = (
  targetsByRoot: ReadonlyMap<string, string[]>,
  upToDate: boolean,
  installedSet: ReadonlySet<string>,
  errorPaths: readonly string[],
  homeDir: string | null
): { directories: SkillInstallDirectoryRow[]; customRows: SkillInstallDirectoryRow[] } => {
  const builtinRows: Array<{ index: number; row: SkillInstallDirectoryRow }> = []
  const customRows: SkillInstallDirectoryRow[] = []
  for (const [root, targets] of targetsByRoot) {
    const shortRoot = shortenHomePath(root, homeDir)
    const builtin = BUILTIN_SKILL_ROOTS.find((item) => item.homePath === shortRoot)
    const skillDir = `${root}/skills/agent-studio`
    let state: SkillInstallDirectoryState = 'pending'
    if (hasSkillDirectoryError(root, errorPaths)) {
      state = 'failed'
    } else if (upToDate && targets.every((target) => installedSet.has(target))) {
      state = 'installed'
    }
    const row: SkillInstallDirectoryRow = {
      key: root,
      label: builtin?.label ?? null,
      path: skillDir,
      displayPath: shortenHomePath(skillDir, homeDir),
      state,
    }
    if (builtin) builtinRows.push({ index: BUILTIN_SKILL_ROOTS.indexOf(builtin), row })
    else customRows.push(row)
  }
  builtinRows.sort((a, b) => a.index - b.index)
  customRows.sort((a, b) => a.displayPath.localeCompare(b.displayPath))
  return { directories: builtinRows.map((item) => item.row), customRows }
}

export const groupSkillInstallTargets = (
  skillStatus: SkillStatus | null | undefined
): SkillInstallTargetsSummary => {
  if (!skillStatus) {
    return {
      totalCount: 0,
      homeDir: null,
      directories: [],
      customGroup: null,
      cliRow: null,
      rawPaths: [],
    }
  }
  const targetsByRoot = new Map<string, string[]>()
  for (const rawTarget of skillStatus.targets) {
    const root = skillRootOfPath(rawTarget)
    if (!root) continue
    const list = targetsByRoot.get(root) ?? []
    list.push(toSlashPath(rawTarget))
    targetsByRoot.set(root, list)
  }
  const binDir = skillStatus.cli_shim?.bin_dir ? toSlashPath(skillStatus.cli_shim.bin_dir) : ''
  const homeDir = resolveSkillHomeDir(new Set(targetsByRoot.keys()))
  const installedSet = new Set(skillStatus.installed_paths.map(toSlashPath))
  const errorPaths = skillStatus.sync_errors.map((failure) => toSlashPath(failure.path))
  const { directories, customRows } = buildSkillDirectoryRows(
    targetsByRoot,
    skillStatus.up_to_date,
    installedSet,
    errorPaths,
    homeDir
  )
  const cliRow: SkillInstallDirectoryRow | null = binDir
    ? {
        key: 'cli-shim',
        label: 'CLI 命令',
        path: binDir,
        displayPath: shortenHomePath(binDir, homeDir),
        state:
          skillStatus.cli_shim.up_to_date && skillStatus.cli_shim.failures.length === 0
            ? 'synced'
            : 'failed',
      }
    : null
  const rawPaths = skillStatus.targets.map(toSlashPath)
  if (binDir && !rawPaths.includes(binDir)) rawPaths.push(binDir)
  return {
    totalCount: directories.length + customRows.length + (cliRow ? 1 : 0),
    homeDir,
    directories,
    customGroup:
      customRows.length > 0
        ? { title: `自定义 Alias 目录（${customRows.length} 个）`, rows: customRows }
        : null,
    cliRow,
    rawPaths,
  }
}
