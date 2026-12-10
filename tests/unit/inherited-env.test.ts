import { describe, expect, it } from 'vitest'
import { sanitizeInheritedEnv } from '../../src/kernel/inherited-env.ts'

describe('sanitizeInheritedEnv', () => {
  it('strips host Claude session markers that disable transcript persistence in spawned PTYs', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/tester',
      CLAUDECODE: '1',
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_STARTER_SAVES_NOTHING: '1',
      CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_SSE_PORT: '54321',
      CLAUDE_CODE_SESSION_ID: '11111111-1111-4111-8111-111111111111',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/claude.sock',
      NO_COLOR: '1',
      NODE_DISABLE_COLORS: '1',
      FORCE_COLOR: '0',
      CLICOLOR: '0',
      CLICOLOR_FORCE: '0',
    }

    const cleaned = sanitizeInheritedEnv(env)

    expect(cleaned).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/tester',
    })
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBe('1')
  })

  it('preserves explicit color opt-ins while stripping color-disabling values', () => {
    const cleaned = sanitizeInheritedEnv({
      FORCE_COLOR: '1',
      CLICOLOR: '1',
      CLICOLOR_FORCE: '1',
      TERM: 'xterm-256color',
    })
    expect(cleaned).toEqual({
      FORCE_COLOR: '1',
      CLICOLOR: '1',
      CLICOLOR_FORCE: '1',
      TERM: 'xterm-256color',
    })
    expect(sanitizeInheritedEnv({ FORCE_COLOR: 'false' })).toEqual({})
    expect(sanitizeInheritedEnv({ NO_COLOR: '' })).toEqual({})
  })

  it('strips inherited AGENT_STUDIO_* node metadata, and all AGENT_STUDIO_* when requested', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      AGENT_STUDIO_NODE_ID: 'n-parent',
      AGENT_STUDIO_TASK_ID: 't-parent',
      AGENT_STUDIO_PARENT_ID: 'n-root',
      AGENT_STUDIO_ROLE: 'leader',
      AGENT_STUDIO_NAME: 'boss',
      AGENT_STUDIO_TOKEN: 'parent-token',
      AGENT_STUDIO_URL: 'http://127.0.0.1:12345',
      AGENT_STUDIO_MASTER_TOKEN: 'master-secret',
      AGENT_STUDIO_DB: '/tmp/studio.db',
      AGENT_STUDIO_HOME: '/tmp/studio-home',
    }

    const kernelEnv = sanitizeInheritedEnv(env)
    expect(kernelEnv).toEqual({
      PATH: '/usr/bin',
      AGENT_STUDIO_MASTER_TOKEN: 'master-secret',
      AGENT_STUDIO_DB: '/tmp/studio.db',
      AGENT_STUDIO_HOME: '/tmp/studio-home',
    })

    const nodeBaseEnv = sanitizeInheritedEnv(env, { allAgentStudioKeys: true })
    expect(nodeBaseEnv).toEqual({ PATH: '/usr/bin' })
  })

  it('matches host CLI markers case-insensitively and strips other agent CLI parent-session markers', () => {
    const cleaned = sanitizeInheritedEnv({
      claudecode: '1',
      Claude_Code_Child_Session: '1',
      claude_code_starter_saves_nothing: '1',
      Claude_Code_Skip_Prompt_History: '1',
      agent_studio_node_id: 'n-other',
      GEMINI_CLI: '1',
      GEMINI_SESSION_ID: 'gem-1',
      CODEX_SANDBOX: 'workspace-write',
      CODEX_THREAD_ID: 'thr-1',
      KIMI_CODE_SESSION_ID: 'kimi-1',
      QWEN_CODE: '1',
      OPENCODE: '1',
      OPENCODE_SESSION_ID: 'oc-1',
      ANTHROPIC_API_KEY: 'keep-user-key',
      CLAUDE_CONFIG_DIR: '/custom/claude/config',
      HTTP_PROXY: 'http://proxy.example:8080',
      EMPTY_VALUE: '',
      UNDEFINED_VALUE: undefined,
    })

    expect(cleaned).toEqual({
      ANTHROPIC_API_KEY: 'keep-user-key',
      CLAUDE_CONFIG_DIR: '/custom/claude/config',
      HTTP_PROXY: 'http://proxy.example:8080',
      EMPTY_VALUE: '',
    })
  })
})
