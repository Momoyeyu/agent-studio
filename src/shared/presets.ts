import type { CommandPreset, PermissionModeOption, PresetCapabilities } from './types.ts'

const FALLBACK_PERMISSION_MODE: PermissionModeOption = { id: 'default', label: 'Default', args: [] }

export const DEFAULT_PERMISSION_MODES: PermissionModeOption[] = [FALLBACK_PERMISSION_MODE]

export const PUBLIC_CLI_CAPABILITIES: Record<string, PresetCapabilities> = {
  claude: {
    brand: 'claude',
    display_name: 'Claude Code',
    command: 'claude',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      { id: 'auto', label: 'Accept edits', args: ['--permission-mode', 'acceptEdits'] },
      { id: 'plan', label: 'Plan', args: ['--permission-mode', 'plan'] },
      { id: 'full-access', label: 'Bypass', args: ['--dangerously-skip-permissions'] },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['--permission-mode', 'acceptEdits'],
      full_access: ['--dangerously-skip-permissions'],
    },
    resume_args: (sessionId) => ['--resume', sessionId],
    session_capture: { kind: 'glob-newest', pattern: '~/.claude/projects/{cwd_slug}/*.jsonl' },
    prompt_ready: /(?:^|\n)\s*❯(?:[\s\u00a0]|$)/,
    paste_style: 'bracketed',
  },
  codex: {
    brand: 'codex',
    display_name: 'Codex',
    command: 'codex',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      {
        id: 'auto',
        label: 'Workspace write',
        args: ['--ask-for-approval', 'never', '--sandbox', 'workspace-write'],
      },
      {
        id: 'full-access',
        label: 'Full access',
        args: ['--dangerously-bypass-approvals-and-sandbox'],
      },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['--ask-for-approval', 'never', '--sandbox', 'workspace-write'],
      full_access: ['--dangerously-bypass-approvals-and-sandbox'],
    },
    resume_args: (sessionId) => ['resume', sessionId],
    session_capture: { kind: 'glob-newest', pattern: '~/.codex/sessions/**/*.jsonl' },
    prompt_ready: /(?:\?\s+for shortcuts|(?:^|\n)\s*›(?:[\s\u00a0]|$))/,
    paste_style: 'bracketed',
  },
  gemini: {
    brand: 'gemini',
    display_name: 'Gemini CLI',
    command: 'gemini',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      { id: 'auto', label: 'Auto edit', args: ['--approval-mode', 'auto_edit'] },
      { id: 'full-access', label: 'YOLO', args: ['--yolo'] },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['--approval-mode', 'auto_edit'],
      full_access: ['--yolo'],
    },
    resume_args: (sessionId) => ['--resume', sessionId],
    session_capture: { kind: 'glob-newest', pattern: '~/.gemini/tmp/*/chats/*.{json,jsonl}' },
    prompt_ready: /(?:Type your message|[│┃]\s*[>❯](?:[\s\u00a0]|$))/i,
    paste_style: 'plain',
  },
  kimi: {
    brand: 'kimi',
    display_name: 'Kimi Code',
    command: 'kimi',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      { id: 'auto', label: 'Ask when needed (-y)', args: ['-y'] },
      { id: 'full-access', label: 'Never ask (--auto)', args: ['--auto'] },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['-y'],
      full_access: ['--auto'],
    },
    resume_args: (sessionId) => ['--session', sessionId],
    prompt_ready: /(?:[│┃]\s*>\s*[^│┃\n]*[│┃]|(?:^|\n)\s*(?:✨\s*)?[>❯›]\s*(?:$|\n\s*─{4,}))/,
    paste_style: 'bracketed',
  },
  agy: {
    brand: 'agy',
    display_name: 'Antigravity CLI',
    command: 'agy',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      { id: 'accept-edits', label: 'Accept edits', args: ['--mode', 'accept-edits'] },
      { id: 'auto', label: 'Auto', args: ['--mode', 'auto'] },
      { id: 'plan', label: 'Plan', args: ['--mode', 'plan'] },
      { id: 'full-access', label: 'Bypass', args: ['--dangerously-skip-permissions'] },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['--mode', 'auto'],
      full_access: ['--dangerously-skip-permissions'],
    },
    resume_args: (sessionId) => ['--conversation', sessionId],
    session_capture: {
      kind: 'stdout-regex',
      pattern:
        '\\bResume with[^\\n]*?(?:\\r?\\n+\\s*|[\\s:]+)(?:\\S*agy\\s+)?--conversation[=:\\s]+([0-9a-fA-F-]{36})',
    },
    prompt_ready:
      /(?:(?:^|\n)\s*[>❯›](?:[\s\u00a0][^\n]*)?\n(?:\s*\n)?\s*(?:─{4,}|\?\s*for shortcuts)|\?\s+for shortcuts)/,
    paste_style: 'bracketed',
  },
  opencode: {
    brand: 'opencode',
    display_name: 'OpenCode',
    command: 'opencode',
    permission_modes: [{ id: 'default', label: 'Default', args: [] }],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: [],
      full_access: [],
    },
    resume_args: (sessionId) => ['--session', sessionId],
    prompt_ready: /(?:Ask anything|ctrl\+p\s+commands)/i,
    paste_style: 'bracketed',
  },
  qwen: {
    brand: 'qwen',
    display_name: 'Qwen Code',
    command: 'qwen',
    permission_modes: [
      { id: 'default', label: 'Default', args: [] },
      { id: 'auto', label: 'Auto edit', args: ['--approval-mode', 'auto_edit'] },
      { id: 'full-access', label: 'YOLO', args: ['--approval-mode', 'yolo'] },
    ],
    model_args: (model) => ['--model', model],
    mode_args: {
      auto: ['--approval-mode', 'auto_edit'],
      full_access: ['--approval-mode', 'yolo'],
    },
    resume_args: (sessionId) => ['--resume', sessionId],
    session_capture: { kind: 'glob-newest', pattern: '~/.qwen/projects/*/chats/*.jsonl' },
    prompt_ready: /(?:Type your message|[│┃]\s*[>❯](?:[\s\u00a0]|$))/i,
    paste_style: 'plain',
  },
}

