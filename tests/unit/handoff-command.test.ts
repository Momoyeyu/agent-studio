import { describe, expect, it } from 'vitest'
import {
  extractCommandSessionId,
  extractFreshClaudeSessionId,
  findResidualSessionResume,
  getHandoffBoundaryError,
  isClaudeResumeCommand,
  stripSessionResumeArgs,
  withFreshClaudeSessionId,
} from '../../src/shared/handoff-command.ts'

const UUID = '11111111-2222-4333-8444-555555555555'

describe('stripSessionResumeArgs', () => {
  it('strips Claude / Gemini / Qwen --resume flags with separate, inline, or missing values', () => {
    expect(stripSessionResumeArgs(`claude --resume ${UUID}`)).toEqual({
      command: 'claude',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`gemini --resume=${UUID} --yolo`)).toEqual({
      command: 'gemini --yolo',
      stripped: true,
    })
    expect(stripSessionResumeArgs('qwen --resume --approval-mode yolo')).toEqual({
      command: 'qwen --approval-mode yolo',
      stripped: true,
    })
    expect(stripSessionResumeArgs('gemini --resume')).toEqual({
      command: 'gemini',
      stripped: true,
    })
  })

  it('strips Antigravity --conversation and Kimi / OpenCode --session flags', () => {
    expect(stripSessionResumeArgs(`agy --conversation=${UUID} --mode auto`)).toEqual({
      command: 'agy --mode auto',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`agy --conversation ${UUID}`)).toEqual({
      command: 'agy',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`kimi --session session_${UUID} --auto`)).toEqual({
      command: 'kimi --auto',
      stripped: true,
    })
    expect(stripSessionResumeArgs('opencode --session=ses_9876543210abcdef')).toEqual({
      command: 'opencode',
      stripped: true,
    })
  })

  it('strips --continue, -c, and --last while keeping permission and model flags', () => {
    expect(stripSessionResumeArgs('claude -c --dangerously-skip-permissions')).toEqual({
      command: 'claude --dangerously-skip-permissions',
      stripped: true,
    })
    expect(stripSessionResumeArgs('claude --continue --model sonnet')).toEqual({
      command: 'claude --model sonnet',
      stripped: true,
    })
    expect(stripSessionResumeArgs('gemini --last')).toEqual({
      command: 'gemini',
      stripped: true,
    })
  })

  it('strips Codex resume subcommands with IDs, --last, or bare resume', () => {
    expect(stripSessionResumeArgs(`codex resume ${UUID}`)).toEqual({
      command: 'codex',
      stripped: true,
    })
    expect(
      stripSessionResumeArgs(`codex --model gpt-5 resume ${UUID} --sandbox workspace-write`)
    ).toEqual({
      command: 'codex --model gpt-5 --sandbox workspace-write',
      stripped: true,
    })
    expect(stripSessionResumeArgs('codex resume --last')).toEqual({
      command: 'codex',
      stripped: true,
    })
    expect(stripSessionResumeArgs('codex resume')).toEqual({
      command: 'codex',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`/usr/local/bin/codex resume ${UUID}`)).toEqual({
      command: '/usr/local/bin/codex',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`wrapper resume ${UUID}`)).toEqual({
      command: 'wrapper',
      stripped: true,
    })
  })

  it('strips -r only when its value clearly looks like a session ID', () => {
    expect(stripSessionResumeArgs(`kimi -r session_${UUID}`)).toEqual({
      command: 'kimi',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`tool -r=${UUID} --verbose`)).toEqual({
      command: 'tool --verbose',
      stripped: true,
    })
    expect(stripSessionResumeArgs('rm -r ./build')).toEqual({
      command: 'rm -r ./build',
      stripped: false,
    })
    expect(stripSessionResumeArgs('pnpm -r test')).toEqual({
      command: 'pnpm -r test',
      stripped: false,
    })
  })

  it('preserves quotes and unrelated arguments verbatim', () => {
    expect(
      stripSessionResumeArgs(
        `claude --model "claude opus 4.5" --resume '${UUID}' --dangerously-skip-permissions`
      )
    ).toEqual({
      command: 'claude --model "claude opus 4.5" --dangerously-skip-permissions',
      stripped: true,
    })
    expect(
      stripSessionResumeArgs(
        `FOO=bar env BAZ="hello world" claude -c --append-system-prompt 'hi there'`
      )
    ).toEqual({
      command: `FOO=bar env BAZ="hello world" claude --append-system-prompt 'hi there'`,
      stripped: true,
    })
  })

  it('does not mangle shell -c scripts, quoted prompts, or arguments after -- or command separators', () => {
    const shellCmd = 'bash -c "claude --resume abc"'
    expect(stripSessionResumeArgs(shellCmd)).toEqual({ command: shellCmd, stripped: false })

    const quotedPrompt = 'claude "please resume the task" --model sonnet'
    expect(stripSessionResumeArgs(quotedPrompt)).toEqual({
      command: quotedPrompt,
      stripped: false,
    })

    expect(stripSessionResumeArgs('mycli -- --resume foo')).toEqual({
      command: 'mycli -- --resume foo',
      stripped: false,
    })

    expect(stripSessionResumeArgs(`claude --resume ${UUID} && echo --continue`)).toEqual({
      command: 'claude && echo --continue',
      stripped: true,
    })
  })

  it('returns clean output unchanged when no session resume args exist', () => {
    expect(stripSessionResumeArgs('  claude --model sonnet  ')).toEqual({
      command: 'claude --model sonnet',
      stripped: false,
    })
    expect(stripSessionResumeArgs('   ')).toEqual({ command: '', stripped: false })
  })

  it('treats quoted flags and inline quoted values the same as unquoted shell words', () => {
    expect(stripSessionResumeArgs(`claude "--resume" ${UUID}`)).toEqual({
      command: 'claude',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`claude --resume="${UUID}" --model sonnet`)).toEqual({
      command: 'claude --model sonnet',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`agy '--conversation=${UUID}'`)).toEqual({
      command: 'agy',
      stripped: true,
    })
    expect(stripSessionResumeArgs('claude "-c" --model sonnet')).toEqual({
      command: 'claude --model sonnet',
      stripped: true,
    })
    expect(extractCommandSessionId(`claude "--resume" ${UUID}`)).toBe(UUID)
    expect(extractCommandSessionId(`claude --resume="${UUID}"`)).toBe(UUID)
  })

  it('ignores shell interpreter -c flags and prompt values while detecting resumes inside shell scripts', () => {
    const benignShell = 'sh -c "claude --model sonnet"'
    expect(stripSessionResumeArgs(benignShell)).toEqual({ command: benignShell, stripped: false })
    expect(findResidualSessionResume(benignShell)).toBeNull()
    expect(extractCommandSessionId(benignShell)).toBeNull()

    const benignPrompt = 'claude --append-system-prompt "use -c carefully"'
    expect(stripSessionResumeArgs(benignPrompt)).toEqual({
      command: benignPrompt,
      stripped: false,
    })
    expect(findResidualSessionResume(benignPrompt)).toBeNull()

    const quotedFlagPrompt = 'claude --append-system-prompt "--continue"'
    expect(findResidualSessionResume(quotedFlagPrompt)).toBeNull()
    expect(extractCommandSessionId('claude -p "please --resume fake-id"')).toBeNull()

    const wrappedResume = `bash -lc "claude --resume ${UUID}"`
    expect(stripSessionResumeArgs(wrappedResume)).toEqual({
      command: wrappedResume,
      stripped: false,
    })
    expect(findResidualSessionResume(wrappedResume)).toEqual({
      flag: '--resume',
      sessionId: UUID,
      strippable: false,
    })
    expect(extractCommandSessionId(wrappedResume)).toBe(UUID)

    expect(findResidualSessionResume('bash -lc "cd /tmp && claude --continue"')).toEqual({
      flag: '--continue',
      sessionId: null,
      strippable: false,
    })
    expect(findResidualSessionResume('python3 -c "print(1)"')).toBeNull()
  })

  it('does not treat codex exec prompt words as the top-level resume subcommand', () => {
    const cmd = 'codex exec resume "the deployment"'
    expect(stripSessionResumeArgs(cmd)).toEqual({ command: cmd, stripped: false })
    expect(findResidualSessionResume(cmd)).toBeNull()
    expect(extractCommandSessionId(cmd)).toBeNull()

    expect(stripSessionResumeArgs(`codex --model gpt-5 exec resume "the deployment"`)).toEqual({
      command: 'codex --model gpt-5 exec resume "the deployment"',
      stripped: false,
    })
  })

  it('unwraps outer quotes around cmd /c and powershell -Command scripts before scanning', () => {
    const cmdSimple = `cmd /c "claude --resume ${UUID}"`
    expect(stripSessionResumeArgs(cmdSimple)).toEqual({ command: cmdSimple, stripped: false })
    expect(findResidualSessionResume(cmdSimple)).toEqual({
      flag: '--resume',
      sessionId: UUID,
      strippable: false,
    })
    expect(extractCommandSessionId(cmdSimple)).toBe(UUID)

    const cmdQuotedExe = `cmd /c ""C:\\Program Files\\Claude\\claude.cmd" --resume ${UUID} --model sonnet"`
    expect(stripSessionResumeArgs(cmdQuotedExe)).toEqual({
      command: cmdQuotedExe,
      stripped: false,
    })
    expect(findResidualSessionResume(cmdQuotedExe)).toEqual({
      flag: '--resume',
      sessionId: UUID,
      strippable: false,
    })
    expect(extractCommandSessionId(cmdQuotedExe)).toBe(UUID)

    const psCallOperator = `powershell -NoProfile -Command "& 'C:\\Program Files\\Claude\\claude.cmd' --resume ${UUID} -p 'keep me'"`
    expect(stripSessionResumeArgs(psCallOperator)).toEqual({
      command: psCallOperator,
      stripped: false,
    })
    expect(findResidualSessionResume(psCallOperator)).toEqual({
      flag: '--resume',
      sessionId: UUID,
      strippable: false,
    })
    expect(extractCommandSessionId(psCallOperator)).toBe(UUID)

    const pwshContinue = 'pwsh -Command "claude --continue"'
    expect(findResidualSessionResume(pwshContinue)).toEqual({
      flag: '--continue',
      sessionId: null,
      strippable: false,
    })

    expect(findResidualSessionResume('cmd /k "claude --continue"')).toEqual({
      flag: '--continue',
      sessionId: null,
      strippable: false,
    })
  })

  it('does not strip quotes from individually quoted cmd / powershell arguments', () => {
    for (const cmd of [
      'powershell -Command "claude" "--model" "sonnet"',
      'cmd /c "claude" "--model" "sonnet"',
      `powershell -Command "claude --append-system-prompt 'use -c carefully'"`,
    ]) {
      expect(stripSessionResumeArgs(cmd)).toEqual({ command: cmd, stripped: false })
      expect(findResidualSessionResume(cmd)).toBeNull()
      expect(extractCommandSessionId(cmd)).toBeNull()
    }

    const perArgResume = `powershell -Command "claude" "--resume" "${UUID}"`
    expect(findResidualSessionResume(perArgResume)).toEqual({
      flag: '--resume',
      sessionId: UUID,
      strippable: false,
    })
  })

  it('strips resume flags from quoted Windows executable paths and detects .exe shell wrappers', () => {
    expect(
      stripSessionResumeArgs(`"C:\\Program Files\\Claude\\claude.cmd" --resume ${UUID}`)
    ).toEqual({ command: '"C:\\Program Files\\Claude\\claude.cmd"', stripped: true })
    expect(stripSessionResumeArgs(`C:\\Tools\\codex.exe resume ${UUID} --yolo`)).toEqual({
      command: 'C:\\Tools\\codex.exe --yolo',
      stripped: true,
    })

    for (const [wrapped, expectedSessionId] of [
      [`cmd.exe /d /s /c "claude --resume ${UUID}"`, UUID],
      [`"C:\\Windows\\System32\\cmd.exe" /c "claude --continue"`, null],
      [`powershell.exe -NoProfile -Command "claude --resume ${UUID}"`, UUID],
      [`pwsh.exe -c "codex resume ${UUID}"`, UUID],
    ] as const) {
      expect(stripSessionResumeArgs(wrapped).stripped, wrapped).toBe(false)
      expect(findResidualSessionResume(wrapped), wrapped).not.toBeNull()
      expect(extractCommandSessionId(wrapped), wrapped).toBe(expectedSessionId)
    }
  })
})

