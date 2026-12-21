import { tokenizeStartupCommand } from './cli-flags.ts'
import { skipCommandEnvPrefix } from './command-line.ts'

export const CLI_NOT_INSTALLED_CODE = 'cli_not_installed' as const

// Official public install commands / docs for the built-in generic CLIs only. Company-specific
// wrappers never belong here; custom aliases inherit the hint of their `base_preset_id`.
export const CLI_INSTALL_HINTS: Readonly<Record<string, string>> = {
  claude:
    'Install Claude Code: npm install -g @anthropic-ai/claude-code (https://code.claude.com/docs/en/setup)',
  codex: 'Install Codex: npm install -g @openai/codex (https://github.com/openai/codex)',
  gemini:
    'Install Gemini CLI: npm install -g @google/gemini-cli (https://github.com/google-gemini/gemini-cli)',
  kimi: 'Install Kimi Code: curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash (Windows: irm https://code.kimi.com/kimi-code/install.ps1 | iex; or npm install -g @moonshot-ai/kimi-code)',
  agy: 'Install Antigravity CLI: curl -fsSL https://antigravity.google/cli/install.sh | bash (Windows: irm https://antigravity.google/cli/install.ps1 | iex)',
  opencode: 'Install OpenCode: npm install -g opencode-ai (https://opencode.ai/docs)',
  qwen: 'Install Qwen Code: npm install -g @qwen-code/qwen-code (https://github.com/QwenLM/qwen-code)',
}

export const installHintForBrand = (brand: string | null | undefined): string | undefined => {
  if (!brand || !Object.hasOwn(CLI_INSTALL_HINTS, brand)) return undefined
  return CLI_INSTALL_HINTS[brand]
}

// Resolve the first executable token of a shell command line via the shared startup-command
// parser (`tokenizeStartupCommand`): handles quotes, leading `KEY=VALUE` assignments, `env`
// wrappers, nested `sh -c` / `cmd /c` / `powershell -Command`, and stops at shell separators.
// Returns null when no executable token can be determined (unverifiable).
export const extractExecutableToken = (command: string): string | null => {
  const trimmed = command.trim()
  if (!trimmed) return null
  const tokens = tokenizeStartupCommand(trimmed)
  const effective = tokens.slice(skipCommandEnvPrefix(tokens))
  const token = effective[0]?.trim() ?? ''
  return token.length > 0 ? token : null
}
