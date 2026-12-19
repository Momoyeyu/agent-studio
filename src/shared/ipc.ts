export const IPC = {
  SNAPSHOT: 'studio:snapshot',
  PROJECT_CREATE: 'studio:project:create',
  PROJECT_RENAME: 'studio:project:rename',
  PROJECT_DELETE: 'studio:project:delete',
  PROJECT_GIT_INFO: 'studio:project:git-info',
  WORKTREE_INSPECT: 'studio:worktree:inspect',
  TASK_CREATE: 'studio:task:create',
  TASK_RENAME: 'studio:task:rename',
  TASK_DELETE: 'studio:task:delete',
  NODE_RECRUIT: 'studio:node:recruit',
  NODE_RENAME: 'studio:node:rename',
  NODE_UPDATE_SETTINGS: 'studio:node:update-settings',
  NODE_MOVE: 'studio:node:move',
  NODE_START: 'studio:node:start',
  NODE_RESTART: 'studio:node:restart',
  NODE_DELETE: 'studio:node:delete',
  NODE_SET_SESSION: 'studio:node:set-session',
  NODE_RELEASE_SESSION_CONFLICT: 'studio:node:release-session-conflict',
  NODE_SWITCH: 'studio:node:switch',
  NODE_RETRY_HANDOFF: 'studio:node:retry-handoff',
  NODE_DISMISS_HANDOFF: 'studio:node:dismiss-handoff',
  NODE_DISMISS_INTERACTION: 'studio:node:dismiss-interaction',
  NODE_MARK_READ: 'studio:node:mark-read',
  MESSAGE_SEND: 'studio:message:send',
  TERMINAL_INPUT: 'studio:terminal:input',
  TERMINAL_COMPOSING: 'studio:terminal:composing',
  TERMINAL_RESIZE: 'studio:terminal:resize',
  TERMINAL_HISTORY: 'studio:terminal:history',
  TERMINAL_SUBSCRIBE: 'studio:terminal:subscribe',
  PRESET_UPSERT: 'studio:preset:upsert',
  PRESET_DELETE: 'studio:preset:delete',
  PRESET_MODELS: 'studio:preset:models',
  DIALOG_PICK_DIR: 'studio:dialog:pick-dir',
  SHELL_OPEN_PATH: 'studio:shell:open-path',
  SHELL_OPEN_EXTERNAL: 'studio:shell:open-external',
  SKILL_STATUS: 'studio:skill:status',
  SKILL_INSTALL: 'studio:skill:install',
  SETTINGS_GET: 'studio:settings:get',
  SETTINGS_UPDATE: 'studio:settings:update',
  SETTINGS_OPEN: 'studio:settings:open',
  UI_SETTINGS_GET: 'studio:ui-settings:get',
  UI_SETTINGS_UPDATE: 'studio:ui-settings:update',
  NODE_VIEWS_GET: 'studio:node-views:get',
  NODE_VIEWS_UPDATE: 'studio:node-views:update',
  CHAT_SUBSCRIBE: 'studio:chat:subscribe',
  CHAT_UNSUBSCRIBE: 'studio:chat:unsubscribe',
  CHAT_HISTORY: 'studio:chat:history',
  CHAT_DRAFT_SYNC: 'studio:chat:draft-sync',
  CHAT_DRAFT_RECONCILE: 'studio:chat:draft-reconcile',
  NODE_DIFF_SUMMARY: 'studio:node:diff-summary',
  NODE_DIFF_FILE: 'studio:node:diff-file',
  WINDOW_FOCUS_STATE: 'studio:window:focus-state',
  NOTIFICATION_NAVIGATE: 'studio:notification:navigate',
  APP_INFO: 'studio:app:info',
  RECOVERY_GET_STATUS: 'studio:recovery:status',
  RECOVERY_CANCEL: 'studio:recovery:cancel',
  RECOVERY_RETRY_FAILED: 'studio:recovery:retry',
  RECOVERY_DISMISS: 'studio:recovery:dismiss',
  THEME_CHANGE: 'studio:theme:change',
  EVENT: 'studio:event',
  CLIPBOARD_READ_IMAGE: 'studio:clipboard:read-image',
  CLIPBOARD_PREVIEW_IMAGE: 'studio:clipboard:preview-image',
  CLIPBOARD_RELEASE_IMAGE: 'studio:clipboard:release-image',
  REPORT_LIST: 'report:list',
  REPORT_DELETE: 'report:delete',
  REPORT_MARK_READ: 'report:mark-read',
} as const

export type ExternalUrlTarget = { kind: 'external'; url: string } | { kind: 'file'; url: string }

const MAX_EXTERNAL_URL_LENGTH = 8192
const MAILTO_ADDRESS_RE = /^[^\s@/?#]+@[^\s@/?#]+$/
const NUL = '\u0000'
const UNIT_SEPARATOR = '\u001f'
const DEL = '\u007f'
const URL_CONTROL_CHARS_RE = new RegExp(`[${NUL}-${UNIT_SEPARATOR}${DEL}]`, 'u')

const EXECUTABLE_FILE_EXTENSIONS = new Set([
  // Windows executables, scripts, installers, and shell associations
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.ps1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.scr',
  '.hta',
  '.lnk',
  '.reg',
  '.pif',
  '.cpl',
  '.msc',
  // macOS bundles, scripts, and installers
  '.app',
  '.command',
  '.sh',
  '.dmg',
  '.pkg',
  // Cross-platform script / bytecode handlers associated on Windows & macOS
  '.py',
  '.pyw',
  '.pl',
  '.rb',
  '.jar',
])

export const isExecutableFilePath = (filePath: unknown): boolean => {
  if (typeof filePath !== 'string' || !filePath) return false
  const normalized = filePath.replace(/[\\/]+$/, '')
  const slashIndex = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  const baseName = normalized.slice(slashIndex + 1).toLowerCase()
  const dotIndex = baseName.lastIndexOf('.')
  if (dotIndex <= 0) return false
  return EXECUTABLE_FILE_EXTENSIONS.has(baseName.slice(dotIndex))
}

export const classifyExternalUrl = (raw: unknown): ExternalUrlTarget | null => {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_EXTERNAL_URL_LENGTH || URL_CONTROL_CHARS_RE.test(trimmed)) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'http:' || protocol === 'https:') {
    return parsed.hostname ? { kind: 'external', url: parsed.href } : null
  }
  if (protocol === 'mailto:') {
    return MAILTO_ADDRESS_RE.test(parsed.pathname) ? { kind: 'external', url: parsed.href } : null
  }
  if (protocol === 'file:') {
    const host = parsed.hostname.toLowerCase()
    if (host !== '' && host !== 'localhost') return null
    if (!parsed.pathname || parsed.pathname === '/') return null
    if (/%2f|%5c|%00/i.test(parsed.pathname)) return null
    return { kind: 'file', url: parsed.href }
  }
  return null
}
