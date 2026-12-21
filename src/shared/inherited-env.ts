const HOST_CLI_SESSION_ENV_KEYS = new Set([
  'NO_COLOR',
  'NODE_DISABLE_COLORS',
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_STARTER_SAVES_NOTHING',
  'CLAUDE_CODE_SKIP_PROMPT_HISTORY',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_PARENT_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_AUTO_MODE_SERVER',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_AGENT_SDK_CLIENT_APP',
  'CLAUDE_PID',
  'CLAUDE_PROJECT_UUID',
  'GEMINI_CLI',
  'GEMINI_CLI_IDE_SERVER_PORT',
  'GEMINI_CLI_IDE_WORKSPACE_PATH',
  'GEMINI_CLI_IDE_AUTH_TOKEN',
  'GEMINI_CLI_IDE_PID',
  'GEMINI_CLI_IDE_SERVER_STDIO_ARGS',
  'GEMINI_CLI_IDE_SERVER_STDIO_COMMAND',
  'GEMINI_CLI_SURFACE',
  'GEMINI_CLI_WORKTREE_HANDLED',
  'GEMINI_PTY_INFO',
  'GEMINI_SANDBOX',
  'SANDBOX',
  'SANDBOX_ENV',
  'SANDBOX_FLAGS',
  'SANDBOX_MOUNTS',
  'SANDBOX_PORTS',
  'SANDBOX_SET_UID_GID',
  'SHPOOL_SESSION_NAME',
  'GEMINI_SESSION_ID',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'CODEX_NETWORK_PROXY_ACTIVE',
  'CODEX_NON_INTERACTIVE',
  'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
  'CODEX_SNAPSHOT_SOURCE',
  'CODEX_EXEC_SERVER_URL',
  'CODEX_MCP_PROTOCOL_VERSION',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'KIMI_SESSION_ID',
  'KIMI_CODE_SESSION_ID',
  'KIMI_CODE_WORKSPACE_ID',
  'KIMI_CODE_DEV_SERVER',
  'KIMI_CODE_PLATFORM_ID',
  'KIMI_CODE_SSH_ASKPASS_PORT',
  'KIMI_CODE_SSH_ASKPASS_TOKEN',
  'KIMI_CODE_SESSION_LOCK',
  'KIMI_CODE_SWARM',
  'KIMI_CLI_SESSION_ID',
  'QWEN_CODE',
  'QWEN_CODE_CLI',
  'QWEN_CODE_AGENT_ID',
  'QWEN_CODE_ENTRYPOINT',
  'QWEN_CODE_PROMPT_ID',
  'QWEN_CODE_LAUNCHER_PID',
  'QWEN_CODE_RELAUNCH_ARGS',
  'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
  'QWEN_CODE_HOOK_APPROVALS_PATH',
  'QWEN_CODE_MCP_APPROVALS_PATH',
  'QWEN_HOOK_COMMAND_ENV',
  'QWEN_HOSTED_HARNESS_INSTANCE_ID',
  'QWEN_CODE_DESKTOP',
  'QWEN_CODE_IDE_SERVER_PORT',
  'QWEN_CODE_IDE_SERVER_STDIO_ARGS',
  'QWEN_CODE_IDE_SERVER_STDIO_COMMAND',
  'QWEN_CODE_IDE_WORKSPACE_PATH',
  'QWEN_CODE_SESSION_ID',
  'QWEN_SANDBOX',
  'OPENCODE',
  'OPENCODE_CLIENT',
  'OPENCODE_SESSION_ID',
  'OPENCODE_PID',
  'OPENCODE_EDITOR_SSE_PORT',
  'OPENCODE_WORKSPACE_ID',
  'OPENCODE_AUTO_SHARE',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_CONTROL_OUT',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
  'ANTIGRAVITY_SIDECAR_WEB_PORT',
  'ANTIGRAVITY_EDITOR_READY',
  'ANTIGRAVITY_EXTENSION_ACTIVATED',
  'ANTIGRAVITY_EXTENSION_START',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'ANTIGRAVITY_PERM_GRANTS',
  'ANTIGRAVITY_SOURCE_METADATA',
  'AGY_CLI_SWARM_BEE',
  'TMUX',
  'TMUX_PANE',
  'STY',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'WT_SESSION',
  'WT_PROFILE_ID',
])

const isColorDisablingValue = (upperKey: string, value: string): boolean => {
  const normalized = value.trim().toLowerCase()
  if (upperKey === 'CLICOLOR' || upperKey === 'CLICOLOR_FORCE') return normalized === '0'
  if (upperKey === 'FORCE_COLOR') return normalized === '0' || normalized === 'false'
  return false
}

const AGENT_STUDIO_NODE_ENV_KEYS = new Set([
  'AGENT_STUDIO_NODE_ID',
  'AGENT_STUDIO_TASK_ID',
  'AGENT_STUDIO_PROJECT_ID',
  'AGENT_STUDIO_PROJECT_DIRS',
  'AGENT_STUDIO_PARENT_ID',
  'AGENT_STUDIO_ROLE',
  'AGENT_STUDIO_NAME',
  'AGENT_STUDIO_TOKEN',
  'AGENT_STUDIO_URL',
])

const PROXY_ENV_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'])
const BARE_IPV6_LOOPBACK_RE = /^\[?(?:::1|0:0:0:0:0:0:0:1)\]?(?::\d{1,5})?$/i
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i
const IPV4_LOOPBACK_RE = /^127(?:\.\d{1,3}){3}$/

export const isLoopbackProxyValue = (raw: string): boolean => {
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (BARE_IPV6_LOOPBACK_RE.test(trimmed)) return true
  try {
    const url = new URL(SCHEME_RE.test(trimmed) ? trimmed : `http://${trimmed}`)
    const host = url.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
    return (
      host === 'localhost' ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1' ||
      IPV4_LOOPBACK_RE.test(host)
    )
  } catch {
    return false
  }
}

// Launching the app from inside an agent PTY (e.g. `open -a`) leaks markers like
// CLAUDE_CODE_CHILD_SESSION=1, which disables Claude Code transcript persistence in every child.
export const sanitizeInheritedEnv = (
  env: Record<string, string | undefined>,
  options: { allAgentStudioKeys?: boolean } = {}
): Record<string, string> => {
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (HOST_CLI_SESSION_ENV_KEYS.has(upper)) continue
    if (isColorDisablingValue(upper, value)) continue
    if (AGENT_STUDIO_NODE_ENV_KEYS.has(upper)) continue
    if (options.allAgentStudioKeys && upper.startsWith('AGENT_STUDIO_')) continue
    if (PROXY_ENV_KEYS.has(upper) && isLoopbackProxyValue(value)) continue
    cleaned[key] = value
  }
  return cleaned
}
