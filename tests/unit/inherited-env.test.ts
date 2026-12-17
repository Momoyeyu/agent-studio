import { describe, expect, it } from 'vitest'
import { sanitizeInheritedEnv } from '../../src/shared/inherited-env.ts'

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

  it('strips parent IDE, sandbox, and session markers across Codex, Gemini, Qwen, OpenCode, Kimi, and agy while keeping user config', () => {
    const cleaned = sanitizeInheritedEnv({
      CODEX_SANDBOX: 'read-only',
      CODEX_SANDBOX_NETWORK_DISABLED: '1',
      CODEX_NON_INTERACTIVE: '1',
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex_cli_rs',
      CODEX_THREAD_ID: 'parent-thread',
      GEMINI_CLI_IDE_PID: '1234',
      GEMINI_CLI_IDE_SERVER_STDIO_COMMAND: 'gemini',
      GEMINI_CLI_SURFACE: 'ide',
      GEMINI_PTY_INFO: '1',
      GEMINI_SANDBOX: 'docker',
      SANDBOX: 'sandbox-container',
      SANDBOX_FLAGS: '--network=none',
      SHPOOL_SESSION_NAME: 'parent-shpool',
      QWEN_CODE_CLI: '1',
      QWEN_CODE_AGENT_ID: 'agent-1',
      QWEN_CODE_IDE_SERVER_PORT: '9999',
      QWEN_CODE_ENTRYPOINT: 'ide',
      QWEN_CODE_RELAUNCH_ARGS: '--resume old',
      QWEN_SANDBOX: 'docker',
      OPENCODE_CLIENT: 'tui',
      OPENCODE_EDITOR_SSE_PORT: '4096',
      OPENCODE_WORKSPACE_ID: 'wrk-1',
      KIMI_SESSION_ID: 'session_parent',
      KIMI_CODE_DEV_SERVER: 'http://127.0.0.1:8080',
      KIMI_CODE_SESSION_LOCK: '/tmp/kimi.lock',
      ANTIGRAVITY_CONVERSATION_ID: '22222222-2222-4222-8222-222222222222',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50051',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: 'sidecar',
      AGY_CLI_SWARM_BEE: '1',
      CODEX_HOME: '/custom/codex',
      GEMINI_CLI_HOME: '/custom/gemini',
      QWEN_HOME: '/custom/qwen',
      QWEN_RUNTIME_DIR: '/custom/qwen-runtime',
      OPENCODE_DB: '/custom/opencode.db',
      OPENAI_API_KEY: 'keep-openai',
      GEMINI_API_KEY: 'keep-gemini',
      PATH: '/usr/bin',
    })

    expect(cleaned).toEqual({
      CODEX_HOME: '/custom/codex',
      GEMINI_CLI_HOME: '/custom/gemini',
      QWEN_HOME: '/custom/qwen',
      QWEN_RUNTIME_DIR: '/custom/qwen-runtime',
      OPENCODE_DB: '/custom/opencode.db',
      OPENAI_API_KEY: 'keep-openai',
      GEMINI_API_KEY: 'keep-gemini',
      PATH: '/usr/bin',
    })
  })

  it('strips outer terminal emulator and multiplexer markers while keeping TERM and COLORTERM', () => {
    const cleaned = sanitizeInheritedEnv({
      TMUX: '/tmp/tmux-1000/default,1234,0',
      TMUX_PANE: '%3',
      STY: '4321.screen',
      TERM_PROGRAM: 'iTerm.app',
      TERM_PROGRAM_VERSION: '3.5.0',
      WT_SESSION: '11111111-2222-3333-4444-555555555555',
      WT_PROFILE_ID: '{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      PATH: '/usr/bin',
    })

    expect(cleaned).toEqual({
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      PATH: '/usr/bin',
    })
  })

  it('strips inherited loopback HTTP/HTTPS/SOCKS5 proxies across key cases, schemes, and IPv4/IPv6 forms', () => {
    const cleaned = sanitizeInheritedEnv({
      PATH: '/usr/bin',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      http_proxy: 'localhost:8080',
      HTTPS_PROXY: 'https://localhost:8443',
      https_proxy: 'socks5://127.0.0.2:1080',
      ALL_PROXY: 'socks5://[::1]:1080',
      all_proxy: 'http://[::1]:3128',
      Http_Proxy: 'http://user:pass@127.0.0.1:9000',
      HTTPS_proxy: 'http://LOCALHOST.:8080',
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: '::1',
    })

    expect(cleaned).toEqual({
      PATH: '/usr/bin',
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: '::1',
    })
  })

  it('strips bare IPv6 loopback proxies and leaves remote proxies and no-proxy env untouched', () => {
    expect(
      sanitizeInheritedEnv({
        HTTP_PROXY: '::1',
        https_proxy: '[::1]',
        ALL_PROXY: '[::1]:1080',
      })
    ).toEqual({})

    const remote = {
      PATH: '/usr/bin',
      HTTP_PROXY: 'http://proxy.example.com:8080',
      http_proxy: 'http://localhost.evil.example:8080',
      HTTPS_PROXY: 'https://10.0.0.5:3128',
      https_proxy: 'https://192.168.1.10:8443',
      ALL_PROXY: 'socks5://[2001:db8::1]:1080',
      all_proxy: 'not a valid url',
      NO_PROXY: '.example.com,10.0.0.0/8',
    }
    expect(sanitizeInheritedEnv(remote)).toEqual(remote)
    expect(sanitizeInheritedEnv({ PATH: '/bin', HOME: '/Users/tester' })).toEqual({
      PATH: '/bin',
      HOME: '/Users/tester',
    })
  })
})
