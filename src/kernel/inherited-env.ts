const HOST_CLI_SESSION_ENV_KEYS = new Set([
  'NO_COLOR',
  'FORCE_COLOR',
  'CLICOLOR_FORCE',
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_PARENT_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_AGENT_SDK_CLIENT_APP',
  'CLAUDE_PID',
  'CLAUDE_PROJECT_UUID',
  'GEMINI_CLI',
  'GEMINI_CLI_IDE_SERVER_PORT',
  'GEMINI_CLI_IDE_WORKSPACE_PATH',
  'GEMINI_CLI_IDE_AUTH_TOKEN',
  'GEMINI_SESSION_ID',
  'CODEX_SANDBOX',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'KIMI_CODE_SESSION_ID',
  'KIMI_CODE_WORKSPACE_ID',
  'KIMI_CLI_SESSION_ID',
  'QWEN_CODE',
  'QWEN_CODE_SESSION_ID',
  'OPENCODE',
  'OPENCODE_SESSION_ID',
  'OPENCODE_PID',
])

const AGENT_STUDIO_NODE_ENV_KEYS = new Set([
  'AGENT_STUDIO_NODE_ID',
  'AGENT_STUDIO_TASK_ID',
  'AGENT_STUDIO_PARENT_ID',
  'AGENT_STUDIO_ROLE',
  'AGENT_STUDIO_NAME',
  'AGENT_STUDIO_TOKEN',
  'AGENT_STUDIO_URL',
])

// Launching the app from inside an agent PTY (e.g. `open -a`) leaks markers like
// CLAUDE_CODE_CHILD_SESSION=1, which disables Claude Code transcript persistence in every child.
export const sanitizeInheritedEnv = (
  env: NodeJS.ProcessEnv,
  options: { allAgentStudioKeys?: boolean } = {}
): Record<string, string> => {
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (HOST_CLI_SESSION_ENV_KEYS.has(upper)) continue
    if (AGENT_STUDIO_NODE_ENV_KEYS.has(upper)) continue
    if (options.allAgentStudioKeys && upper.startsWith('AGENT_STUDIO_')) continue
    cleaned[key] = value
  }
  return cleaned
}
