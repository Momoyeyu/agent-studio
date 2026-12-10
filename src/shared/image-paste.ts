import { PUBLIC_CLI_CAPABILITIES, splitCommandLine } from './presets.ts'

export type ImagePasteShortcut = 'ctrl+v' | 'alt+v'
export type ImagePastePathFormat = 'bare' | 'at-mention' | 'shell'

export interface ImagePasteCapabilities {
  shortcut: {
    darwin: ImagePasteShortcut | null
    win32: ImagePasteShortcut | null
    linux: ImagePasteShortcut | null
  }
  pathFormat: ImagePastePathFormat
  preferPath: boolean
}

/**
 * Verified against the installed/published CLIs:
 * - Claude Code: Ctrl+V on macOS/Linux, Alt+V on Windows/WSL; auto-attaches pasted image paths.
 * - Codex: Ctrl+V on all desktop platforms (native Rust arboard clipboard reader).
 * - Gemini CLI: Ctrl+V/Cmd+V saves a PNG and inserts `@<relativePath>`; inserting `@<workspacePath>`
 *   directly gives the same attachment flow without writing `.gemini-clipboard/` into the repo.
 * - Kimi Code: Ctrl+V on macOS/Linux, Alt+V on Windows.
 * - Antigravity (agy): Ctrl+V everywhere, plus Alt+V on Windows to avoid terminal interception.
 * - OpenCode: Ctrl+V everywhere; `@path` mentions attach files.
 * - Qwen Code: Ctrl+V on macOS, Alt+V on Windows; auto-promotes pasted image paths to attachments.
 * Linux entries are null where the CLI shells out to wl-paste/xclip (often absent); pasting the
 * saved workspace PNG path works without extra system packages.
 */
export const IMAGE_PASTE_CAPABILITIES: Record<string, ImagePasteCapabilities> = {
  claude: {
    shortcut: { darwin: 'ctrl+v', win32: 'alt+v', linux: null },
    pathFormat: 'bare',
    preferPath: false,
  },
  codex: {
    shortcut: { darwin: 'ctrl+v', win32: 'ctrl+v', linux: 'ctrl+v' },
    pathFormat: 'bare',
    preferPath: false,
  },
  gemini: {
    shortcut: { darwin: 'ctrl+v', win32: 'ctrl+v', linux: 'ctrl+v' },
    pathFormat: 'at-mention',
    preferPath: true,
  },
  kimi: {
    shortcut: { darwin: 'ctrl+v', win32: 'alt+v', linux: null },
    pathFormat: 'bare',
    preferPath: false,
  },
  agy: {
    shortcut: { darwin: 'ctrl+v', win32: 'alt+v', linux: 'ctrl+v' },
    pathFormat: 'bare',
    preferPath: false,
  },
  opencode: {
    shortcut: { darwin: 'ctrl+v', win32: 'ctrl+v', linux: 'ctrl+v' },
    pathFormat: 'at-mention',
    preferPath: false,
  },
  qwen: {
    shortcut: { darwin: 'ctrl+v', win32: 'alt+v', linux: null },
    pathFormat: 'bare',
    preferPath: false,
  },
}

export type ImagePasteAction =
  | { type: 'none' }
  | { type: 'send'; data: string }
  | { type: 'paste-text'; text: string }

export interface ResolveImagePasteInput {
  presetId?: string | null
  basePresetId?: string | null
  command?: string | null
  platform: NodeJS.Platform | string
  kittyKeyboard?: boolean
  imagePath?: string
  relativePath?: string
  preferFilePath?: boolean
  preferRelativePath?: boolean
}

const COMMAND_BRAND_PATTERNS: Array<[RegExp, string]> = [
  [/^(?:claude|claude-code)(?:\.(?:cmd|exe|ps1|bat))?$/i, 'claude'],
  [/^(?:codex|codex-cli)(?:\.(?:cmd|exe|ps1|bat))?$/i, 'codex'],
  [/^(?:gemini|@google\/gemini-cli)(?:\.(?:cmd|exe|ps1|bat))?$/i, 'gemini'],
  [/^(?:kimi|kimi-cli|@moonshot-ai\/kimi-cli)(?:\.(?:cmd|exe|ps1|bat))?$/i, 'kimi'],
  [/^(?:agy|antigravity)(?:\.(?:cmd|exe|ps1|bat))?$/i, 'agy'],
  [/^(?:opencode|opencode-ai)(?:\.(?:cmd|exe|ps1|bat))?$/i, 'opencode'],
  [/^(?:qwen|qwen-code|@qwen-code\/qwen-code)(?:\.(?:cmd|exe|ps1|bat))?$/i, 'qwen'],
]

const WRAPPER_COMMANDS = new Set(['npx', 'bunx', 'pnpx', 'pnpm', 'yarn', 'uvx', 'uv', 'env'])

const brandFromPresetId = (id?: string | null): string | null => {
  const normalized = id?.trim().toLowerCase()
  if (!normalized) return null
  const direct = PUBLIC_CLI_CAPABILITIES[normalized]?.brand
  if (direct && IMAGE_PASTE_CAPABILITIES[direct]) return direct
  for (const [brand, caps] of Object.entries(PUBLIC_CLI_CAPABILITIES)) {
    if (IMAGE_PASTE_CAPABILITIES[caps.brand] && normalized.startsWith(`${brand}-`)) {
      return caps.brand
    }
  }
  return null
}

