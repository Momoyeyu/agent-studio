import { tokenizeStartupCommand } from './cli-flags.ts'
import { skipCommandEnvPrefix } from './command-line.ts'

export const CLI_NOT_INSTALLED_CODE = 'cli_not_installed' as const

export type CliInstallAction = 'install' | 'update'
export type CliInstallJobStatus = 'running' | 'succeeded' | 'failed'

export interface CliInstallJob {
  preset_id: string
  action: CliInstallAction
  status: CliInstallJobStatus
  command: string
  started_at: number
  finished_at?: number
  error?: string
  output?: string
}

export type CliInstallRunner = 'shell' | 'powershell'
export type CliInstallPlatformKey = 'posix' | 'win32'

export interface CliInstallRecipe {
  command: string
  runner: CliInstallRunner
}

export interface CliInstallSpec {
  install: Record<CliInstallPlatformKey, CliInstallRecipe>
  update: Record<CliInstallPlatformKey, CliInstallRecipe>
}

const shell = (command: string): CliInstallRecipe => ({ command, runner: 'shell' })
const powershell = (command: string): CliInstallRecipe => ({ command, runner: 'powershell' })
const bothPlatforms = (
  recipe: CliInstallRecipe
): Record<CliInstallPlatformKey, CliInstallRecipe> => ({
  posix: recipe,
  win32: recipe,
})

export const CLI_INSTALL_SPECS: Readonly<Record<string, CliInstallSpec>> = {
  claude: {
    install: {
      posix: shell('curl -fsSL https://claude.ai/install.sh | bash'),
      win32: powershell('irm https://claude.ai/install.ps1 | iex'),
    },
    update: bothPlatforms(shell('claude update')),
  },
  codex: {
    install: bothPlatforms(shell('npm install -g @openai/codex@latest')),
    update: bothPlatforms(shell('npm install -g @openai/codex@latest')),
  },
  gemini: {
    install: bothPlatforms(shell('npm install -g @google/gemini-cli@latest')),
    update: bothPlatforms(shell('npm install -g @google/gemini-cli@latest')),
  },
  kimi: {
    install: {
      posix: shell('curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash'),
      win32: powershell('irm https://code.kimi.com/kimi-code/install.ps1 | iex'),
    },
    update: bothPlatforms(shell('kimi upgrade --yes')),
  },
  agy: {
    install: {
      posix: shell('curl -fsSL https://antigravity.google/cli/install.sh | bash'),
      win32: powershell('irm https://antigravity.google/cli/install.ps1 | iex'),
    },
    update: bothPlatforms(shell('agy update')),
  },
  opencode: {
    install: {
      posix: shell('curl -fsSL https://opencode.ai/v2/install | bash'),
      win32: shell('npm install -g @opencode/cli@latest'),
    },
    update: bothPlatforms(shell('opencode upgrade')),
  },
  qwen: {
    install: bothPlatforms(shell('npm install -g @qwen-code/qwen-code@latest')),
    update: bothPlatforms(shell('npm install -g @qwen-code/qwen-code@latest')),
  },
}

export const CLI_INSTALL_HINTS: Readonly<Record<string, string>> = {
  claude:
    'Install Claude Code: curl -fsSL https://claude.ai/install.sh | bash (Windows: irm https://claude.ai/install.ps1 | iex; or npm install -g @anthropic-ai/claude-code; https://code.claude.com/docs/en/setup)',
  codex: 'Install Codex: npm install -g @openai/codex@latest (https://github.com/openai/codex)',
  gemini:
    'Install Gemini CLI: npm install -g @google/gemini-cli@latest (https://github.com/google-gemini/gemini-cli)',
  kimi: 'Install Kimi Code: curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash (Windows: irm https://code.kimi.com/kimi-code/install.ps1 | iex; or npm install -g @moonshot-ai/kimi-code)',
  agy: 'Install Antigravity CLI: curl -fsSL https://antigravity.google/cli/install.sh | bash (Windows: irm https://antigravity.google/cli/install.ps1 | iex)',
  opencode:
    'Install OpenCode: curl -fsSL https://opencode.ai/v2/install | bash (Windows: npm install -g @opencode/cli@latest; https://opencode.ai/docs)',
  qwen: 'Install Qwen Code: npm install -g @qwen-code/qwen-code@latest (https://github.com/QwenLM/qwen-code)',
}

export const installHintForBrand = (brand: string | null | undefined): string | undefined => {
  if (!brand || !Object.hasOwn(CLI_INSTALL_HINTS, brand)) return undefined
  return CLI_INSTALL_HINTS[brand]
}

export const isCliInstallAction = (value: unknown): value is CliInstallAction =>
  value === 'install' || value === 'update'

export const hasCliInstallSpec = (presetId: string): boolean =>
  Object.hasOwn(CLI_INSTALL_SPECS, presetId)

export const cliInstallPlatformKey = (platform: string): CliInstallPlatformKey =>
  platform === 'win32' ? 'win32' : 'posix'

export const resolveCliInstallRecipe = (
  presetId: string,
  action: CliInstallAction,
  platform: string
): CliInstallRecipe | null => {
  if (!Object.hasOwn(CLI_INSTALL_SPECS, presetId)) return null
  return CLI_INSTALL_SPECS[presetId]?.[action][cliInstallPlatformKey(platform)] ?? null
}

export const extractExecutableToken = (command: string): string | null => {
  const trimmed = command.trim()
  if (!trimmed) return null
  const tokens = tokenizeStartupCommand(trimmed)
  const effective = tokens.slice(skipCommandEnvPrefix(tokens))
  const token = effective[0]?.trim() ?? ''
  return token.length > 0 ? token : null
}