describe('findResidualSessionResume', () => {
  it('reports ambiguous -r values that were intentionally preserved', () => {
    expect(findResidualSessionResume('kimi -r sess-1')).toEqual({
      flag: '-r',
      sessionId: 'sess-1',
      strippable: false,
    })
    expect(findResidualSessionResume('claude --model sonnet')).toBeNull()
  })
})

describe('getHandoffBoundaryError', () => {
  const base = {
    usingCustomCommand: true,
    previousSessionId: UUID,
    nextSessionId: null,
    nextStartupCommand: '',
  }

  it('allows commands whose resume flags can be stripped, even when quoted or identical to predecessor', () => {
    for (const cmd of [
      `claude --resume ${UUID}`,
      `claude "--resume" ${UUID}`,
      `claude --resume="${UUID}"`,
      'claude --append-system-prompt "use -c carefully"',
      'sh -c "claude --model sonnet"',
      'codex exec resume "the deployment"',
    ]) {
      expect(getHandoffBoundaryError({ ...base, nextStartupCommand: cmd })).toBeNull()
    }
  })

  it('fails closed on shell-wrapped or ambiguous resume args that cannot be stripped safely', () => {
    expect(
      getHandoffBoundaryError({
        ...base,
        nextStartupCommand: `bash -lc "claude --resume ${UUID}"`,
      })
    ).toMatch(/同一个会话/)

    expect(
      getHandoffBoundaryError({
        ...base,
        previousSessionId: 'another-session',
        nextStartupCommand: `bash -lc "claude --resume ${UUID}"`,
      })
    ).toMatch(/--resume/)

    expect(
      getHandoffBoundaryError({ ...base, nextStartupCommand: 'bash -c "claude --continue"' })
    ).toMatch(/--continue/)

    expect(getHandoffBoundaryError({ ...base, nextStartupCommand: 'kimi -r sess-1' })).toMatch(/-r/)
  })

  it('fails closed on quoted cmd /c and powershell -Command resume scripts while allowing per-arg quotes', () => {
    for (const cmd of [
      `cmd /c "claude --resume ${UUID}"`,
      `cmd /c ""C:\\Program Files\\Claude\\claude.cmd" --resume ${UUID} --model sonnet"`,
      `powershell -NoProfile -Command "& 'C:\\Program Files\\Claude\\claude.cmd' --resume ${UUID} -p 'keep me'"`,
    ]) {
      expect(getHandoffBoundaryError({ ...base, nextStartupCommand: cmd })).toMatch(/同一个会话/)
      expect(
        getHandoffBoundaryError({
          ...base,
          previousSessionId: 'another-session',
          nextStartupCommand: cmd,
        })
      ).toMatch(/--resume/)
    }

    expect(
      getHandoffBoundaryError({ ...base, nextStartupCommand: 'pwsh -Command "claude --continue"' })
    ).toMatch(/--continue/)

    for (const cmd of [
      'powershell -Command "claude" "--model" "sonnet"',
      'cmd /c "claude" "--model" "sonnet"',
    ]) {
      expect(getHandoffBoundaryError({ ...base, nextStartupCommand: cmd })).toBeNull()
    }
  })

  it('rejects matching Session ID input when not using a custom startup command', () => {
    expect(
      getHandoffBoundaryError({
        usingCustomCommand: false,
        previousSessionId: UUID,
        nextSessionId: UUID,
        nextStartupCommand: null,
      })
    ).toMatch(/同一个会话/)
    expect(
      getHandoffBoundaryError({
        usingCustomCommand: false,
        previousSessionId: UUID,
        nextSessionId: null,
        nextStartupCommand: null,
      })
    ).toBeNull()
  })

  it('allows a fresh session with no previous session and trims session ID whitespace', () => {
    expect(
      getHandoffBoundaryError({
        usingCustomCommand: true,
        previousSessionId: null,
        nextSessionId: null,
        nextStartupCommand: `claude --resume ${UUID}`,
      })
    ).toBeNull()
    expect(
      getHandoffBoundaryError({
        usingCustomCommand: false,
        previousSessionId: `  ${UUID}  `,
        nextSessionId: UUID,
        nextStartupCommand: null,
      })
    ).toMatch(/同一个会话/)
    expect(getHandoffBoundaryError({ ...base, nextStartupCommand: '   ' })).toBeNull()
  })
})