const brandFromCommand = (command?: string | null): string | null => {
  const trimmed = command?.trim()
  if (!trimmed) return null
  const rawTokens = splitCommandLine(trimmed)
  let start = 0
  while (start < rawTokens.length) {
    const token = rawTokens[start] ?? ''
    if (token === 'env' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      start++
      continue
    }
    break
  }
  const tokens = rawTokens.slice(start, start + 10)
  if (tokens.length === 0) return null
  const firstBase = (tokens[0] ?? '').split(/[\\/]/).pop() ?? ''
  const isWrapper = WRAPPER_COMMANDS.has(firstBase.toLowerCase().replace(/\.(?:cmd|exe)$/i, ''))
  for (const [idx, token] of tokens.entries()) {
    if (token.startsWith('-')) continue
    if (idx > 0 && !isWrapper) break
    if (isWrapper && /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue
    const base = token.split(/[\\/]/).pop() ?? token
    for (const [pattern, brand] of COMMAND_BRAND_PATTERNS) {
      if (pattern.test(base) || (isWrapper && pattern.test(token))) return brand
    }
  }
  return null
}

export const resolveImagePasteBrand = (input: {
  presetId?: string | null
  basePresetId?: string | null
  command?: string | null
}): string | null =>
  brandFromPresetId(input.presetId) ??
  brandFromPresetId(input.basePresetId) ??
  brandFromCommand(input.command)

const normalizeDesktopPlatform = (platform: string): keyof ImagePasteCapabilities['shortcut'] => {
  if (platform === 'darwin') return 'darwin'
  if (platform === 'win32') return 'win32'
  return 'linux'
}

export const encodeImagePasteShortcut = (
  shortcut: ImagePasteShortcut,
  kittyKeyboard = false
): string => {
  if (shortcut === 'alt+v') {
    return kittyKeyboard ? '\u001b[118;3u' : '\u001bv'
  }
  return kittyKeyboard ? '\u001b[118;5u' : '\u0016'
}

const PLAIN_SAFE_PATH_RE = /^[A-Za-z0-9_./:@+-]+$/

const quotePathForShell = (target: string, platform: string): string => {
  if (PLAIN_SAFE_PATH_RE.test(target)) return target
  if (platform === 'win32') {
    return `"${target.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
  }
  return `'${target.replace(/'/g, `'\\''`)}'`
}

const formatAtMentionPath = (target: string): string => {
  const posixPath = target.replace(/\\/g, '/')
  if (PLAIN_SAFE_PATH_RE.test(posixPath)) return `@${posixPath}`
  return `@"${posixPath.replace(/"/g, '\\"')}"`
}

export const formatImagePasteText = (input: {
  imagePath: string
  relativePath?: string
  pathFormat: ImagePastePathFormat
  platform: string
  preferRelativePath?: boolean
}): string => {
  const relative = input.relativePath?.trim().replace(/\\/g, '/')
  const useRelative = input.preferRelativePath !== false && Boolean(relative)
  const target = useRelative && relative ? relative : input.imagePath.trim()
  if (input.pathFormat === 'at-mention') return `${formatAtMentionPath(target)} `
  const quoted = quotePathForShell(target, input.platform)
  return input.pathFormat === 'shell' ? quoted : `${quoted} `
}

export const resolveImagePaste = (input: ResolveImagePasteInput): ImagePasteAction => {
  const imagePath = input.imagePath?.trim()
  if (!imagePath) return { type: 'none' }

  const brand = resolveImagePasteBrand(input)
  const caps = brand ? IMAGE_PASTE_CAPABILITIES[brand] : undefined
  const platform = normalizeDesktopPlatform(input.platform)
  const shortcut = caps?.shortcut[platform] ?? null
  const hasRelative = Boolean(input.relativePath?.trim())

  const preferPath =
    !caps || input.preferFilePath === true || !shortcut || (caps.preferPath && hasRelative)

  if (!preferPath && shortcut) {
    return {
      type: 'send',
      data: encodeImagePasteShortcut(shortcut, input.kittyKeyboard === true),
    }
  }

  return {
    type: 'paste-text',
    text: formatImagePasteText({
      imagePath,
      relativePath: input.relativePath,
      pathFormat: caps?.pathFormat ?? 'shell',
      platform: input.platform,
      preferRelativePath: input.preferRelativePath,
    }),
  }
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/
const SAFE_PNG_NAME_RE = /^\d{8}-\d{6}-[a-z0-9]{4,16}\.png$/

export const sanitizeClipboardTaskId = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return SAFE_ID_RE.test(trimmed) ? trimmed : null
}

export const buildClipboardImageFileName = (now = new Date(), randomPart?: string): string => {
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const cleaned = (randomPart ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 8)
  const fallback = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, '0')
  const suffix = `${cleaned}${fallback}`.slice(0, Math.max(4, cleaned.length))
  return `${stamp}-${suffix}.png`
}

export const buildClipboardImageRelativePath = (
  taskId: string,
  fileName: string
): string | null => {
  const safeTaskId = sanitizeClipboardTaskId(taskId)
  if (!safeTaskId || !SAFE_PNG_NAME_RE.test(fileName)) return null
  return `.agent-studio/tasks/${safeTaskId}/clipboard/${fileName}`
}