export const BUILTIN_PRESET_IDS = Object.keys(PUBLIC_CLI_CAPABILITIES)

export const permissionModesForPreset = (
  preset?: Pick<CommandPreset, 'id' | 'base_preset_id'> | null
): PermissionModeOption[] => {
  if (!preset) return DEFAULT_PERMISSION_MODES
  const rootId = preset.base_preset_id ?? preset.id
  return PUBLIC_CLI_CAPABILITIES[rootId]?.permission_modes ?? DEFAULT_PERMISSION_MODES
}

export const preferredPermissionMode = (modes: PermissionModeOption[]): PermissionModeOption =>
  modes.find((m) => m.id === 'auto') ?? modes[0] ?? FALLBACK_PERMISSION_MODE

/**
 * Format a compact, human-distinguishable session ID badge.
 * Strips common vendor prefixes like `session_` (Kimi 2.9+) and `ses_` (OpenCode)
 * so 8-char pills do not collapse to an identical prefix.
 */
export const formatShortSessionId = (sessionId: string, length = 8): string => {
  const trimmed = sessionId.trim()
  const stripped = trimmed.replace(/^(?:session[_-]|ses[_-])/i, '')
  return (stripped || trimmed).slice(0, length)
}

export const splitCommandLine = (input: string): string[] => {
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: '"' | "'" | null = null
  const text = input.trim()

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ''
    const next = text[i + 1]

    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }

    if (ch === '\\') {
      const afterNext = text[i + 2]
      if (quote === '"') {
        if (current === '' && next === '\\' && afterNext && !/[\s\\]/.test(afterNext)) {
          current += '\\\\'
          i++
        } else if (next === '"' || next === '\\') {
          current += next
          i++
        } else {
          current += ch
        }
        continue
      }
      // Preserve Windows UNC prefixes (\\server\share, \\wsl$\...).
      if (current === '' && next === '\\' && afterNext && !/[\s\\]/.test(afterNext)) {
        current += '\\\\'
        hasToken = true
        i++
        continue
      }
      // Outside quotes, only escape whitespace, quotes, and backslashes so
      // unquoted Windows paths like C:\Users\foo\bar.exe keep their backslashes.
      if (
        next !== undefined &&
        (/\s/.test(next) || next === '"' || next === "'" || next === '\\')
      ) {
        current += next
        hasToken = true
        i++
        continue
      }
      current += ch
      hasToken = true
      continue
    }

    if (quote === '"') {
      if (ch === '"') quote = null
      else current += ch
      continue
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  return tokens
}

export const normalizeExecutableName = (token: string | undefined): string | null => {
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
  const norm = normalizeExecutableName(clean)
  if (!norm) return null
  return PACKAGE_FAMILY_BRAND[norm] ?? norm
}

// Skip leading `env` options (`-u NAME`, `-i`, `-0`, ...) and `KEY=VALUE` assignments so
// `env -u FOO BAR=2 <wrapper> claude` resolves `<wrapper>` instead of treating `-u` as the executable.
export const skipCommandEnvPrefix = (
  tokens: string[],
  inlineEnv?: Record<string, string>
): number => {
  let start = 0
  let inEnvCommand = false
  while (start < tokens.length) {
    const tok = tokens[start] ?? ''
    if (tok === 'env' || normalizeExecutableName(tok) === 'env') {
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
          return actual === tok || normalizeExecutableName(actual) === normalizeExecutableName(tok)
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
  const firstNorm = normalizeExecutableName(effective[0])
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