describe('withFreshClaudeSessionId', () => {
  const FRESH = '99999999-8888-4777-8666-555555555555'

  it('appends --session-id to fresh Claude / wrapper commands and detects existing flags', () => {
    expect(withFreshClaudeSessionId('claude', FRESH)).toBe(`claude --session-id ${FRESH}`)
    expect(withFreshClaudeSessionId('claude --model opus --effort high', FRESH)).toBe(
      `claude --model opus --effort high --session-id ${FRESH}`
    )
    expect(withFreshClaudeSessionId('my-claude-wrapper --foo', FRESH)).toBe(
      `my-claude-wrapper --foo --session-id ${FRESH}`
    )
    expect(withFreshClaudeSessionId(`claude --session-id ${UUID}`, FRESH)).toBe(
      `claude --session-id ${UUID}`
    )
    expect(extractFreshClaudeSessionId(`claude --session-id ${UUID}`)).toBe(UUID)
    expect(extractFreshClaudeSessionId(`claude --session-id=${UUID} --model opus`)).toBe(UUID)
    expect(extractFreshClaudeSessionId(`claude --resume ${UUID}`)).toBeNull()
  })

  it('never injects --session-id into resume, continue, fork-session, shell-wrapped, or chained commands', () => {
    for (const cmd of [
      `claude --resume ${UUID}`,
      `claude --resume=${UUID}`,
      'claude --continue',
      'claude -c',
      'claude resume',
      `claude resume ${UUID}`,
      'claude --fork-session',
      'claude --fork-session --resume',
      'sh -c "claude"',
      'bash -lc "exec claude"',
      'zsh -c claude',
      'cmd /c claude',
      'cmd.exe /d /s /c "claude"',
      'powershell -Command claude',
      'pwsh -NoProfile -Command claude',
      'node launcher.js',
      'python run_claude.py',
      'FOO=1 && claude',
      'claude; echo done',
      'claude | tee log.txt',
      'claude > out.log',
    ]) {
      expect(withFreshClaudeSessionId(cmd, FRESH), cmd).toBe(cmd)
    }
    expect(isClaudeResumeCommand(`claude --resume ${UUID}`)).toBe(true)
    expect(isClaudeResumeCommand('claude --continue')).toBe(true)
    expect(isClaudeResumeCommand('claude --fork-session')).toBe(true)
    expect(isClaudeResumeCommand('claude --model sonnet')).toBe(false)
  })
})
